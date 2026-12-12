use std::collections::BTreeMap;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use molecule_api::http::HttpError;
use molecule_api::logger::{Entry, LOGGER, Logger};
use molecule_api::secrets::{
    ConfigStatus, Definition, Definitions, SECRETS, SecretError, SecretValue, SecretsProvider,
    config_report, get_required, sync_to_command, validate,
};
use molecule_api::{
    analytics::{ANALYTICS, Analytics, AnalyticsError, BondFailures, Event, PageView, User},
    bond::Registry,
};
use molecule_api_secrets_doppler::{Config, Doppler};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use url::form_urlencoded;

const FIXTURE_NAME: &str = "RUST_DOPPLER_FIXTURE";
const FIXTURE_VALUE: &str = "rust-synthetic-secret-fixture";
const FIXTURE_TOKEN: &str = "rust-synthetic-vault-token";

type Query = BTreeMap<String, String>;

#[derive(Debug)]
enum Call {
    Get(String, HeaderMap, Query),
    Patch(HeaderMap, Value),
}

#[derive(Clone)]
struct Fixture {
    calls: mpsc::UnboundedSender<Call>,
    responses: Arc<Mutex<Vec<StatusCode>>>,
    values: Arc<Mutex<BTreeMap<String, String>>>,
}

impl Fixture {
    fn status(&self, fallback: StatusCode) -> StatusCode {
        self.responses.lock().unwrap().pop().unwrap_or(fallback)
    }
}

#[derive(Default)]
struct CaptureLog(Mutex<Vec<String>>);

impl Logger for CaptureLog {
    fn emit(&self, entry: Entry<'_>) {
        self.0
            .lock()
            .unwrap()
            .push(format!("{} {:?}", entry.message, entry.fields));
    }
}

struct CaptureFailure(mpsc::UnboundedSender<Event>);

#[async_trait::async_trait]
impl Analytics for CaptureFailure {
    async fn identify(&self, _user: User) -> Result<(), AnalyticsError> {
        Ok(())
    }
    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.0.send(event).expect("failure collector is active");
        Ok(())
    }
    async fn page(&self, _page: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }
}

async fn read(
    State(fixture): State<Fixture>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let query = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect::<Query>();
    let status = fixture.status(StatusCode::OK);
    let response = if !status.is_success() {
        (status, Json(json!({"error":FIXTURE_TOKEN}))).into_response()
    } else if uri.path().ends_with("names") {
        let values = fixture.values.lock().unwrap();
        Json(json!({"names":values.keys().collect::<Vec<_>>()})).into_response()
    } else {
        let values = fixture.values.lock().unwrap();
        Json(json!(*values)).into_response()
    };
    fixture
        .calls
        .send(Call::Get(uri.path().to_owned(), headers, query))
        .unwrap();
    response
}

async fn patch(
    State(fixture): State<Fixture>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let status = fixture.status(StatusCode::NO_CONTENT);
    if status.is_success() {
        let changed: BTreeMap<String, String> =
            serde_json::from_value(body["secrets"].clone()).unwrap();
        fixture.values.lock().unwrap().extend(changed);
    }
    fixture.calls.send(Call::Patch(headers, body)).unwrap();
    status.into_response()
}

type Seen = mpsc::UnboundedReceiver<Call>;

async fn fixture(
    statuses: &[StatusCode],
    fallback: bool,
) -> (
    Arc<Doppler>,
    Seen,
    Arc<CaptureLog>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, requests) = mpsc::unbounded_channel();
    let fixture = Fixture {
        calls: observed,
        responses: Arc::new(Mutex::new(statuses.iter().rev().copied().collect())),
        values: Arc::new(Mutex::new(BTreeMap::from([(
            FIXTURE_NAME.to_owned(),
            FIXTURE_VALUE.to_owned(),
        )]))),
    };
    let app = Router::new()
        .route("/v3/configs/config/secrets/download", get(read))
        .route("/v3/configs/config/secrets/names", get(read))
        .route("/v3/configs/config/secrets", post(patch))
        .with_state(fixture);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v3", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let logger = Arc::new(CaptureLog::default());
    let provider = Doppler::new(
        Some(FIXTURE_TOKEN),
        Config {
            base_url,
            project: Some("rust-vault-project".to_owned()),
            config: Some("rust-vault-test".to_owned()),
            fallback_to_environment: Some(fallback),
            ..Config::default()
        },
    )
    .unwrap()
    .with_logger(logger.clone());
    (Arc::new(provider), requests, logger, server)
}

#[tokio::test]
async fn doppler_reports_scoped_failure_classes_without_credential_payloads() {
    let endpoints = [StatusCode::SERVICE_UNAVAILABLE, StatusCode::FORBIDDEN];
    let (provider, mut calls, logger, server) = fixture(&endpoints, false).await;
    let registry = Arc::new(Registry::default());
    let (sender, mut receiver) = mpsc::unbounded_channel();
    registry.bond(ANALYTICS, Arc::new(CaptureFailure(sender)));
    let provider = Arc::try_unwrap(provider)
        .unwrap_or_else(|_| panic!("fixture owns one provider"))
        .with_failure_tracking(Arc::new(BondFailures::attached(&registry)));
    assert!(provider.get_many(&[]).await.unwrap().is_empty());
    assert!(calls.try_recv().is_err());
    assert!(matches!(
        provider.get(FIXTURE_NAME).await,
        Err(SecretError::Http(HttpError::Rejected(503)))
    ));
    assert!(matches!(
        provider.get_many(&[FIXTURE_NAME.to_owned()]).await,
        Err(SecretError::Http(HttpError::Rejected(403)))
    ));
    let mut redacted = BTreeMap::new();
    for _ in endpoints {
        let event = tokio::time::timeout(Duration::from_secs(2), receiver.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.name, "bond.failure");
        let fields = event.properties.unwrap();
        let serialized = serde_json::to_string(&fields).unwrap();
        assert!(
            !serialized.contains(FIXTURE_NAME)
                && !serialized.contains(FIXTURE_TOKEN)
                && !serialized.contains(FIXTURE_VALUE)
        );
        assert_eq!(fields["bond"], "secrets-doppler");
        redacted.insert(
            fields["operation"].as_str().unwrap().to_owned(),
            fields["errorName"].as_str().unwrap().to_owned(),
        );
        let Call::Get(_, headers, _) = calls.try_recv().unwrap() else {
            panic!("expected scoped metadata request");
        };
        assert_eq!(headers[header::CONTENT_TYPE], "application/json");
    }
    assert_eq!(redacted["get"], "Http503");
    assert_eq!(redacted["getMany"], "DopplerAccessDenied");
    assert!(
        logger
            .0
            .lock()
            .unwrap()
            .iter()
            .all(|entry| !entry.contains(FIXTURE_TOKEN) && !entry.contains(FIXTURE_VALUE))
    );
    server.abort();
}

#[tokio::test]
async fn doppler_caches_reads_and_invalidates_on_scoped_fixture_writes_without_leaking_values() {
    let (provider, mut calls, logger, server) = fixture(&[], false).await;
    let registry = Registry::default();
    registry.bond(SECRETS, provider.clone());
    registry.bond(LOGGER, logger);
    assert_eq!(registry.require(SECRETS).unwrap().name(), "doppler");
    assert!(
        get_required(&registry, FIXTURE_NAME)
            .await
            .unwrap()
            .expose()
            == FIXTURE_VALUE
    );
    let Call::Get(path, headers, query) = calls.try_recv().unwrap() else {
        panic!("expected vault download")
    };
    assert_eq!(path, "/v3/configs/config/secrets/download");
    assert!(headers[header::AUTHORIZATION] == format!("Bearer {FIXTURE_TOKEN}"));
    assert_eq!(query["format"], "json");
    assert_eq!(query["project"], "rust-vault-project");
    assert_eq!(query["config"], "rust-vault-test");
    let all = provider
        .get_many(&[FIXTURE_NAME.to_owned(), "RUST_ABSENT".to_owned()])
        .await
        .unwrap();
    assert!(all[FIXTURE_NAME].is_some());
    assert!(all["RUST_ABSENT"].is_none());
    assert!(!format!("{all:?}").contains(FIXTURE_VALUE));
    assert!(calls.try_recv().is_err());

    let catalog = Definitions::default();
    Doppler::register_definition(&catalog);
    let mut definition =
        Definition::required(FIXTURE_NAME, "synthetic fixture for the value-free report");
    definition.pattern = Some("^rust-".to_owned());
    catalog.register(definition.clone());
    let mut optional = Definition::required("RUST_MISSING_OPTIONAL", "fallback fixture");
    optional.required = false;
    optional.default = Some(SecretValue::new("rust-never-log-default"));
    catalog.register(optional);
    let keys = [FIXTURE_NAME.to_owned(), "RUST_MISSING_OPTIONAL".to_owned()];
    let report = config_report(&registry, &catalog, Some(&keys)).await;
    assert!(report.ok);
    assert_eq!(report.entries[0].status, ConfigStatus::Set);
    assert_eq!(report.entries[1].status, ConfigStatus::Default);
    let serialized = serde_json::to_string(&report).unwrap();
    assert!(!serialized.contains(FIXTURE_VALUE) && !serialized.contains("rust-never-log-default"));
    let result = validate(&registry, &[definition]).await.unwrap();
    assert!(result[0].valid);
    assert_eq!(result[0].value, Some("***"));
    let mut command = Command::new("rust-fixture-command");
    sync_to_command(&registry, &mut command, &keys)
        .await
        .unwrap();
    assert!(
        command
            .get_envs()
            .any(|(key, value)| key == FIXTURE_NAME && value.is_some())
    );

    let replacement = SecretValue::new("rust-synthetic-replacement");
    provider.set(FIXTURE_NAME, &replacement).await.unwrap();
    let Call::Patch(headers, patch) = calls.try_recv().unwrap() else {
        panic!("expected vault fixture mutation")
    };
    assert!(headers[header::AUTHORIZATION] == format!("Bearer {FIXTURE_TOKEN}"));
    assert_eq!(patch["config"], "rust-vault-test");
    assert!(patch["secrets"][FIXTURE_NAME] == replacement.expose());
    assert!(provider.get(FIXTURE_NAME).await.unwrap().unwrap().expose() == replacement.expose());
    calls.try_recv().unwrap();
    provider.delete(FIXTURE_NAME).await.unwrap();
    let Call::Patch(_, patch) = calls.try_recv().unwrap() else {
        panic!("expected fixture deletion")
    };
    assert!(patch["secrets"][FIXTURE_NAME] == "");
    assert!(
        provider
            .get(FIXTURE_NAME)
            .await
            .unwrap()
            .unwrap()
            .expose()
            .is_empty()
    );
    calls.try_recv().unwrap();
    assert_eq!(provider.names_count().await.unwrap(), 1);
    let Call::Get(path, _, query) = calls.try_recv().unwrap() else {
        panic!("expected metadata-only read")
    };
    assert!(path.ends_with("/names"));
    assert!(!query.contains_key("format"));
    server.abort();
}

#[tokio::test]
async fn doppler_denial_discards_cache_and_blocks_environment_fallback_until_recovery() {
    let statuses = [
        StatusCode::SERVICE_UNAVAILABLE,
        StatusCode::OK,
        StatusCode::FORBIDDEN,
        StatusCode::SERVICE_UNAVAILABLE,
        StatusCode::OK,
    ];
    let (provider, mut calls, logger, server) = fixture(&statuses, true).await;
    assert!(provider.get("PATH").await.unwrap().is_some());
    assert!(provider.get(FIXTURE_NAME).await.unwrap().is_some());
    assert!(!provider.is_available().await);
    assert!(matches!(
        provider.get("PATH").await,
        Err(SecretError::Http(HttpError::Rejected(403)))
    ));
    assert!(provider.is_available().await);
    assert!(provider.get(FIXTURE_NAME).await.unwrap().is_some());
    for _ in statuses {
        calls.try_recv().unwrap();
    }
    assert!(calls.try_recv().is_err());
    let logs = logger.0.lock().unwrap();
    assert!(
        logs.iter()
            .any(|entry| entry.contains("Using the process environment"))
    );
    assert!(
        logs.iter()
            .all(|entry| !entry.contains(FIXTURE_VALUE) && !entry.contains(FIXTURE_TOKEN))
    );
    server.abort();
}

#[tokio::test]
async fn doppler_failed_writes_preserve_cache_only_until_explicit_denial() {
    let statuses = [
        StatusCode::OK,
        StatusCode::SERVICE_UNAVAILABLE,
        StatusCode::FORBIDDEN,
        StatusCode::SERVICE_UNAVAILABLE,
        StatusCode::OK,
        StatusCode::NO_CONTENT,
        StatusCode::OK,
    ];
    let (provider, mut calls, _, server) = fixture(&statuses, true).await;
    let replacement = SecretValue::new("rust-synthetic-replacement");
    assert!(provider.get(FIXTURE_NAME).await.unwrap().unwrap().expose() == FIXTURE_VALUE);
    assert!(matches!(
        provider.set(FIXTURE_NAME, &replacement).await,
        Err(SecretError::Http(HttpError::Rejected(503)))
    ));
    assert!(provider.get(FIXTURE_NAME).await.unwrap().unwrap().expose() == FIXTURE_VALUE);
    assert!(matches!(
        provider.set(FIXTURE_NAME, &replacement).await,
        Err(SecretError::Http(HttpError::Rejected(403)))
    ));
    assert!(matches!(
        provider.get(FIXTURE_NAME).await,
        Err(SecretError::Http(HttpError::Rejected(403)))
    ));
    assert!(provider.get(FIXTURE_NAME).await.unwrap().unwrap().expose() == FIXTURE_VALUE);
    provider.set(FIXTURE_NAME, &replacement).await.unwrap();
    assert!(provider.get(FIXTURE_NAME).await.unwrap().unwrap().expose() == replacement.expose());
    for is_write in [false, true, true, false, false, true, false] {
        assert_eq!(
            matches!(calls.try_recv().unwrap(), Call::Patch(..)),
            is_write
        );
    }
    assert!(calls.try_recv().is_err());
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured Doppler credentials and only requests names metadata"]
async fn doppler_live_authenticates_metadata_without_retrieving_secret_values() {
    let provider = Doppler::from_environment().expect("Doppler configuration unavailable");
    provider
        .names_count()
        .await
        .unwrap_or_else(|error| panic!("Doppler metadata request failed: {error}"));
}
