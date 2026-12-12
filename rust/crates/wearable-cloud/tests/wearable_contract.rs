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

#[tokio::test]
async fn fitbit_confidential_client_proactive_refresh_and_error_redaction() {
    use molecule_api::secrets::Definitions;
    use molecule_api_wearable_cloud::{base64_url_encode, fitbit, sha256_base64_url};

    let definitions = Definitions::default();
    fitbit::register_secrets(&definitions);
    assert!(definitions.get("OAUTH_FITBIT_CLIENT_ID").is_some());
    let secret_def = definitions.get("OAUTH_FITBIT_CLIENT_SECRET").unwrap();
    assert!(!secret_def.required);
    assert_eq!(base64_url_encode(&[0]), "AA");
    assert_eq!(sha256_base64_url("abc").len(), 43);
    assert_eq!(fitbit::map_sleep_stage("wake"), SleepStage::Awake);
    assert_eq!(fitbit::map_sleep_stage("awake"), SleepStage::Awake);
    assert_eq!(fitbit::map_sleep_stage("restless"), SleepStage::Restless);
    assert_eq!(fitbit::map_sleep_stage("asleep"), SleepStage::Asleep);
    assert_eq!(fitbit::map_sleep_stage("weird"), SleepStage::Unknown);

    let refreshes = Arc::new(AtomicUsize::new(0));
    let data_calls = Arc::new(AtomicUsize::new(0));
    let revokes = Arc::new(AtomicUsize::new(0));
    let refreshes_r = refreshes.clone();
    let data_calls_r = data_calls.clone();
    let revokes_r = revokes.clone();

    let expected_basic = format!(
        "Basic {}",
        STANDARD.encode("fitbit-conf-id:fitbit-conf-secret")
    );
    let expected_basic_tok = expected_basic.clone();
    let expected_basic_rev = expected_basic.clone();

    let app = Router::new()
        .route(
            "/token",
            post(
                move |headers: HeaderMap, Form(fields): Form<BTreeMap<String, String>>| {
                    let expected = expected_basic_tok.clone();
                    let refreshes = refreshes_r.clone();
                    async move {
                        assert_eq!(headers[header::AUTHORIZATION], expected);
                        assert!(!fields.contains_key("client_id"));
                        match fields.get("grant_type").map(String::as_str) {
                            Some("authorization_code") => {
                                if fields.get("code").map(String::as_str) == Some("malformed-code")
                                {
                                    return Json(json!({
                                        "error": "invalid_grant",
                                        "error_description": "access_token=secret-leak-token"
                                    }))
                                    .into_response();
                                }
                                Json(json!({
                                    "access_token": "conf-access-1",
                                    "refresh_token": "conf-refresh-1",
                                    "expires_in": 0,
                                    "scope": "activity sleep",
                                    "user_id": "conf-user"
                                }))
                                .into_response()
                            }
                            Some("refresh_token") => {
                                refreshes.fetch_add(1, Ordering::SeqCst);
                                if fields.get("refresh_token").map(String::as_str)
                                    == Some("conf-refresh-bad")
                                {
                                    return (
                                        StatusCode::BAD_REQUEST,
                                        Json(json!({
                                            "error_description": "refresh_token=conf-refresh-bad"
                                        })),
                                    )
                                        .into_response();
                                }
                                Json(json!({
                                    "access_token": "conf-access-2",
                                    "refresh_token": "conf-refresh-2",
                                    "expires_in": 3600,
                                    "scope": ""
                                }))
                                .into_response()
                            }
                            _ => StatusCode::BAD_REQUEST.into_response(),
                        }
                    }
                },
            ),
        )
        .route(
            "/revoke",
            post(
                move |headers: HeaderMap, Form(fields): Form<BTreeMap<String, String>>| {
                    let expected = expected_basic_rev.clone();
                    let revokes = revokes_r.clone();
                    async move {
                        assert_eq!(headers[header::AUTHORIZATION], expected);
                        assert!(fields.contains_key("token"));
                        revokes.fetch_add(1, Ordering::SeqCst);
                        StatusCode::INTERNAL_SERVER_ERROR
                    }
                },
            ),
        )
        .route(
            "/api/{*path}",
            get(move |Path(path): Path<String>, headers: HeaderMap| {
                let data_calls = data_calls_r.clone();
                async move {
                    data_calls.fetch_add(1, Ordering::SeqCst);
                    if headers[header::AUTHORIZATION] == "Bearer always-401"
                        || headers[header::AUTHORIZATION] == "Bearer conf-access-2"
                            && path.contains("2026-05-02")
                    {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    if path.contains("2026-05-03") {
                        return (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(json!({"message": "Bearer conf-access-2 leaked"})),
                        )
                            .into_response();
                    }
                    Json(json!({})).into_response()
                }
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let storage = Arc::new(Credentials::default());
    let mut cfg = OAuthConfig::fitbit("fitbit-conf-id", "https://app.example.test/cb");
    cfg.client_secret = Some(Zeroizing::new("fitbit-conf-secret".into()));
    cfg.api_url = format!("{base}/api");
    cfg.authorize_url = format!("{base}/authorize");
    cfg.token_url = format!("{base}/token");
    cfg.revoke_url = format!("{base}/revoke");

    // No VerifierStore configured: connect_with_verifier works, start_authorize / connect fail cleanly.
    let provider = Fitbit::new(cfg, storage.clone(), None).unwrap();
    assert_eq!(
        provider.start_authorize().await.err(),
        Some(HttpError::InvalidConfiguration)
    );
    assert_eq!(
        provider.connect(USER, "code").await.err(),
        Some(HttpError::InvalidConfiguration)
    );
    // Rejects invalid PKCE verifiers.
    assert_eq!(
        provider
            .connect_with_verifier(USER, "code", "too-short")
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );

    let verifier = "a".repeat(43);
    // Malformed HTTP 200 token response fails cleanly without leaking error_description.
    let malformed = provider
        .connect_with_verifier(USER, "malformed-code", &verifier)
        .await
        .err()
        .unwrap();
    assert_eq!(malformed, HttpError::InvalidResponse);
    assert!(!malformed.to_string().contains("secret-leak-token"));

    // Valid confidential connect persists connection with expires_in=0 (already expired).
    let connected = provider
        .connect_with_verifier(USER, "ok-code", &verifier)
        .await
        .unwrap();
    assert_eq!(connected.provider_account_id, "conf-user");
    assert_eq!(
        connected.scopes.as_deref(),
        Some(&["activity".to_owned(), "sleep".to_owned()][..])
    );

    // Proactive refresh runs before GET; empty scope:"" preserves existing scopes; empty {} normalizes cleanly.
    let empty_activity = provider.get_daily_activity(USER, day()).await.unwrap();
    assert_eq!(empty_activity.steps, 0);
    assert_eq!(empty_activity.distance_meters, 0.0);
    assert_eq!(refreshes.load(Ordering::SeqCst), 1);
    let stored = storage.read(USER, "fitbit").await.unwrap().unwrap();
    assert_eq!(stored.access_token, "conf-access-2");
    assert_eq!(
        stored.scopes.as_deref(),
        Some(&["activity".to_owned(), "sleep".to_owned()][..])
    );

    // Empty {} sleep and heart rate normalize cleanly.
    assert!(
        provider
            .get_daily_sleep(USER, day())
            .await
            .unwrap()
            .is_empty()
    );
    let hr = provider.get_daily_heart_rate(USER, day()).await.unwrap();
    assert_eq!(hr.resting_heart_rate, None);
    assert_eq!(hr.zones, None);

    // 500 error never leaks bearer token.
    let server_err = provider
        .get_daily_activity(USER, "2026-05-03".parse().unwrap())
        .await
        .err()
        .unwrap();
    assert_eq!(server_err, HttpError::Rejected(500));
    assert!(!server_err.to_string().contains("conf-access-2"));

    // Second 401 after reactive refresh does NOT double-refresh.
    let mut bad_token = stored.clone();
    bad_token.access_token = "always-401".into();
    bad_token.expires_at = None;
    storage.write("fitbit", &bad_token).await.unwrap();
    let before_refreshes = refreshes.load(Ordering::SeqCst);
    let before_data = data_calls.load(Ordering::SeqCst);
    let unauth = provider
        .get_daily_activity(USER, "2026-05-02".parse().unwrap())
        .await
        .err()
        .unwrap();
    assert_eq!(unauth, HttpError::Rejected(401));
    assert_eq!(refreshes.load(Ordering::SeqCst) - before_refreshes, 1);
    assert_eq!(data_calls.load(Ordering::SeqCst) - before_data, 2);

    // Explicit refresh_connection rotates tokens; missing user returns 404.
    let rotated = provider.refresh_connection(USER).await.unwrap();
    assert_eq!(rotated.refresh_token, "conf-refresh-2");
    assert_eq!(
        provider.refresh_connection("ghost").await.err(),
        Some(HttpError::Rejected(404))
    );

    // Disconnect removes local record even when revoke returns 500; ghost disconnect skips revoke.
    provider.disconnect(USER).await.unwrap();
    assert!(storage.read(USER, "fitbit").await.unwrap().is_none());
    assert_eq!(revokes.load(Ordering::SeqCst), 1);
    provider.disconnect("ghost").await.unwrap();
    assert_eq!(revokes.load(Ordering::SeqCst), 1);

    server.abort();
}

#[tokio::test]
async fn oura_reactive_401_refresh_malformed_token_and_normalization_edge_cases() {
    use molecule_api::secrets::Definitions;
    use molecule_api_wearable_cloud::oura;

    let definitions = Definitions::default();
    oura::register_secrets(&definitions);
    assert!(definitions.get("OAUTH_OURA_CLIENT_ID").unwrap().required);
    assert!(
        definitions
            .get("OAUTH_OURA_CLIENT_SECRET")
            .unwrap()
            .required
    );
    assert_eq!(oura::map_sleep_phase_digit('1'), SleepStage::Deep);
    assert_eq!(oura::map_sleep_phase_digit('2'), SleepStage::Light);
    assert_eq!(oura::map_sleep_phase_digit('3'), SleepStage::Rem);
    assert_eq!(oura::map_sleep_phase_digit('4'), SleepStage::Awake);
    assert_eq!(oura::map_sleep_phase_digit('9'), SleepStage::Unknown);
    assert!(oura::decode_oura_hypnogram("", "2026-05-01T00:00:00Z").is_none());
    assert!(oura::decode_oura_hypnogram("12", "not-a-timestamp").is_none());

    // Oura rejects missing client_secret.
    let mut missing_secret = OAuthConfig::oura("id", "sec", "https://app.example.test/cb");
    missing_secret.client_secret = None;
    assert_eq!(
        Oura::new(missing_secret, Arc::new(Credentials::default())).err(),
        Some(HttpError::InvalidConfiguration)
    );

    let refreshes = Arc::new(AtomicUsize::new(0));
    let data_calls = Arc::new(AtomicUsize::new(0));
    let revokes = Arc::new(AtomicUsize::new(0));
    let refreshes_r = refreshes.clone();
    let data_calls_r = data_calls.clone();
    let revokes_r = revokes.clone();

    let app = Router::new()
        .route(
            "/token",
            post(move |Form(fields): Form<BTreeMap<String, String>>| {
                let refreshes = refreshes_r.clone();
                async move {
                    if fields.get("code").map(String::as_str) == Some("malformed") {
                        return Json(json!({
                            "error": "invalid_grant",
                            "error_description": "access_token=oura-secret-leak"
                        }))
                        .into_response();
                    }
                    if fields.get("grant_type").map(String::as_str) == Some("refresh_token") {
                        refreshes.fetch_add(1, Ordering::SeqCst);
                        return Json(json!({
                            "access_token": "oura-fresh",
                            "refresh_token": "oura-refresh-2",
                            "expires_in": 3600,
                            "scope": ""
                        }))
                        .into_response();
                    }
                    Json(json!({
                        "access_token": "oura-stale",
                        "refresh_token": "oura-refresh-1",
                        "expires_in": 3600,
                        "scope": "daily personal"
                    }))
                    .into_response()
                }
            }),
        )
        .route(
            "/revoke",
            post(move || {
                let revokes = revokes_r.clone();
                async move {
                    revokes.fetch_add(1, Ordering::SeqCst);
                    StatusCode::OK
                }
            }),
        )
        .route(
            "/api/usercollection/{resource}",
            get(
                move |Path(resource): Path<String>,
                      Query(params): Query<BTreeMap<String, String>>,
                      headers: HeaderMap| {
                    let data_calls = data_calls_r.clone();
                    async move {
                        data_calls.fetch_add(1, Ordering::SeqCst);
                        if headers[header::AUTHORIZATION] == "Bearer oura-stale"
                            || params.get("start_date").map(String::as_str) == Some("2026-05-02")
                        {
                            return StatusCode::UNAUTHORIZED.into_response();
                        }
                        let body = match resource.as_str() {
                            "daily_activity" => {
                                if params.get("start_date").map(String::as_str)
                                    == Some("2026-05-03")
                                {
                                    json!({"data": [{"day": "", "steps": 42}]})
                                } else {
                                    json!({"data": []})
                                }
                            }
                            "sleep" => json!({"data": [{
                                "id": "nap-1",
                                "day": "",
                                "bedtime_start": "2026-05-01T13:00:00+00:00",
                                "bedtime_end": "2026-05-01T13:30:00+00:00",
                                "type": "rest",
                                "total_sleep_duration": 1500,
                                "time_in_bed": 1800
                            }]}),
                            "heartrate" => json!({"data": [{"bpm": -5.0}, {"bpm": 0}]}),
                            _ => json!({"data": []}),
                        };
                        Json(body).into_response()
                    }
                },
            ),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let storage = Arc::new(Credentials::default());
    let mut cfg = OAuthConfig::oura("oura-id", "oura-secret", "https://app.example.test/cb");
    cfg.api_url = format!("{base}/api");
    cfg.authorize_url = format!("{base}/authorize");
    cfg.token_url = format!("{base}/token");
    cfg.revoke_url = format!("{base}/revoke");
    let provider = Oura::new(cfg, storage.clone()).unwrap();

    // Malformed HTTP 200 token response fails cleanly without leaking error_description.
    let malformed = provider.connect(USER, "malformed").await.err().unwrap();
    assert_eq!(malformed, HttpError::InvalidResponse);
    assert!(!malformed.to_string().contains("oura-secret-leak"));

    // Connect with non-expired token; first GET returns 401 -> reactive refresh rotates & retries once.
    provider.connect(USER, "good-code").await.unwrap();
    let empty_activity = provider.get_daily_activity(USER, day()).await.unwrap();
    assert_eq!(empty_activity.steps, 0);
    assert_eq!(empty_activity.distance_meters, 0.0);
    assert_eq!(empty_activity.active_minutes, 0.0);
    assert_eq!(refreshes.load(Ordering::SeqCst), 1);
    let stored = storage.read(USER, "oura").await.unwrap().unwrap();
    assert_eq!(stored.access_token, "oura-fresh");
    assert_eq!(
        stored.scopes.as_deref(),
        Some(&["daily".to_owned(), "personal".to_owned()][..])
    );

    // Empty `day: ""` falls back to requested date; non-long_sleep -> is_main_sleep=false; invalid/non-positive BPM -> None.
    let fallback_day = "2026-05-03".parse().unwrap();
    let act = provider
        .get_daily_activity(USER, fallback_day)
        .await
        .unwrap();
    assert_eq!(act.date, fallback_day);
    assert_eq!(act.steps, 42);

    let sleep = provider.get_daily_sleep(USER, day()).await.unwrap();
    assert_eq!(sleep.len(), 1);
    assert_eq!(sleep[0].date, day());
    assert!(!sleep[0].is_main_sleep);
    assert_eq!(sleep[0].time_asleep_minutes, 25.0);
    assert_eq!(sleep[0].time_in_bed_minutes, 30.0);

    let hr = provider.get_daily_heart_rate(USER, day()).await.unwrap();
    assert_eq!(hr.resting_heart_rate, None);

    // Persistent 401 refreshes at most once.
    let before_ref = refreshes.load(Ordering::SeqCst);
    let before_get = data_calls.load(Ordering::SeqCst);
    let err = provider
        .get_daily_activity(USER, "2026-05-02".parse().unwrap())
        .await
        .err()
        .unwrap();
    assert_eq!(err, HttpError::Rejected(401));
    assert_eq!(refreshes.load(Ordering::SeqCst) - before_ref, 1);
    assert_eq!(data_calls.load(Ordering::SeqCst) - before_get, 2);

    // Explicit refresh_connection and ghost disconnect (no revoke).
    let rotated = provider.refresh_connection(USER).await.unwrap();
    assert_eq!(rotated.refresh_token, "oura-refresh-2");
    assert_eq!(
        provider.refresh_connection("ghost").await.err(),
        Some(HttpError::Rejected(404))
    );
    provider.disconnect("ghost").await.unwrap();
    assert_eq!(revokes.load(Ordering::SeqCst), 0);

    server.abort();
}
