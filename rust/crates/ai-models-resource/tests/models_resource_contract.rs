use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use futures_util::stream;
use molecule_api::ai::{AI, AiProvider, Chat, ChatStream, Event, Usage};
use molecule_api::bond::Registry;
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_catalogs::models;
use molecule_api_sqlx::{FailureReporter, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

struct Configured;

impl AiProvider for Configured {
    fn name(&self) -> &str {
        "rust-fixture"
    }
    fn chat(&self, _: Chat) -> ChatStream<'_> {
        Box::pin(stream::once(async {
            Ok(Event::Done {
                usage: Usage::default(),
                provider: None,
            })
        }))
    }
}

async fn request(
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
    let reply = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let (meta, body) = reply.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    (
        meta.status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn authenticated_catalog_filters_live_bonds_and_unselectable_models() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database, &key, AuthConfig::default())
        .await
        .unwrap();
    let bonds = Arc::new(Registry::default());
    let app = auth
        .router()
        .merge(molecule_api_ai_models_resource::router(auth, bonds.clone()));
    let (unauthorized, body) = request(&app, "GET", "/ai/models", None, Value::Null).await;
    assert_eq!(unauthorized, StatusCode::UNAUTHORIZED);
    assert_eq!(body["errorKey"], "resource.error.unauthorized");
    let account = request(
        &app,
        "POST",
        "/users",
        None,
        json!({
            "username":format!("rust-{}", Uuid::new_v4()), "password":Uuid::new_v4().to_string(),
        }),
    )
    .await;
    assert_eq!(account.0, StatusCode::CREATED);
    let token = account.1["accessToken"].as_str().unwrap();
    assert_eq!(
        request(&app, "GET", "/ai/models", Some(token), Value::Null).await,
        (StatusCode::OK, json!({"models":[]}))
    );
    bonds.bond_named(AI, "xai", Arc::new(Configured) as Arc<dyn AiProvider>);
    let (status, listed) = request(&app, "GET", "/ai/models", Some(token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let actual = listed["models"].as_array().unwrap();
    let expected = models::all()
        .iter()
        .filter(|model| model.provider == "xai" && model.is_selectable())
        .map(|model| model.id.as_str())
        .collect::<Vec<_>>();
    assert!(!expected.is_empty());
    assert_eq!(
        actual
            .iter()
            .map(|model| model["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        expected
    );
    assert!(
        actual
            .iter()
            .all(|model| model.get("scheduledPricing").is_none()
                && model["provider"] == "xai"
                && model["label"].is_string())
    );
    bonds.unbond_named(AI, "xai");
    assert_eq!(
        request(&app, "GET", "/ai/models", Some(token), Value::Null)
            .await
            .1,
        json!({"models":[]})
    );
}
