use std::collections::BTreeMap;

use axum::{
    Json, Router,
    extract::{Path, Query as HttpQuery},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::get,
};
use molecule_api::{
    code_sandbox::{Query, SandboxError, SandboxInventory, Status},
    secrets::SecretValue,
};
use molecule_api_code_sandbox_flyio_sprites::{Config, Sprites, sprite_name_for};
use serde_json::{Value, json};

fn sprite(name: &str, status: &str) -> Value {
    json!({
        "name":name, "status":status,"created_at":"2026-12-08T10:00:00Z",
        "last_running_at":"2026-12-08T14:00:00Z",
        "labels":{"projectId":"rust-project"}
    })
}

async fn fixture(repeat: bool) -> (String, tokio::task::JoinHandle<()>) {
    let app=Router::new()
        .route("/v1/sprites",get(move |headers:HeaderMap,HttpQuery(query):HttpQuery<BTreeMap<String,String>>| async move {
            assert_eq!(headers[header::AUTHORIZATION],"Bearer rust-fixture-value");
            assert_eq!(query["prefix"],"rust-sprite-");
            assert_eq!(query["max_results"],"50");
            match query.get("continuation_token").map(String::as_str) {
                None => Json(json!({"sprites":[sprite("rust-sprite-one","running"),sprite("elsewhere","cold")],"has_more":true,"next_continuation_token":"opaque=next"})),
                Some("opaque=next") if repeat => Json(json!({"sprites":[],"has_more":true,"next_continuation_token":"opaque=next"})),
                Some("opaque=next") => Json(json!({"sprites":[sprite("rust-sprite-two","warm"),sprite("rust-sprite-three","cold")],"has_more":false})),
                _ => panic!("unexpected pagination cursor"),
            }
        }))
        .route("/v1/sprites/{name}",get(|Path(name):Path<String>| async move {
            if name=="rust-sprite-one" { return Json(sprite(&name,"running")).into_response(); }
            StatusCode::NOT_FOUND.into_response()
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (endpoint, task)
}

fn provider(endpoint: String) -> Sprites {
    Sprites::new(
        &SecretValue::new("rust-fixture-value"),
        Config {
            endpoint,
            prefix: "rust-sprite-".into(),
            ..Config::default()
        },
    )
    .unwrap()
}

#[tokio::test]
async fn sprites_inventory_paginates_the_pinned_api_and_scopes_names() {
    let (endpoint, task) = fixture(false).await;
    let provider = provider(endpoint);
    let found = provider
        .find(&Query {
            project_id: Some("rust-project".into()),
            ..Query::default()
        })
        .await
        .unwrap();
    assert_eq!(found.len(), 3);
    assert_eq!(found[0].status, Status::Running);
    assert_eq!(found[1].status, Status::Sleeping);
    assert_eq!(found[2].status, Status::Stopped);
    assert!(found[0].started_at.is_some() && found[0].created_at.is_some());
    assert_eq!(
        provider.describe(&found[0].id).await.unwrap().unwrap(),
        found[0]
    );
    assert!(
        provider
            .describe("rust-sprite-missing")
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        provider.describe("elsewhere").await,
        Err(SandboxError::InvalidConfiguration)
    );
    task.abort();
}

#[tokio::test]
async fn sprites_inventory_rejects_repeated_pages_and_matches_naming_rules() {
    let (endpoint, task) = fixture(true).await;
    assert_eq!(
        provider(endpoint).find(&Query::default()).await,
        Err(SandboxError::RepeatedPage)
    );
    assert_eq!(
        sprite_name_for("rust-sprite-", " RUST/Example 01 ").unwrap(),
        "rust-sprite-rust-example-01"
    );
    assert_eq!(
        sprite_name_for("rust-sprite-", &"p".repeat(200))
            .unwrap()
            .len(),
        63
    );
    assert!(sprite_name_for("rust-sprite-", " / ").is_err());
    task.abort();
}
