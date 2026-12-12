use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::{Extension, Router};
use molecule_api::bond::Registry;
use molecule_api::database::{Cell, Database, Parameter};
use molecule_api::email::{Address, EmailTransport, Message, Recipients};
use molecule_api::i18n::{I18N, TranslateOptions, Translator, Values};
use molecule_api::notification_center::{
    CreateNotification, NotificationCenter, NotificationQuery,
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_email::{Security, Smtp, SmtpConfig};
use molecule_api_notification_center_database::DatabaseNotificationCenter;
use molecule_api_notification_preferences::{Channel, NotificationPreferences};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

const PATH: &str = "/me/notification-preferences";
const EVENT: &str = "rust-order.shipped";

struct PreferencesTranslator;

impl Translator for PreferencesTranslator {
    fn translate(&self, key: &str, _: Option<&Values>, options: TranslateOptions<'_>) -> String {
        match key {
            "notificationsPreferences.error.validationFailed" => "Préférences incorrectes".into(),
            _ => options.default_value.unwrap_or(key).into(),
        }
    }
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let (meta, body) = response.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    (
        meta.status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn account(app: &Router) -> (Uuid, String) {
    let (status, data) = call(
        app,
        "POST",
        "/users",
        None,
        json!({
            "username": format!("rust-{}", Uuid::new_v4()),
            "password": Uuid::new_v4().to_string(),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        Uuid::parse_str(data["user"]["id"].as_str().unwrap()).unwrap(),
        data["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn preferences_contract(database: Arc<dyn Database>) {
    let signing_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &signing_key, AuthConfig::default())
        .await
        .unwrap();
    let preferences = NotificationPreferences::new(database.clone(), auth.clone())
        .await
        .unwrap();
    let app = auth.router().merge(preferences.router());
    let (owner, token) = account(&app).await;
    let (stranger, stranger_token) = account(&app).await;

    let (status, denied) = call(&app, "GET", PATH, None, Value::Null).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(denied["errorKey"], "resource.error.unauthorized");
    let (status, empty) = call(&app, "GET", PATH, Some(&token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty, json!({ "preferences": {} }));
    assert!(
        preferences
            .is_enabled(owner, EVENT, Channel::Email)
            .await
            .unwrap()
    );
    for bad in [
        json!({ EVENT: { "email": null } }),
        json!({ EVENT: { "rust-webhook": true } }),
        json!({ EVENT: [] }),
        json!({ EVENT: [true, false, true, true] }),
        json!({ "": { "sms": false } }),
        json!([]),
    ] {
        let (status, response) = call(&app, "PUT", PATH, Some(&token), bad).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            response["errorKey"],
            "notificationsPreferences.error.validationFailed"
        );
    }
    let registry = Arc::new(Registry::default());
    registry.bond(I18N, Arc::new(PreferencesTranslator));
    let localized = app.clone().layer(Extension(registry));
    let (status, error) = call(&localized, "PUT", PATH, Some(&token), json!({EVENT: []})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["error"], "Préférences incorrectes");

    let email = call(
        &app,
        "PUT",
        PATH,
        Some(&token),
        json!({ EVENT: { "email": false } }),
    );
    let push = call(
        &app,
        "PUT",
        PATH,
        Some(&token),
        json!({ EVENT: { "push": false } }),
    );
    let (email, push) = tokio::join!(email, push);
    assert_eq!(email.0, StatusCode::OK);
    assert_eq!(push.0, StatusCode::OK);
    let (status, saved) = call(&app, "GET", PATH, Some(&token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        saved,
        json!({ "preferences": {
        EVENT: { "email": false, "push": false, "sms": true, "inApp": true }
    } })
    );
    assert!(
        !preferences
            .is_enabled(owner, EVENT, Channel::Email)
            .await
            .unwrap()
    );
    assert!(
        !preferences
            .is_enabled(owner, EVENT, Channel::Push)
            .await
            .unwrap()
    );
    assert!(
        preferences
            .is_enabled(owner, EVENT, Channel::InApp)
            .await
            .unwrap()
    );
    let (_, stranger_prefs) = call(&app, "GET", PATH, Some(&stranger_token), Value::Null).await;
    assert_eq!(stranger_prefs, json!({ "preferences": {} }));
    assert!(
        preferences
            .is_enabled(stranger, EVENT, Channel::Email)
            .await
            .unwrap()
    );
    assert!(
        preferences
            .update(stranger, &Default::default())
            .await
            .unwrap()
            .is_empty()
    );
    let defaults = database
        .query(
            r#"SELECT "createdAt", "updatedAt" FROM notifications_preferences WHERE "userId" = $1"#,
            &[Parameter::Uuid(stranger)],
        )
        .await
        .unwrap();
    assert!(!matches!(defaults.rows[0]["createdAt"], Cell::Null));
    assert!(!matches!(defaults.rows[0]["updatedAt"], Cell::Null));
    assert!(preferences.get(stranger).await.unwrap().is_empty());
    for id in [owner, stranger] {
        database
            .query(
                r#"DELETE FROM notifications_preferences WHERE "userId" = $1"#,
                &[Parameter::Uuid(id)],
            )
            .await
            .unwrap();
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&id.to_string())],
            )
            .await
            .unwrap();
    }
    database.close().await;
}

#[tokio::test]
async fn sqlite_preferences_default_on_and_merge_concurrently() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    preferences_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_preferences_default_on_and_merge_concurrently() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the disposable PostgreSQL URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("the PostgreSQL test URL is invalid"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    preferences_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires local PostgreSQL and Mailpit on the configured test ports"]
async fn mailpit_delivery_applies_preferences_and_keeps_critical_email_enabled() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the disposable database URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("the PostgreSQL test URL is invalid"));
    assert!(parsed.path().starts_with("/rust-"));
    let port = |name| {
        std::env::var(name)
            .ok()
            .and_then(|value| value.parse().ok())
            .expect("set the local fixture port")
    };
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&url, FailureReporter::default())
            .await
            .unwrap(),
    );
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let preferences = NotificationPreferences::new(database.clone(), auth.clone())
        .await
        .unwrap();
    let inbox = DatabaseNotificationCenter::open(database.clone())
        .await
        .unwrap();
    let app = auth.router().merge(preferences.router());
    let (owner, token) = account(&app).await;
    let event = format!("rust-delivery-{}", Uuid::new_v4());
    let recipient = format!("{event}@example.test");
    let smtp = Smtp::new(SmtpConfig {
        host: "127.0.0.1".into(),
        port: port("MOLECULE_TEST_SMTP_PORT"),
        security: Security::PlaintextLoopback,
        auth: None,
        timeout: Duration::from_secs(5),
    })
    .unwrap();
    let email = |subject: String| Message {
        from: Address::Plain("rust-notifications@example.test".into()),
        to: Recipients::One(Address::Plain(recipient.clone())),
        subject,
        text: Some("rust-preferences-live-fixture".into()),
        cc: None,
        bcc: None,
        reply_to: None,
        html: None,
        attachments: Vec::new(),
        subject_key: None,
        text_key: None,
        html_key: None,
    };
    let gated_delivery = async |subject: String| {
        if preferences
            .is_enabled(owner, &event, Channel::Email)
            .await
            .unwrap()
        {
            smtp.send_mail(email(subject)).await.unwrap();
            true
        } else {
            false
        }
    };
    assert!(gated_delivery(format!("{event}-default")).await);
    let (status, _) = call(
        &app,
        "PUT",
        PATH,
        Some(&token),
        json!({ event.clone(): {"email": false} }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!gated_delivery(format!("{event}-suppressed")).await);
    assert!(
        preferences
            .is_enabled(owner, &event, Channel::InApp)
            .await
            .unwrap()
    );
    inbox
        .send(
            owner,
            CreateNotification {
                kind: event.clone(),
                title: format!("{event}-inbox"),
                body: "rust-preferences-live-fixture".into(),
                data: None,
                channels: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        inbox
            .get_all(owner, NotificationQuery::default())
            .await
            .unwrap()
            .items[0]
            .kind,
        event
    );
    smtp.send_mail(email(format!("{event}-critical")))
        .await
        .unwrap();

    let dashboard: u16 = port("MOLECULE_TEST_MAILPIT_PORT");
    let root = format!("http://127.0.0.1:{dashboard}/api/v1");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();
    let captured: Value = client
        .get(format!("{root}/search"))
        .query(&[("query", format!("to:{recipient}"))])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let messages = captured["messages"].as_array().unwrap();
    let subjects = messages
        .iter()
        .map(|message| message["Subject"].as_str().unwrap())
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        subjects,
        [format!("{event}-critical"), format!("{event}-default")]
            .iter()
            .map(String::as_str)
            .collect()
    );
    let ids = messages
        .iter()
        .map(|message| &message["ID"])
        .collect::<Vec<_>>();
    client
        .delete(format!("{root}/messages"))
        .json(&json!({"IDs":ids}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    for statement in [
        "DELETE FROM notifications WHERE user_id = $1",
        r#"DELETE FROM notifications_preferences WHERE "userId" = $1"#,
    ] {
        database
            .query(statement, &[Parameter::Uuid(owner)])
            .await
            .unwrap();
    }
    database
        .query(
            "DELETE FROM users WHERE id = $1",
            &[Parameter::Text(&owner.to_string())],
        )
        .await
        .unwrap();
    database.close().await;
}
