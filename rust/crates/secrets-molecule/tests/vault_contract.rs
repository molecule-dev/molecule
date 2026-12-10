use std::{
    collections::{BTreeMap, HashMap},
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU8, AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use molecule_api::{
    analytics::{ANALYTICS, Analytics, AnalyticsError, BondFailures, Event, PageView, User},
    bond::Registry,
    http::HttpError,
    logger::{Entry, Level, Logger},
    secrets::{Definitions, SECRETS, SecretError, SecretValue, SecretsProvider, sync_to_command},
};
use molecule_api_secrets_molecule::{Options, Vault, register_secrets};
use serde_json::{Value, json};
use tokio::sync::mpsc;

struct Capture(mpsc::UnboundedSender<Event>);

#[derive(Default)]
struct CaptureLog(Mutex<Vec<String>>);

impl Logger for CaptureLog {
    fn emit(&self, entry: Entry<'_>) {
        assert_eq!(entry.level, Level::Warn);
        assert!(entry.fields.is_empty());
        self.0.lock().unwrap().push(entry.message.to_owned());
    }
}

#[async_trait::async_trait]
impl Analytics for Capture {
    async fn identify(&self, _user: User) -> Result<(), AnalyticsError> {
        Ok(())
    }
    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.0.send(event).expect("analytics observer is active");
        Ok(())
    }
    async fn page(&self, _page: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }
}

#[tokio::test]
async fn molecule_vault_tracks_failures_without_secret_names_or_values() {
    let registry = Arc::new(Registry::default());
    let (sender, mut receiver) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(Capture(sender)));
    let logger = Arc::new(CaptureLog::default());
    let vault = Vault::with_environment(None, None, Options::default(), Arc::new(|_| None))
        .unwrap()
        .with_logger(logger.clone())
        .with_failure_tracking(Arc::new(BondFailures::attached(&registry)));
    assert!(vault.get("RUST_PRIVATE_FIXTURE").await.unwrap().is_none());
    let failure = tokio::time::timeout(Duration::from_secs(2), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(failure.name, "bond.failure");
    assert_eq!(
        logger.0.lock().unwrap().as_slice(),
        ["Molecule vault lookup failed. Using the configured environment."]
    );
    assert_eq!(
        json!(failure.properties),
        json!({
            "bond":"secrets-molecule", "operation":"get", "errorName":"VaultNotConfigured"
        })
    );
}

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
    assert!(matches!(
        vault.get("RUST_FIRST,RUST_OTHER").await,
        Err(SecretError::Http(HttpError::InvalidRequest))
    ));
    assert!(matches!(
        vault.get("").await,
        Err(SecretError::Http(HttpError::InvalidRequest))
    ));
    assert_eq!(model.requests.load(Ordering::Relaxed), 0);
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
    let application = Registry::default();
    application.bond(SECRETS, Arc::new(vault));
    let previous_other = std::env::var_os("RUST_OTHER");
    let mut child = Command::new("rust-fixture-child");
    sync_to_command(&application, &mut child, &["RUST_OTHER".to_owned()])
        .await
        .unwrap();
    let selected: Vec<_> = child.get_envs().collect();
    assert!(
        matches!(selected.as_slice(), [(key, Some(value))] if *key == "RUST_OTHER" && *value == "fixture other")
    );
    assert!(std::env::var_os("RUST_OTHER") == previous_other);

    let strict = Vault::with_environment(
        Some(&SecretValue::new("rust-vault-fixture")),
        Some("rust-vault-app"),
        Options {
            cache_ttl: Duration::ZERO,
            stale_while_error: false,
            ..options()
        },
        fallback.clone(),
    )
    .unwrap();
    assert_value(&strict, "RUST_OTHER", "fixture other").await;
    model.mode.store(1, Ordering::Relaxed);
    assert_value(&strict, "RUST_OTHER", "fallback fixture").await;
    model.mode.store(0, Ordering::Relaxed);
    let unconfigured = Vault::with_environment(None, None, options(), fallback).unwrap();
    let previous = model.requests.load(Ordering::Relaxed);
    assert_value(&unconfigured, "RUST_UNCONFIGURED", "fallback fixture").await;
    assert!(!unconfigured.is_available().await);
    assert_eq!(model.requests.load(Ordering::Relaxed), previous);
    runner.abort();
}

#[tokio::test]
#[ignore = "requires the pinned published Node provider"]
async fn published_molecule_vault_matches_the_scoped_loopback_contract() {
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
        .route("/fixture/mode/{value}", post(set_mode))
        .with_state(model.clone());
    let runner = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let result = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/published_vault_reference.mjs"
            ))
            .arg(endpoint)
            .env("RUST_NEW", "fallback fixture")
            .env_remove("MOLECULE_VAULT_TOKEN")
            .env_remove("MOLECULE_APP_ID")
            .env_remove("MOLECULE_VAULT_URL")
            .output()
            .expect("published vault fixture starts")
    })
    .await
    .unwrap();
    runner.abort();
    assert!(result.status.success(), "published vault fixture failed");
    let stdout = String::from_utf8(result.stdout).unwrap();
    let checks: BTreeMap<String, bool> = serde_json::from_str(
        stdout
            .lines()
            .find_map(|line| line.strip_prefix("RUST_VAULT_CONTRACT:"))
            .expect("boolean fixture checks"),
    )
    .unwrap();
    assert_eq!(checks.len(), 15);
    assert!(checks.values().all(|pass| *pass));
    assert_eq!(model.requests.load(Ordering::Relaxed), 14);
    assert!(!model.values.lock().unwrap().contains_key("RUST_FIRST"));
}

async fn set_mode(State(model): State<Arc<Service>>, Path(value): Path<u8>) -> StatusCode {
    model.mode.store(value, Ordering::Relaxed);
    StatusCode::NO_CONTENT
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
    assert!(headers[header::CONTENT_TYPE] == "application/json");
}

async fn assert_value(vault: &Vault, key: &str, expected: &str) {
    let value = vault.get(key).await.unwrap().unwrap();
    assert!(
        value.expose() == expected,
        "configured fixture value is incorrect"
    );
    assert_eq!(format!("{value:?}"), "[REDACTED]");
}
