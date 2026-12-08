use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU8, AtomicUsize, Ordering},
    },
};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, put},
};
use molecule_api::{
    http::HttpError,
    secrets::{Definitions, SecretError, SecretValue, SecretsProvider},
};
use molecule_api_secrets_molecule::{Options, Vault, register_secrets};
use serde_json::{Value, json};

#[tokio::test]
async fn molecule_vault_protocol_scopes_cache_busts_mutations_and_fails_closed_on_denial() {
    let model = Arc::new(Service::default());
    model.values.lock().unwrap().extend([
        ("RUST_FIRST".into(), "fixture first".into()),
        ("RUST_OTHER".into(), "fixture other".into()),
    ]);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1/vault", listener.local_addr().unwrap());
    let router = Router::new()
        .route("/v1/vault/secrets", get(read))
        .route("/v1/vault/secrets/{key}", put(write).delete(remove))
        .with_state(model.clone());
    let runner = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let options = || Options {
        vault_url: endpoint.clone(),
        ..Options::default()
    };
    let fallback = Arc::new(|key: &str| {
        key.starts_with("RUST_")
            .then(|| SecretValue::new("fallback fixture"))
    });
    let vault = Vault::with_environment(
        Some(&SecretValue::new("rust-vault-fixture")),
        Some("rust-vault-app"),
        options(),
        fallback.clone(),
    )
    .unwrap();
    assert_eq!(vault.name(), "molecule");
    assert_value(&vault, "RUST_FIRST", "fixture first").await;
    assert_value(&vault, "RUST_FIRST", "fixture first").await;
    assert_eq!(model.requests.load(Ordering::Relaxed), 1);
    assert_value(&vault, "RUST_OTHER", "fixture other").await;
    assert_eq!(model.requests.load(Ordering::Relaxed), 2);
    assert!(vault.get("RUST_MISSING").await.unwrap().is_none());
    assert!(vault.get("RUST_MISSING").await.unwrap().is_none());
    assert_eq!(model.requests.load(Ordering::Relaxed), 3);

    model.mode.store(1, Ordering::Relaxed);
    let mixed = vault
        .get_many(&[
            "RUST_FIRST".into(),
            "RUST_MISSING".into(),
            "RUST_NEW".into(),
        ])
        .await
        .unwrap();
    assert!(mixed["RUST_FIRST"].as_ref().unwrap().expose() == "fixture first");
    assert!(mixed["RUST_MISSING"].is_none());
    assert!(mixed["RUST_NEW"].as_ref().unwrap().expose() == "fallback fixture");
    assert!(!vault.is_available().await);

    model.mode.store(2, Ordering::Relaxed);
    assert!(matches!(
        vault.get("RUST_NEW").await,
        Err(SecretError::Http(HttpError::Rejected(403)))
    ));
    model.mode.store(1, Ordering::Relaxed);
    assert!(matches!(
        vault.get("RUST_FIRST").await,
        Err(SecretError::Http(HttpError::Rejected(403)))
    ));
    model.mode.store(0, Ordering::Relaxed);
    assert!(vault.is_available().await);
    assert_value(&vault, "RUST_FIRST", "fixture first").await;
    vault
        .set("RUST_FIRST", &SecretValue::new("fixture replacement"))
        .await
        .unwrap();
    assert_value(&vault, "RUST_FIRST", "fixture replacement").await;
    vault.delete("RUST_FIRST").await.unwrap();
    assert!(vault.get("RUST_FIRST").await.unwrap().is_none());
    assert!(matches!(
        vault.delete("..").await,
        Err(SecretError::Http(HttpError::InvalidRequest))
    ));

    let configured = Definitions::default();
    register_secrets(&configured);
    assert!(configured.get("MOLECULE_VAULT_TOKEN").unwrap().required);
    assert!(configured.get("MOLECULE_APP_ID").unwrap().required);
    assert!(
        configured
            .get("MOLECULE_VAULT_URL")
            .unwrap()
            .default
            .is_some()
    );
    let unconfigured = Vault::with_environment(None, None, options(), fallback).unwrap();
    let previous = model.requests.load(Ordering::Relaxed);
    assert_value(&unconfigured, "RUST_UNCONFIGURED", "fallback fixture").await;
    assert!(!unconfigured.is_available().await);
    assert_eq!(model.requests.load(Ordering::Relaxed), previous);
    runner.abort();
}

#[derive(Default)]
struct Service {
    requests: AtomicUsize,
    mode: AtomicU8,
    values: Mutex<BTreeMap<String, String>>,
}

async fn read(
    State(model): State<Arc<Service>>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    model.requests.fetch_add(1, Ordering::Relaxed);
    verify(headers);
    match model.mode.load(Ordering::Relaxed) {
        1 => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
        2 => return StatusCode::FORBIDDEN.into_response(),
        _ => {}
    }
    if let Some(keys) = query.get("keys") {
        assert!(keys.split(',').all(|key| key.starts_with("RUST_")));
    }
    // A permissive fixture returns unsolicited keys to test that only requested ones are cached.
    Json(json!(*model.values.lock().unwrap())).into_response()
}

async fn write(
    State(model): State<Arc<Service>>,
    headers: HeaderMap,
    Path(key): Path<String>,
    Json(input): Json<Value>,
) -> StatusCode {
    verify(headers);
    model
        .values
        .lock()
        .unwrap()
        .insert(key, input["value"].as_str().unwrap().to_owned());
    StatusCode::NO_CONTENT
}

async fn remove(
    State(model): State<Arc<Service>>,
    headers: HeaderMap,
    Path(key): Path<String>,
) -> StatusCode {
    verify(headers);
    model.values.lock().unwrap().remove(&key);
    StatusCode::NO_CONTENT
}

fn verify(headers: HeaderMap) {
    assert!(headers[header::AUTHORIZATION] == "Bearer rust-vault-fixture");
    assert!(headers["x-molecule-app-id"] == "rust-vault-app");
}

async fn assert_value(vault: &Vault, key: &str, expected: &str) {
    let value = vault.get(key).await.unwrap().unwrap();
    assert!(
        value.expose() == expected,
        "configured fixture value is incorrect"
    );
    assert_eq!(format!("{value:?}"), "[REDACTED]");
}
