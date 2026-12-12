use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use molecule_api::bond::{Configure, Registry};
use molecule_api::database::{Database, Parameter};
use molecule_api::i18n::{I18N, TranslateOptions, Translator, Values};
use molecule_api::notification_center::{
    BulkNotification, Channel, CreateNotification, NOTIFICATION_CENTER, NotificationCenter,
    NotificationClient, NotificationQuery, PreferencePatch,
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_notification_center_database::DatabaseNotificationCenter;
use molecule_api_notification_resource::router;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

struct Messages;

impl Translator for Messages {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-{key}")
    }
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    payload: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let reply = app
        .clone()
        .oneshot(request.body(Body::from(payload.to_string())).unwrap())
        .await
        .unwrap();
    let (meta, body) = reply.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    (
        meta.status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn user(app: &Router) -> (Uuid, String) {
    let (status, body) = request(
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
        Uuid::parse_str(body["user"]["id"].as_str().unwrap()).unwrap(),
        body["accessToken"].as_str().unwrap().to_owned(),
    )
}

fn notification(kind: &str, with_data: bool) -> CreateNotification {
    CreateNotification {
        kind: kind.to_owned(),
        title: "rust-fixture".to_owned(),
        body: "rust-example".to_owned(),
        data: with_data.then(|| {
            [("unseen".to_owned(), json!([true, null, 2]))]
                .into_iter()
                .collect()
        }),
        channels: with_data.then(|| vec![Channel::InApp]),
    }
}

async fn notification_contract(database: Arc<dyn Database>) {
    let signing_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database.clone(), &signing_key, AuthConfig::default())
        .await
        .unwrap();
    let provider = DatabaseNotificationCenter::open(database.clone())
        .await
        .unwrap();
    let registry = Registry::default();
    let client = NotificationClient::new(&registry);
    assert!(!client.has_provider());
    assert!(registry.validate_bonds().is_err());
    assert!(
        client
            .provider()
            .err()
            .unwrap()
            .to_string()
            .contains("Notification center provider not configured")
    );
    registry.bond(I18N, Arc::new(Messages));
    assert_eq!(
        client.provider().err().unwrap().to_string(),
        "rust-notificationCenter.error.noProvider"
    );
    let provider: Arc<dyn NotificationCenter> = Arc::new(provider);
    client.set_provider(provider.clone()).unwrap();
    registry.bond(NOTIFICATION_CENTER, provider.clone());
    assert!(registry.validate_bonds().is_ok());
    assert!(client.has_provider());
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &provider));
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(client.set_provider(provider.clone()).is_err());
    assert!(!NotificationClient::new(&Registry::default()).has_provider());
    let app = auth.router().merge(router(auth, provider));
    let (owner, token) = user(&app).await;
    let (stranger, stranger_token) = user(&app).await;
    let token = Some(token.as_str());
    let stranger_token = Some(stranger_token.as_str());
    assert_eq!(
        request(&app, "GET", "/notifications", None, Value::Null).await,
        (StatusCode::UNAUTHORIZED, json!({"error":"Unauthorized"}))
    );

    let input = notification("rust-alert", true);
    assert_eq!(
        serde_json::to_value(&input).unwrap(),
        json!({
            "type":"rust-alert","title":"rust-fixture","body":"rust-example",
            "data":{"unseen":[true,null,2]},"channels":["inApp"]
        })
    );
    let first = client.send(owner, input).await.unwrap();
    assert_eq!(first.user_id, owner);
    let bulk = client
        .send_bulk(vec![
            BulkNotification {
                user_id: stranger,
                notification: notification("rust-alert", false),
            },
            BulkNotification {
                user_id: owner,
                notification: notification("rust-message", false),
            },
        ])
        .await
        .unwrap();
    assert_eq!((bulk[0].user_id, bulk[1].user_id), (stranger, owner));
    let page_input = json!({"limit":1,"offset":0,"read":false,"type":"rust-alert"});
    let query: NotificationQuery = serde_json::from_value(page_input.clone()).unwrap();
    assert_eq!(serde_json::to_value(&query).unwrap(), page_input);
    assert_eq!(client.get_all(owner, query).await.unwrap().items[0], first);
    assert_eq!(client.unread_count(owner).await.unwrap(), 2);
    let count = "/notifications/unread-count";
    assert_eq!(
        request(&app, "GET", count, token, Value::Null).await,
        (StatusCode::OK, json!({"count":2}))
    );

    let (status, page) = request(
        &app,
        "GET",
        "/notifications?type=rust-alert&read=false&limit=1e0&offset=-9",
        token,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        page,
        json!({"items":[first],"total":1,"offset":0,"limit":1})
    );
    assert_eq!(page["items"][0]["data"], json!({"unseen":[true,null,2]}));
    assert!(
        page["items"][0]["createdAt"]
            .as_str()
            .unwrap()
            .ends_with('Z')
    );
    let (_, page) = request(
        &app,
        "GET",
        "/notifications?offset=1&limit=900",
        token,
        Value::Null,
    )
    .await;
    assert_eq!(page["limit"], 500);
    assert_eq!(page["total"], 2);
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    let (status, repeated) = request(
        &app,
        "GET",
        "/notifications?limit=1&limit=2&read=true&read=false",
        token,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(repeated["limit"], 50);
    assert_eq!(repeated["total"], 2);
    let (status, repeated_type) = request(
        &app,
        "GET",
        "/notifications?type=rust-alert&type=rust-message",
        token,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(repeated_type["items"], json!([]));
    let (_, outsider_page) = request(
        &app,
        "GET",
        "/notifications?limit=invalid",
        stranger_token,
        Value::Null,
    )
    .await;
    assert_eq!(outsider_page["limit"], 50);
    assert_eq!(outsider_page["items"], json!([bulk[0]]));
    assert!(outsider_page["items"][0].get("data").is_none());

    let foreign = format!("/notifications/{}", first.id);
    let mark = format!("{foreign}/read");
    let unavailable = (StatusCode::NOT_FOUND, json!({"error":"Not Found"}));
    assert!(!client.mark_read(stranger, first.id).await.unwrap());
    assert!(!client.delete(stranger, first.id).await.unwrap());
    assert_eq!(
        request(&app, "POST", &mark, stranger_token, Value::Null).await,
        unavailable
    );
    assert_eq!(
        request(&app, "DELETE", &foreign, stranger_token, Value::Null).await,
        unavailable
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            "/notifications/invalid-id",
            token,
            Value::Null
        )
        .await,
        unavailable
    );
    assert_eq!(
        request(&app, "POST", &mark, token, Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    assert!(client.mark_read(owner, first.id).await.unwrap());
    assert_eq!(
        request(&app, "POST", &mark, token, Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "GET", count, token, Value::Null).await.1,
        json!({"count":1})
    );
    client.mark_all_read(owner).await.unwrap();
    assert_eq!(
        request(&app, "POST", "/notifications/read-all", token, Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "GET", count, token, Value::Null).await.1,
        json!({"count":0})
    );
    assert_eq!(
        request(&app, "GET", count, stranger_token, Value::Null)
            .await
            .1,
        json!({"count":1})
    );
    assert_eq!(
        request(&app, "DELETE", &foreign, token, Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "DELETE", &foreign, token, Value::Null).await,
        unavailable
    );
    assert!(client.delete(owner, bulk[1].id).await.unwrap());

    let pref = "/notifications/preferences";
    let defaults = json!({"email":true,"push":true,"sms":false,"channels":{}});
    assert_eq!(
        serde_json::to_value(client.get_preferences(owner).await.unwrap()).unwrap(),
        defaults
    );
    assert_eq!(
        serde_json::to_value(PreferencePatch::default()).unwrap(),
        json!({})
    );
    assert_eq!(
        request(&app, "PUT", pref, token, json!([])).await,
        (
            StatusCode::BAD_REQUEST,
            json!({"error":"Invalid notification preferences"})
        )
    );
    assert_eq!(
        request(&app, "GET", pref, token, Value::Null).await.1,
        defaults
    );
    let (one, two) = tokio::join!(
        client.set_preferences(
            owner,
            PreferencePatch {
                sms: Some(true),
                ..PreferencePatch::default()
            }
        ),
        client.set_preferences(
            owner,
            PreferencePatch {
                email: Some(false),
                ..PreferencePatch::default()
            }
        ),
    );
    one.unwrap();
    two.unwrap();
    assert_eq!(
        request(
            &app,
            "PUT",
            pref,
            token,
            json!({ "push":false,"channels":{"rust-news":true} })
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "GET", pref, token, Value::Null).await.1,
        json!({"email":false,"push":false,"sms":true,"channels":{"rust-news":true}})
    );
    assert_eq!(
        request(&app, "PUT", pref, token, json!({ "channels":{} }))
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "GET", pref, token, Value::Null).await.1["channels"],
        json!({})
    );
    assert_eq!(
        request(&app, "GET", pref, stranger_token, Value::Null)
            .await
            .1,
        defaults
    );

    for user in [owner, stranger] {
        for sql in [
            "DELETE FROM notifications WHERE user_id = $1",
            "DELETE FROM notification_preferences WHERE user_id = $1",
        ] {
            database.query(sql, &[Parameter::Uuid(user)]).await.unwrap();
        }
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&user.to_string())],
            )
            .await
            .unwrap();
    }
    database.close().await;
}

#[tokio::test]
async fn sqlite_notification_http_and_provider_contract() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    notification_contract(Arc::new(db)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_notification_http_and_provider_contract() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the disposable PostgreSQL URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("the PostgreSQL test URL is invalid"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let db = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    notification_contract(Arc::new(db)).await;
}
