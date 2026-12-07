use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use molecule_api::database::{Database, Parameter};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_notification_preferences::{Channel, NotificationPreferences};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

const PATH: &str = "/me/notification-preferences";
const EVENT: &str = "rust-order.shipped";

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

    database
        .query(
            r#"DELETE FROM notifications_preferences WHERE "userId" = $1"#,
            &[Parameter::Uuid(owner)],
        )
        .await
        .unwrap();
    for id in [owner, stranger] {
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
