use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use async_trait::async_trait;
use axum::{
    Form, Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use molecule_api::{
    bond::Registry,
    http::HttpError,
    wearable::{
        CredentialsStore, DateRange, SleepStage, UserConnection, WEARABLE, WearableDate,
        WearableProvider, bond_provider, provider, provider_names,
    },
};
use molecule_api_wearable_cloud::{Fitbit, OAuthConfig, Oura, VerifierStore};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

const USER: &str = "rust-wearable-account";
const DAY: &str = "2026-05-01";

#[tokio::test]
async fn fitbit_binds_pkce_and_rotates_once_across_concurrent_daily_reads() {
    let fixture = Fixture::new().await;
    let storage = Arc::new(Credentials::default());
    let verifiers = Arc::new(Verifiers::default());
    let fitbit =
        Arc::new(Fitbit::new(fixture.fitbit(), storage.clone(), Some(verifiers.clone())).unwrap());
    let oura = Arc::new(Oura::new(fixture.oura(), storage.clone()).unwrap());
    let registry = Registry::default();
    assert!(provider(&registry, "fitbit").is_err());
    bond_provider(&registry, fitbit.clone());
    bond_provider(&registry, oura);
    assert_eq!(provider_names(&registry), ["fitbit", "oura"]);
    assert!(registry.get_named(WEARABLE, "rust-unknown").is_none());

    let authorize = fitbit.start_authorize().await.unwrap();
    let query: BTreeMap<_, _> = authorize.url.query_pairs().into_owned().collect();
    assert_eq!(query["state"], authorize.state);
    assert_eq!(query["response_type"], "code");
    assert_eq!(query["scope"], "activity heartrate sleep weight profile");
    assert_eq!(query["code_challenge_method"], "S256");
    let verifier = verifiers.take(&authorize.state).await.unwrap().unwrap();
    let signature = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    assert!(signature == query["code_challenge"]);
    assert!(verifiers.take(&authorize.state).await.unwrap().is_none());
    verifiers.put("rust-fitbit-code", &verifier).await.unwrap();
    let provider = provider(&registry, "fitbit").unwrap();
    let first = provider.connect(USER, "rust-fitbit-code").await.unwrap();
    assert!(verifiers.take("rust-fitbit-code").await.unwrap().is_none());
    assert_eq!(first.provider_account_id, "rust-fitbit-id");
    assert_eq!(first.scopes.unwrap(), ["activity", "weight"]);
    assert!(storage.read(USER, "oura").await.unwrap().is_none());

    let date = day();
    let (left, right) = tokio::join!(
        provider.get_daily_activity(USER, date),
        provider.get_daily_activity(USER, date),
    );
    for activity in [left.unwrap(), right.unwrap()] {
        assert_eq!(activity.steps, 6800);
        assert_eq!(activity.distance_meters, 5100.0);
        assert_eq!(activity.active_minutes, 31.0);
        assert_eq!(activity.resting_heart_rate, Some(57));
    }
    assert_eq!(fixture.calls.fitbit_refresh.load(Ordering::SeqCst), 1);
    let refreshed = storage.read(USER, "fitbit").await.unwrap().unwrap();
    assert!(refreshed.access_token == "rust-fitbit-current");
    assert_eq!(refreshed.connected_at, first.connected_at);
    assert_eq!(refreshed.scopes.unwrap(), ["activity", "weight"]);

    let sleep = provider.get_daily_sleep(USER, date).await.unwrap();
    assert_eq!(sleep[0].id, "20");
    assert_eq!(
        sleep[0].segments.as_ref().unwrap()[0].stage,
        SleepStage::Deep
    );
    assert_eq!(
        sleep[0].segments.as_ref().unwrap()[0].end,
        "2026-05-01T02:05:00.000Z"
    );
    assert_eq!(
        sleep[0].stage_summary.as_ref().unwrap().deep_minutes,
        Some(45.0)
    );
    let heart = provider.get_daily_heart_rate(USER, date).await.unwrap();
    assert_eq!(heart.resting_heart_rate, Some(57));
    let zones = heart.zones.unwrap();
    assert_eq!((zones[0].min_bpm, zones[0].max_bpm), (57, 100));
    assert_eq!(zones.len(), 1);
    let range = DateRange {
        start: date,
        end: "2026-07-01".parse().unwrap(),
    };
    let weight = provider.get_weight(USER, range).await.unwrap();
    assert_eq!(weight[0].recorded_at, "2026-05-01T00:00:00Z");
    assert_eq!(weight[0].weight_kg, 71.5);
    assert_eq!(weight[1].body_fat_percent, Some(19.0));
    provider.disconnect(USER).await.unwrap();
    assert!(storage.read(USER, "fitbit").await.unwrap().is_none());
    assert_eq!(fixture.calls.fitbit_revoke.load(Ordering::SeqCst), 1);
    assert_eq!(
        provider.get_daily_activity(USER, date).await.err(),
        Some(HttpError::Rejected(404))
    );
}

#[tokio::test]
async fn oura_exchanges_confidential_tokens_and_normalizes_sleep_sessions() {
    let fixture = Fixture::new().await;
    let storage = Arc::new(Credentials::default());
    let oura = Oura::new(fixture.oura(), storage.clone()).unwrap();
    let authorize = oura.start_authorize().unwrap();
    let query: BTreeMap<_, _> = authorize.url.query_pairs().into_owned().collect();
    assert_eq!(query["state"], authorize.state);
    assert_eq!(query["scope"], "daily heartrate personal session");
    assert!(!query.contains_key("code_challenge"));
    let connection = oura.connect(USER, "rust-oura-code").await.unwrap();
    assert!(connection.provider_account_id.is_empty());
    let date = day();
    let metrics = oura.get_daily_activity(USER, date).await.unwrap();
    assert_eq!(
        (
            metrics.steps,
            metrics.distance_meters,
            metrics.active_minutes
        ),
        (6021, 3120.0, 42.0)
    );
    assert_eq!(fixture.calls.oura_refresh.load(Ordering::SeqCst), 1);
    let sleep = oura.get_daily_sleep(USER, date).await.unwrap();
    assert!(sleep[0].is_main_sleep);
    assert_eq!(sleep[0].time_asleep_minutes, 420.0);
    assert_eq!(
        sleep[0].stage_summary.as_ref().unwrap().rem_minutes,
        Some(60.0)
    );
    let segments = sleep[0].segments.as_ref().unwrap();
    assert_eq!(segments.len(), 4);
    assert_eq!(segments[0].stage, SleepStage::Deep);
    assert_eq!(segments[0].duration_seconds, 600);
    assert_eq!(segments[0].start, "2026-05-01T00:00:00.000Z");
    assert_eq!(segments[0].end, "2026-05-01T00:10:00.000Z");
    assert_eq!(
        oura.get_daily_heart_rate(USER, date)
            .await
            .unwrap()
            .resting_heart_rate,
        Some(48)
    );
    assert!(
        oura.get_weight(
            USER,
            DateRange {
                start: date,
                end: date
            }
        )
        .await
        .unwrap()
        .is_empty()
    );
    let rejected = oura.connect(USER, "rust-invalid").await.err().unwrap();
    assert_eq!(rejected, HttpError::Rejected(400));
    assert!(!rejected.to_string().contains("rust-private-tokens"));
    assert!(storage.read(USER, "oura").await.unwrap().is_some());
    oura.disconnect(USER).await.unwrap();
    assert!(storage.read(USER, "oura").await.unwrap().is_none());
    assert_eq!(fixture.calls.oura_revoke.load(Ordering::SeqCst), 1);
}

#[derive(Default)]
struct Credentials(Mutex<BTreeMap<(String, String), UserConnection>>);

#[async_trait]
impl CredentialsStore for Credentials {
    async fn read(
        &self,
        user_id: &str,
        provider_name: &str,
    ) -> Result<Option<UserConnection>, HttpError> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .get(&(user_id.into(), provider_name.into()))
            .cloned())
    }

    async fn write(&self, name: &str, connection: &UserConnection) -> Result<(), HttpError> {
        self.0.lock().unwrap().insert(
            (connection.user_id.clone(), name.into()),
            connection.clone(),
        );
        Ok(())
    }

    async fn remove(&self, user_id: &str, provider_name: &str) -> Result<(), HttpError> {
        self.0
            .lock()
            .unwrap()
            .remove(&(user_id.into(), provider_name.into()));
        Ok(())
    }
}

#[derive(Default)]
struct Verifiers(Mutex<BTreeMap<String, Zeroizing<String>>>);

#[async_trait]
impl VerifierStore for Verifiers {
    async fn put(&self, key: &str, verifier: &str) -> Result<(), HttpError> {
        self.0
            .lock()
            .unwrap()
            .insert(key.into(), Zeroizing::new(verifier.to_owned()));
        Ok(())
    }

    async fn take(&self, key: &str) -> Result<Option<Zeroizing<String>>, HttpError> {
        Ok(self.0.lock().unwrap().remove(key))
    }
}

#[derive(Default)]
struct Calls {
    fitbit_refresh: AtomicUsize,
    fitbit_revoke: AtomicUsize,
    oura_refresh: AtomicUsize,
    oura_revoke: AtomicUsize,
}

struct Fixture {
    base: String,
    calls: Arc<Calls>,
    task: tokio::task::JoinHandle<()>,
}

impl Fixture {
    async fn new() -> Self {
        let calls = Arc::new(Calls::default());
        let app = Router::new()
            .route("/{vendor}/token", post(token))
            .route("/{vendor}/revoke", post(revoke))
            .route("/fitbit/api/{*path}", get(fitbit_data))
            .route("/oura/api/usercollection/{resource}", get(oura_data))
            .with_state(calls.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self { base, calls, task }
    }

    fn fitbit(&self) -> OAuthConfig {
        let redirect = "https://app.example.test/rust-fitbit-callback";
        self.config(
            "fitbit",
            OAuthConfig::fitbit("rust-fitbit-client", redirect),
        )
    }

    fn oura(&self) -> OAuthConfig {
        let redirect = "https://app.example.test/rust-oura-callback";
        self.config(
            "oura",
            OAuthConfig::oura("rust-oura-client", "rust-oura-secret", redirect),
        )
    }

    fn config(&self, vendor: &str, mut config: OAuthConfig) -> OAuthConfig {
        config.api_url = format!("{}/{vendor}/api", self.base);
        config.authorize_url = format!("{}/{vendor}/authorize", self.base);
        config.token_url = format!("{}/{vendor}/token", self.base);
        config.revoke_url = format!("{}/{vendor}/revoke", self.base);
        config
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn token(
    Path(vendor): Path<String>,
    State(calls): State<Arc<Calls>>,
    headers: HeaderMap,
    Form(fields): Form<BTreeMap<String, String>>,
) -> Response {
    assert_eq!(headers[header::ACCEPT], "application/json");
    if vendor == "fitbit" {
        assert!(!headers.contains_key(header::AUTHORIZATION));
        assert_eq!(fields["client_id"], "rust-fitbit-client");
    } else {
        assert!(has_oura_basic(&headers));
        assert!(!fields.contains_key("client_id"));
    }
    let refreshed = fields["grant_type"] == "refresh_token";
    if refreshed {
        assert_eq!(fields["refresh_token"], format!("rust-{vendor}-refresh"));
        let counter = if vendor == "fitbit" {
            &calls.fitbit_refresh
        } else {
            &calls.oura_refresh
        };
        counter.fetch_add(1, Ordering::SeqCst);
    } else {
        if fields["code"] == "rust-invalid" {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error_description": "rust-private-tokens"})),
            )
                .into_response();
        }
        assert_eq!(fields["code"], format!("rust-{vendor}-code"));
        assert_eq!(
            fields["redirect_uri"],
            format!("https://app.example.test/rust-{vendor}-callback")
        );
        if vendor == "fitbit" {
            assert_eq!(fields["code_verifier"].len(), 43);
        }
    }
    let mut response = json!({
        "access_token": format!("rust-{vendor}-{}", if refreshed { "current" } else { "first" }),
        "refresh_token": format!("rust-{vendor}-refresh"),
        "expires_in": if vendor == "oura" && !refreshed { 0 } else { 3600 },
    });
    if !refreshed {
        response["scope"] = "activity weight".into();
    }
    if vendor == "fitbit" {
        response["user_id"] = "rust-fitbit-id".into();
    }
    Json(response).into_response()
}

async fn revoke(
    Path(vendor): Path<String>,
    State(calls): State<Arc<Calls>>,
    headers: HeaderMap,
    Form(fields): Form<BTreeMap<String, String>>,
) -> StatusCode {
    if vendor == "fitbit" {
        assert_eq!(fields["token"], "rust-fitbit-current");
        calls.fitbit_revoke.fetch_add(1, Ordering::SeqCst);
        StatusCode::NO_CONTENT
    } else {
        assert!(has_oura_basic(&headers));
        assert_eq!(fields["access_token"], "rust-oura-current");
        calls.oura_revoke.fetch_add(1, Ordering::SeqCst);
        StatusCode::SERVICE_UNAVAILABLE
    }
}

async fn fitbit_data(Path(path): Path<String>, headers: HeaderMap) -> Response {
    assert_eq!(headers[header::ACCEPT_LANGUAGE], "metric");
    if headers[header::AUTHORIZATION] == "Bearer rust-fitbit-first" {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    assert!(headers[header::AUTHORIZATION] == "Bearer rust-fitbit-current");
    let body = match path.as_str() {
        "user/-/activities/date/2026-05-01.json" => json!({"summary": {
            "steps": 6800, "distances": [{"activity": "total", "distance": 5.1}, {"activity": "walk", "distance": 3.1}],
            "caloriesOut": 2200, "lightlyActiveMinutes": 10, "fairlyActiveMinutes": 20,
            "veryActiveMinutes": 1, "restingHeartRate": 57,
        }}),
        "user/-/sleep/date/2026-05-01.json" => json!({"sleep": [{
            "logId": 20, "dateOfSleep": DAY, "startTime": "2026-05-01T02:00:00",
            "endTime": "2026-05-01T08:00:00", "duration": 21600000, "efficiency": 94,
            "levels": { "data": [{"dateTime": "2026-05-01T02:00:00", "level": "deep", "seconds": 300}],
                "summary": {"deep": {"minutes": 45}} },
        }]}),
        "user/-/activities/heart/date/2026-05-01/1d.json" => json!({"activities-heart": [{
            "dateTime": DAY, "value": {"restingHeartRate": 57,
                "heartRateZones": [{"name": "Rust rest", "min": 57, "max": 100, "minutes": 20}, {"name": "missing"}]}
        }]}),
        "user/-/body/log/weight/date/2026-05-01/2026-05-31.json" => json!({"weight": [
            {"logId": 2, "date": "2026-05-02", "time": "05:15:00", "weight": 72.4, "fat": 19},
            {"logId": 1, "date": DAY, "weight": 71.5, "bmi": 22.1},
        ]}),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    Json(body).into_response()
}

async fn oura_data(
    Path(resource): Path<String>,
    Query(params): Query<BTreeMap<String, String>>,
    headers: HeaderMap,
) -> Json<Value> {
    assert!(headers[header::AUTHORIZATION] == "Bearer rust-oura-current");
    let body = if resource == "heartrate" {
        assert_eq!(params["start_datetime"], "2026-05-01T00:00:00+00:00");
        assert_eq!(params["end_datetime"], "2026-05-01T23:59:59+00:00");
        json!({"data": [{"bpm": 0}, {"bpm": 75}, {"bpm": 48}]})
    } else {
        assert_eq!(params["start_date"], DAY);
        assert_eq!(params["end_date"], DAY);
        if resource == "sleep" {
            json!({"data": [{
                "day": DAY, "id": "rust-session", "type": "long_sleep", "efficiency": 96,
                "bedtime_start": "2026-05-01T02:00:00+02:00", "bedtime_end": "2026-05-01T09:30:00+02:00",
                "time_in_bed": 27000, "total_sleep_duration": 25200, "rem_sleep_duration": 3600,
                "sleep_phase_5_min": "11234",
            }]})
        } else {
            assert_eq!(resource, "daily_activity");
            json!({"data": [{
                "day": DAY, "steps": 6021, "equivalent_walking_distance": 3120,
                "total_calories": 2200, "high_activity_time": 120,
                "medium_activity_time": 600, "low_activity_time": 1800,
            }]})
        }
    };
    Json(body)
}

fn has_oura_basic(headers: &HeaderMap) -> bool {
    headers[header::AUTHORIZATION]
        == format!(
            "Basic {}",
            STANDARD.encode("rust-oura-client:rust-oura-secret")
        )
}

fn day() -> WearableDate {
    DAY.parse().unwrap()
}
