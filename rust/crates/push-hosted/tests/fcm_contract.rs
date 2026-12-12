use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Form, Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header};
use molecule_api::{
    analytics::{ANALYTICS, Analytics, AnalyticsError, BondFailures, Event, PageView, User},
    bond::Registry,
    push::{
        DevicePushPlatform, DevicePushTarget, NativePushPlatform, NativePushProvider, Notification,
        NotificationOptions, PushClient, PushError, PushProvider, SendOptions, SendResult,
        Subscription, Urgency, VapidConfig, VapidKeys, send_to_devices, set_native_provider,
    },
    secrets::Definitions,
};
use molecule_api_push_notifications_molecule::{
    DEFAULT_FCM_BASE_URL, DEFAULT_TOKEN_URI, FCM_SCOPE, FcmConfig, FcmProvider, FcmPushError,
    FcmServiceAccount, build_fcm_message, build_service_account_jwt, fcm_secret_definitions,
    register_fcm_secrets,
};
use rand::rngs::OsRng;
use rsa::{
    RsaPrivateKey,
    pkcs8::{EncodePrivateKey, EncodePublicKey, LineEnding},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tokio::{net::TcpListener, task::JoinHandle};

struct EphemeralKeypair {
    private_pem: String,
    public_pem: String,
}

fn fixture_keypair() -> &'static EphemeralKeypair {
    static PAIR: OnceLock<EphemeralKeypair> = OnceLock::new();
    PAIR.get_or_init(|| {
        let key = RsaPrivateKey::new(&mut OsRng, 2048).expect("generate ephemeral RSA keypair");
        let private_pem = key
            .to_pkcs8_pem(LineEnding::LF)
            .expect("encode PKCS8 private key")
            .to_string();
        let public_pem = key
            .to_public_key()
            .to_public_key_pem(LineEnding::LF)
            .expect("encode SPKI public key");
        EphemeralKeypair {
            private_pem,
            public_pem,
        }
    })
}

#[derive(Debug, Deserialize)]
struct DecodedServiceAccountClaims {
    iss: String,
    sub: String,
    scope: String,
    aud: String,
    iat: i64,
    exp: i64,
}

#[test]
fn fcm_service_account_jwt_signs_and_verifies_rs256_claims_and_unescapes_pem() {
    let keys = fixture_keypair();
    let escaped_pem = keys.private_pem.replace('\n', "\\n");
    let now_sec = 1_800_000_000_i64;
    let client_email = "firebase-adminsdk@demo-proj.iam.gserviceaccount.com";

    let jwt = build_service_account_jwt(client_email, &escaped_pem, DEFAULT_TOKEN_URI, now_sec)
        .expect("RS256 assertion should sign cleanly");

    let parts: Vec<&str> = jwt.split('.').collect();
    assert_eq!(parts.len(), 3);

    let header = decode_header(&jwt).expect("JWT header should decode");
    assert_eq!(header.alg, Algorithm::RS256);
    assert_eq!(header.typ.as_deref(), Some("JWT"));

    let raw_payload = URL_SAFE_NO_PAD
        .decode(parts[1])
        .expect("base64url payload segment");
    let payload_json: Value = serde_json::from_slice(&raw_payload).expect("JSON claims");
    assert_eq!(payload_json["iss"], client_email);
    assert_eq!(payload_json["sub"], client_email);
    assert_eq!(payload_json["scope"], FCM_SCOPE);
    assert_eq!(payload_json["aud"], DEFAULT_TOKEN_URI);
    assert_eq!(payload_json["iat"], now_sec);
    assert_eq!(payload_json["exp"], now_sec + 3600);

    let mut validation = Validation::new(Algorithm::RS256);
    validation.validate_exp = false;
    validation.set_audience(&[DEFAULT_TOKEN_URI]);
    let verified = decode::<DecodedServiceAccountClaims>(
        &jwt,
        &DecodingKey::from_rsa_pem(keys.public_pem.as_bytes()).expect("RSA public key"),
        &validation,
    )
    .expect("RS256 signature must verify with corresponding public key");
    assert_eq!(verified.claims.iss, client_email);
    assert_eq!(verified.claims.sub, client_email);
    assert_eq!(verified.claims.scope, FCM_SCOPE);
    assert_eq!(verified.claims.aud, DEFAULT_TOKEN_URI);
    assert_eq!(verified.claims.iat, now_sec);
    assert_eq!(verified.claims.exp, now_sec + 3600);

    // Invalid inputs are rejected cleanly
    assert!(build_service_account_jwt("", &keys.private_pem, DEFAULT_TOKEN_URI, now_sec).is_err());
    assert!(
        build_service_account_jwt(client_email, "not-a-pem", DEFAULT_TOKEN_URI, now_sec).is_err()
    );

    // Debug formatting redacts private key
    let sa = FcmServiceAccount {
        project_id: "demo-proj".to_owned(),
        client_email: client_email.to_owned(),
        private_key: keys.private_pem.clone(),
        token_uri: Some(DEFAULT_TOKEN_URI.to_owned()),
    };
    let debug = format!("{sa:?}");
    assert!(!debug.contains("BEGIN PRIVATE KEY"));
    assert!(debug.contains("[REDACTED]"));
}

#[test]
fn fcm_build_message_covers_normal_silent_badge_android_apns_and_data_stringification() {
    let now_sec = 1_750_000_000_i64;

    // 1) Normal notification with data stringification, numeric badge, high urgency, TTL, topic
    let mut data = Map::new();
    data.insert("route".to_owned(), json!("/orders/42"));
    data.insert("count".to_owned(), json!(7));
    data.insert("urgent".to_owned(), json!(true));
    data.insert("nested".to_owned(), json!({"a": 1}));
    let payload = Notification {
        title: "Order shipped".to_owned(),
        options: Some(NotificationOptions {
            body: Some("Package arrives tomorrow".to_owned()),
            image: Some("https://cdn.example.test/box.png".to_owned()),
            icon: Some("ic_box".to_owned()),
            tag: Some("order-42".to_owned()),
            badge: Some("12".to_owned()),
            data: Some(data),
            silent: Some(false),
            ..NotificationOptions::default()
        }),
    };
    let options = SendOptions {
        ttl: Some(600),
        urgency: Some(Urgency::High),
        topic: Some("orders".to_owned()),
    };
    let wire = build_fcm_message("fcm-device-tok-1", &payload, Some(&options), now_sec);
    assert_eq!(
        wire,
        json!({
            "message": {
                "token": "fcm-device-tok-1",
                "notification": {
                    "title": "Order shipped",
                    "body": "Package arrives tomorrow",
                    "image": "https://cdn.example.test/box.png"
                },
                "data": {
                    "route": "/orders/42",
                    "count": "7",
                    "urgent": "true",
                    "nested": "{\"a\":1}"
                },
                "android": {
                    "priority": "high",
                    "ttl": "600s",
                    "collapse_key": "orders",
                    "notification": {
                        "tag": "order-42",
                        "icon": "ic_box"
                    }
                },
                "apns": {
                    "headers": {
                        "apns-priority": "10",
                        "apns-expiration": "1750000600",
                        "apns-collapse-id": "orders"
                    },
                    "payload": {
                        "aps": {
                            "badge": 12
                        }
                    }
                }
            }
        })
    );

    // 2) Silent notification omits `notification`, sets `apns.payload.aps.content-available = 1`,
    // ignores non-numeric badge URLs, and maps Normal/Low/VeryLow urgency to normal / apns-priority 5
    let silent_payload = Notification {
        title: "Background sync".to_owned(),
        options: Some(NotificationOptions {
            silent: Some(true),
            badge: Some("https://cdn.example.test/badge.png".to_owned()),
            ..NotificationOptions::default()
        }),
    };
    let silent_opts = SendOptions {
        ttl: Some(0),
        urgency: Some(Urgency::Low),
        topic: None,
    };
    let silent_wire = build_fcm_message(
        "fcm-silent-tok",
        &silent_payload,
        Some(&silent_opts),
        now_sec,
    );
    assert!(silent_wire["message"].get("notification").is_none());
    assert_eq!(silent_wire["message"]["android"]["priority"], "normal");
    assert_eq!(silent_wire["message"]["android"]["ttl"], "0s");
    assert_eq!(
        silent_wire["message"]["apns"]["headers"]["apns-priority"],
        "5"
    );
    assert_eq!(
        silent_wire["message"]["apns"]["headers"]["apns-expiration"],
        now_sec.to_string()
    );
    assert_eq!(
        silent_wire["message"]["apns"]["payload"]["aps"],
        json!({"content-available": 1})
    );
}

#[test]
fn fcm_secret_definitions_registers_all_four_optional_keys() {
    assert_eq!(DEFAULT_FCM_BASE_URL, "https://fcm.googleapis.com");
    let defs = fcm_secret_definitions();
    let keys: Vec<&str> = defs.iter().map(|d| d.key.as_str()).collect();
    assert_eq!(
        keys,
        [
            "FCM_SERVICE_ACCOUNT_JSON",
            "FCM_PROJECT_ID",
            "FCM_CLIENT_EMAIL",
            "FCM_PRIVATE_KEY"
        ]
    );
    assert!(defs.iter().all(|d| !d.required));

    let registry = Definitions::default();
    register_fcm_secrets(&registry);
    for key in keys {
        assert!(
            registry.get(key).is_some(),
            "missing secret definition {key}"
        );
    }
}

struct StubState {
    public_pem: String,
    token_uri: String,
    token_requests: AtomicUsize,
    token_delay_ms: AtomicU64,
    token_expires_in: AtomicU64,
    send_requests: Mutex<Vec<RecordedSend>>,
}

struct RecordedSend {
    project: String,
    authorization: Option<String>,
    body: Value,
}

struct StubFcmServer {
    origin: String,
    state: Arc<StubState>,
    task: JoinHandle<()>,
}

impl Drop for StubFcmServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Deserialize)]
struct TokenForm {
    grant_type: String,
    assertion: String,
}

async fn handle_token(
    State(state): State<Arc<StubState>>,
    Form(form): Form<TokenForm>,
) -> impl IntoResponse {
    assert_eq!(
        form.grant_type,
        "urn:ietf:params:oauth:grant-type:jwt-bearer"
    );
    let mut validation = Validation::new(Algorithm::RS256);
    validation.set_audience(&[&state.token_uri]);
    let verified = decode::<DecodedServiceAccountClaims>(
        &form.assertion,
        &DecodingKey::from_rsa_pem(state.public_pem.as_bytes()).expect("public key"),
        &validation,
    )
    .expect("OAuth assertion JWT must be valid RS256");
    assert_eq!(verified.claims.scope, FCM_SCOPE);

    let delay = state.token_delay_ms.load(Ordering::SeqCst);
    if delay > 0 {
        tokio::time::sleep(Duration::from_millis(delay)).await;
    }

    let n = state.token_requests.fetch_add(1, Ordering::SeqCst) + 1;
    let expires_in = state.token_expires_in.load(Ordering::SeqCst);
    (
        StatusCode::OK,
        Json(json!({
            "access_token": format!("ya29.stub-token-{n}"),
            "token_type": "Bearer",
            "expires_in": expires_in
        })),
    )
}

async fn handle_send(
    State(state): State<Arc<StubState>>,
    Path(project): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let authorization = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let token = body["message"]["token"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    state.send_requests.lock().unwrap().push(RecordedSend {
        project,
        authorization,
        body,
    });

    match token.as_str() {
        "tok-unregistered" => (
            StatusCode::NOT_FOUND,
            Json(json!({
                "error": {
                    "code": 404,
                    "message": "Requested entity was not found.",
                    "status": "NOT_FOUND",
                    "details": [{
                        "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                        "errorCode": "UNREGISTERED"
                    }]
                }
            })),
        ),
        "tok-not-found-status" => (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": {
                    "code": 400,
                    "message": "Entity missing",
                    "status": "NOT_FOUND"
                }
            })),
        ),
        "tok-http-404" => (
            StatusCode::NOT_FOUND,
            Json(json!({"error": {"message": "raw 404"}})),
        ),
        "tok-http-410" => (
            StatusCode::GONE,
            Json(json!({"error": {"message": "raw 410"}})),
        ),
        "tok-rate-limited" => (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({
                "error": {
                    "code": 429,
                    "message": "Quota exceeded",
                    "status": "RESOURCE_EXHAUSTED",
                    "details": [{"errorCode": "QUOTA_EXCEEDED"}]
                }
            })),
        ),
        _ => (
            StatusCode::OK,
            Json(json!({"name": format!("projects/demo-proj/messages/msg-{token}")})),
        ),
    }
}

impl StubFcmServer {
    async fn start(delay_ms: u64, expires_in: u64) -> Self {
        let keys = fixture_keypair();
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback listener");
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(StubState {
            public_pem: keys.public_pem.clone(),
            token_uri: format!("{origin}/token"),
            token_requests: AtomicUsize::new(0),
            token_delay_ms: AtomicU64::new(delay_ms),
            token_expires_in: AtomicU64::new(expires_in),
            send_requests: Mutex::new(Vec::new()),
        });
        let router = Router::new()
            .route("/token", post(handle_token))
            .route("/v1/projects/{project}/messages:send", post(handle_send))
            .with_state(Arc::clone(&state));
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        Self {
            origin,
            state,
            task,
        }
    }

    fn provider(&self) -> FcmProvider {
        let keys = fixture_keypair();
        let service_account = json!({
            "project_id": "demo-proj",
            "client_email": "firebase-adminsdk@demo-proj.iam.gserviceaccount.com",
            "private_key": keys.private_pem,
            "token_uri": format!("{}/token", self.origin)
        });
        FcmProvider::new(FcmConfig {
            service_account_json: Some(service_account.to_string()),
            endpoint_base_url: Some(self.origin.clone()),
            ..FcmConfig::default()
        })
        .expect("configure FcmProvider")
    }
}

#[tokio::test]
async fn fcm_stub_server_coalesces_concurrent_oauth_exchanges_caches_respects_skew_and_clears_cache()
 {
    // 1) Concurrent send_many across 5 tokens with a delayed /token endpoint exchanges ONCE
    let server = StubFcmServer::start(80, 3600).await;
    let provider = server.provider();
    let payload = Notification {
        title: "Ping".to_owned(),
        options: Some(NotificationOptions {
            body: Some("Coalesced".to_owned()),
            ..NotificationOptions::default()
        }),
    };
    let tokens: Vec<String> = (1..=5).map(|i| format!("tok-{i}")).collect();
    let results = provider.send_many(&tokens, &payload, None).await;
    assert_eq!(results.len(), 5);
    assert!(results.iter().all(|entry| entry.outcome.is_ok()));
    assert_eq!(
        server.state.token_requests.load(Ordering::SeqCst),
        1,
        "concurrent callers must share one OAuth2 token exchange"
    );

    // 2) Sequential send reuses the cached token (still 1 token exchange total)
    let _ = provider.send_fcm("tok-6", &payload, None).await.unwrap();
    assert_eq!(server.state.token_requests.load(Ordering::SeqCst), 1);
    {
        let sends = server.state.send_requests.lock().unwrap();
        assert_eq!(sends.len(), 6);
        assert!(
            sends
                .iter()
                .all(|s| s.authorization.as_deref() == Some("Bearer ya29.stub-token-1"))
        );
        assert!(sends.iter().all(|s| s.project == "demo-proj"));
        assert!(
            sends
                .iter()
                .all(|s| s.body["message"]["notification"]["title"] == "Ping")
        );
    }

    // 3) clear_token_cache forces a fresh token exchange on the next send
    provider.clear_token_cache();
    let _ = provider.send_fcm("tok-7", &payload, None).await.unwrap();
    assert_eq!(server.state.token_requests.load(Ordering::SeqCst), 2);
    assert_eq!(
        server
            .state
            .send_requests
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .authorization
            .as_deref(),
        Some("Bearer ya29.stub-token-2")
    );

    // 4) 60s refresh skew: a token with expires_in = 50s (< 60s skew) is NOT reused on next send
    server.state.token_delay_ms.store(0, Ordering::SeqCst);
    server.state.token_expires_in.store(50, Ordering::SeqCst);
    provider.clear_token_cache();
    let _ = provider
        .send_fcm("tok-skew-1", &payload, None)
        .await
        .unwrap();
    let _ = provider
        .send_fcm("tok-skew-2", &payload, None)
        .await
        .unwrap();
    assert_eq!(
        server.state.token_requests.load(Ordering::SeqCst),
        4,
        "token within 60s refresh skew must trigger a fresh exchange"
    );
}

#[derive(Default)]
struct RecordingAnalytics {
    events: Mutex<Vec<Event>>,
}

#[async_trait]
impl Analytics for RecordingAnalytics {
    async fn identify(&self, _user: User) -> Result<(), AnalyticsError> {
        Ok(())
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.events.lock().unwrap().push(event);
        Ok(())
    }

    async fn page(&self, _page: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }
}

#[tokio::test]
async fn fcm_stub_server_normalizes_unregistered_errors_to_410_and_emits_bond_failure_telemetry() {
    let server = StubFcmServer::start(0, 3600).await;
    let registry = Arc::new(Registry::default());
    let analytics = Arc::new(RecordingAnalytics::default());
    registry.bond(ANALYTICS, analytics.clone());
    let failures = Arc::new(BondFailures::attached(&registry));
    let provider = server.provider().with_failure_tracking(failures);

    let payload = Notification {
        title: "Alert".to_owned(),
        options: None,
    };

    // UNREGISTERED errorCode -> normalized status_code 410 + fcm_error_code = UNREGISTERED
    let err: FcmPushError = provider
        .send_fcm("tok-unregistered", &payload, None)
        .await
        .unwrap_err();
    assert_eq!(err.status_code, 410);
    assert!(err.is_unregistered());
    assert_eq!(err.fcm_error_code.as_deref(), Some("UNREGISTERED"));
    assert!(err.message.contains("UNREGISTERED"));
    assert_eq!(PushError::from(err), PushError::Rejected(410));

    // NOT_FOUND status, raw HTTP 404, and raw HTTP 410 all normalize to 410
    for token in ["tok-not-found-status", "tok-http-404", "tok-http-410"] {
        let gone_err = provider.send_fcm(token, &payload, None).await.unwrap_err();
        assert_eq!(gone_err.status_code, 410, "expected 410 for {token}");
        assert!(gone_err.is_unregistered());
        assert!(PushError::from(gone_err).subscription_gone());
    }

    // Non-gone 429 preserves status 429 and error code QUOTA_EXCEEDED
    let rate_err = provider
        .send_fcm("tok-rate-limited", &payload, None)
        .await
        .unwrap_err();
    assert_eq!(rate_err.status_code, 429);
    assert!(!rate_err.is_unregistered());
    assert_eq!(rate_err.fcm_error_code.as_deref(), Some("QUOTA_EXCEEDED"));

    // Wait briefly for BondFailures spawned analytics tasks to record events
    for _ in 0..30 {
        if analytics.events.lock().unwrap().len() >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let events = analytics.events.lock().unwrap();
    assert!(
        events.iter().any(|ev| {
            ev.name == "bond.failure"
                && ev.properties.as_ref().is_some_and(|props| {
                    props.get("bond") == Some(&json!("push-notifications-fcm"))
                        && props.get("operation") == Some(&json!("send"))
                        && props.get("errorName") == Some(&json!("FcmPushError:410"))
                })
        }),
        "expected bond.failure telemetry for 410 failure, saw: {events:?}"
    );
    assert!(
        events.iter().any(|ev| {
            ev.name == "bond.failure"
                && ev.properties.as_ref().is_some_and(|props| {
                    props.get("bond") == Some(&json!("push-notifications-fcm"))
                        && props.get("operation") == Some(&json!("send"))
                        && props.get("errorName") == Some(&json!("FcmPushError:429"))
                })
        }),
        "expected bond.failure telemetry for 429 failure, saw: {events:?}"
    );
}

#[derive(Default)]
struct StubWebPush {
    endpoints: Mutex<Vec<String>>,
}

#[async_trait]
impl PushProvider for StubWebPush {
    fn configure(&self, _config: Option<VapidConfig>) -> Result<(), PushError> {
        Ok(())
    }

    fn generate_vapid_keys(&self) -> Result<VapidKeys, PushError> {
        Err(PushError::Unsupported)
    }

    fn public_key(&self) -> Option<String> {
        Some("stub-vapid-pub".to_owned())
    }

    async fn send(
        &self,
        subscription: &Subscription,
        _notification: &Notification,
        _options: Option<&SendOptions>,
    ) -> Result<SendResult, PushError> {
        self.endpoints
            .lock()
            .unwrap()
            .push(subscription.endpoint.clone());
        Ok(SendResult {
            status_code: 201,
            headers: BTreeMap::new(),
            body: String::new(),
        })
    }
}

#[tokio::test]
async fn fcm_stub_server_integrates_with_mixed_web_and_fcm_send_to_devices_routing() {
    let server = StubFcmServer::start(0, 3600).await;
    let registry = Registry::default();
    let web = Arc::new(StubWebPush::default());
    let fcm = Arc::new(server.provider());

    PushClient::new(&registry)
        .set_provider(web.clone())
        .unwrap();
    set_native_provider(&registry, NativePushPlatform::Fcm, fcm).unwrap();

    let targets = vec![
        DevicePushTarget {
            id: Some("dev-web-1".to_owned()),
            push_platform: None,
            push_subscription: json!({
                "endpoint": "https://webpush.example.test/sub/1",
                "keys": {"p256dh": "pub", "auth": "auth"}
            }),
        },
        DevicePushTarget {
            id: Some("dev-android-1".to_owned()),
            push_platform: None,
            push_subscription: json!({
                "registrationId": "tok-live-android",
                "registrationType": "FCM"
            }),
        },
        DevicePushTarget {
            id: Some("dev-android-stale".to_owned()),
            push_platform: Some("fcm".to_owned()),
            push_subscription: json!({"token": "tok-unregistered"}),
        },
    ];
    let payload = Notification {
        title: "Mixed Fanout".to_owned(),
        options: Some(NotificationOptions {
            body: Some("Delivered across Web and FCM".to_owned()),
            ..NotificationOptions::default()
        }),
    };

    let results = send_to_devices(&registry, &targets, &payload, None).await;
    assert_eq!(results.len(), 3);

    assert_eq!(results[0].platform, DevicePushPlatform::Web);
    assert_eq!(results[0].result().unwrap().status_code, 201);
    assert_eq!(
        *web.endpoints.lock().unwrap(),
        vec!["https://webpush.example.test/sub/1"]
    );

    assert_eq!(results[1].platform, DevicePushPlatform::Fcm);
    assert_eq!(results[1].result().unwrap().status_code, 200);
    assert!(
        results[1]
            .result()
            .unwrap()
            .body
            .contains("msg-tok-live-android")
    );

    assert_eq!(results[2].platform, DevicePushPlatform::Fcm);
    assert!(results[2].subscription_gone());
    assert_eq!(results[2].error().unwrap().status_code(), Some(410));

    // Only 1 OAuth2 token exchange for both FCM deliveries in the mixed fan-out
    assert_eq!(server.state.token_requests.load(Ordering::SeqCst), 1);
    assert_eq!(server.state.send_requests.lock().unwrap().len(), 2);
}
