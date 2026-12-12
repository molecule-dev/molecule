use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::post,
};
use molecule_api::{
    bond::Registry,
    push::{
        Notification, NotificationOptions, PushClient, PushError, PushProvider, SendOptions,
        Subscription, SubscriptionKeys, Urgency,
    },
    secrets::Definitions,
};
use molecule_api_push_notifications_molecule::{
    Config, DEFAULT_SERVICES_URL, Error, HostedPush, MAX_ENDPOINT_CHARS, MAX_KEY_CHARS,
    MAX_PAYLOAD_CHARS,
};
use serde_json::{Value, json};

const FIXTURE_KEY: &str = "rust-fixture";

#[tokio::test]
async fn hosted_push_sends_public_wire_shape_and_preserves_ordered_refusals() {
    let (url, state) = gateway().await;
    let provider = make_provider(url, Some(FIXTURE_KEY));
    let payload = notification();
    let options = SendOptions {
        ttl: Some(20),
        urgency: Some(Urgency::High),
        topic: Some("rust-news".into()),
    };
    let subscriptions = [
        subscription("rust-accepted"),
        subscription("rust-dead"),
        subscription("rust-paced"),
    ];
    let batch = provider
        .send_many(&subscriptions, &payload, Some(&options))
        .await;
    assert_eq!(batch.len(), 3);
    assert_eq!(batch[0].outcome.as_ref().unwrap().status_code, 201);
    assert_eq!(batch[1].subscription.endpoint, subscriptions[1].endpoint);
    assert_eq!(
        batch[1].outcome.as_ref().err(),
        Some(&PushError::Rejected(410))
    );
    assert!(batch[1].outcome.as_ref().err().unwrap().subscription_gone());
    assert_eq!(
        batch[2].outcome.as_ref().err(),
        Some(&PushError::Rejected(429))
    );
    let error = provider
        .send_hosted(&subscriptions[1], &payload, Some(&options))
        .await
        .err()
        .unwrap();
    assert_eq!(error.status(), Some(410));
    assert!(!format!("{error:?}").contains("rust-private-reply"));
    let Error::Delivery(reply) = error else {
        panic!("expected delivery refusal")
    };
    assert_eq!(reply.headers["retry-after"], "1");
    assert_eq!(reply.body, "rust-private-reply");
    assert_eq!(state.sends.load(Ordering::SeqCst), 4);
}

#[tokio::test]
async fn hosted_push_retries_then_caches_one_public_key_and_rejects_invalid_input_locally() {
    let (url, state) = gateway().await;
    let provider = make_provider(url.clone(), Some(FIXTURE_KEY));
    assert!(provider.public_key().is_none());
    assert!(provider.configure(None).is_ok());
    assert!(matches!(
        provider.generate_vapid_keys(),
        Err(PushError::Unsupported)
    ));
    let failed = provider.fetch_hosted_key().await.unwrap_err();
    assert_eq!(failed.status(), Some(503));
    assert_eq!(failed.error_key(), Some("broker.error.paused"));
    let (one, two, three) = tokio::join!(
        provider.fetch_hosted_key(),
        provider.fetch_public_key(),
        provider.fetch_hosted_key()
    );
    assert_eq!(one.unwrap(), "rust-public-vapid-fixture");
    assert_eq!(two.unwrap().as_deref(), Some("rust-public-vapid-fixture"));
    assert_eq!(three.unwrap(), "rust-public-vapid-fixture");
    assert_eq!(
        provider.public_key().as_deref(),
        Some("rust-public-vapid-fixture")
    );
    assert_eq!(state.keys.load(Ordering::SeqCst), 2);
    let mut oversized = notification();
    oversized.title = "🌱".repeat(MAX_PAYLOAD_CHARS / 2);
    let error = provider
        .send_hosted(&subscription("rust-accepted"), &oversized, None)
        .await
        .err()
        .unwrap();
    assert_eq!(error.status(), Some(413));
    assert_eq!(
        error.error_key(),
        Some("hostedServices.error.inputTooLarge")
    );
    let mut invalid = subscription("rust-accepted");
    invalid.keys.auth.clear();
    let error = provider
        .send_hosted(&invalid, &notification(), None)
        .await
        .err()
        .unwrap();
    assert_eq!(error.status(), Some(400));
    assert_eq!(error.error_key(), Some("hostedServices.error.invalidInput"));
    let missing = make_provider(url, None)
        .fetch_hosted_key()
        .await
        .unwrap_err();
    assert_eq!(missing.status(), Some(401));
    assert_eq!(
        missing.error_key(),
        Some("hostedServices.error.tokenInvalid")
    );
    assert_eq!(state.keys.load(Ordering::SeqCst), 2);
    assert_eq!(state.sends.load(Ordering::SeqCst), 0);
    assert!(
        HostedPush::new(
            Some(FIXTURE_KEY),
            Config {
                services_url: "http://public.example.test".into(),
                ..Config::default()
            }
        )
        .is_err()
    );
}

#[derive(Default)]
struct Observed {
    sends: AtomicUsize,
    keys: AtomicUsize,
}

async fn gateway() -> (String, Arc<Observed>) {
    let state = Arc::new(Observed::default());
    let app = Router::new()
        .route("/api/v1/services/push/send", post(send))
        .route("/api/v1/services/push/vapid-key", post(key))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{address}/api/v1/services/"), state)
}

async fn send(
    State(state): State<Arc<Observed>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    assert_eq!(headers["authorization"], format!("Bearer {FIXTURE_KEY}"));
    assert_eq!(body["subscription"]["keys"]["auth"], "rust-auth-fixture");
    assert_eq!(
        body["payload"],
        json!({"title":"Rust notification", "options":{"body":"Synthetic fixture","requireInteraction":true}})
    );
    assert_eq!(
        body["options"],
        json!({"ttl":20,"urgency":"high","topic":"rust-news"})
    );
    state.sends.fetch_add(1, Ordering::SeqCst);
    let endpoint = body["subscription"]["endpoint"].as_str().unwrap();
    if endpoint.ends_with("rust-dead") {
        Json(json!({"statusCode":410,"headers":{"retry-after":"1"},"body":"rust-private-reply"}))
    } else if endpoint.ends_with("rust-paced") {
        Json(json!({"statusCode":429}))
    } else {
        Json(json!({"statusCode":201}))
    }
}

async fn key(
    State(state): State<Arc<Observed>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    assert_eq!(headers["authorization"], format!("Bearer {FIXTURE_KEY}"));
    assert_eq!(body, json!({}));
    if state.keys.fetch_add(1, Ordering::SeqCst) == 0 {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"errorKey":"broker.error.paused"})),
        );
    }
    (
        StatusCode::OK,
        Json(json!({"publicKey":"rust-public-vapid-fixture"})),
    )
}

fn make_provider(services_url: String, key: Option<&str>) -> HostedPush {
    HostedPush::new(
        key,
        Config {
            services_url,
            ..Config::default()
        },
    )
    .unwrap()
}

fn subscription(id: &str) -> Subscription {
    Subscription {
        endpoint: format!("https://fcm.googleapis.com/fcm/send/{id}"),
        keys: SubscriptionKeys {
            p256dh: "rust-public-fixture".into(),
            auth: "rust-auth-fixture".into(),
        },
    }
}

fn notification() -> Notification {
    Notification {
        title: "Rust notification".into(),
        options: Some(NotificationOptions {
            body: Some("Synthetic fixture".into()),
            require_interaction: Some(true),
            ..NotificationOptions::default()
        }),
    }
}

#[tokio::test]
async fn hosted_push_omits_absent_options_validates_limits_and_handles_gateway_errors() {
    assert_eq!(
        DEFAULT_SERVICES_URL,
        "https://api.molecule.dev/api/v1/services"
    );

    // Private network HTTP URLs allowed; public cleartext HTTP and invalid URLs refused.
    for ok_url in [
        "http://host.docker.internal:4000/api/v1/services",
        "http://gateway.docker.internal/api/v1/services",
        "http://10.0.0.5:8080/api/v1/services",
        "http://172.16.0.5:8080/api/v1/services",
        "http://192.168.1.5:8080/api/v1/services",
        "https://api.molecule.dev/api/v1/services",
    ] {
        assert!(
            HostedPush::new(
                Some(FIXTURE_KEY),
                Config {
                    services_url: ok_url.into(),
                    ..Config::default()
                }
            )
            .is_ok(),
            "expected {ok_url} to be accepted"
        );
    }
    for bad_url in [
        "http://example.com/api/v1/services",
        "not-a-url",
        "ftp://localhost/api/v1/services",
    ] {
        assert!(
            HostedPush::new(
                Some(FIXTURE_KEY),
                Config {
                    services_url: bad_url.into(),
                    ..Config::default()
                }
            )
            .is_err(),
            "expected {bad_url} to be rejected"
        );
    }

    let definitions = Definitions::default();
    HostedPush::register_secrets(&definitions);
    assert!(definitions.get("MOLECULE_API_KEY").is_some());
    assert!(definitions.get("MOLECULE_API_KEY").unwrap().required);

    let calls = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route("/api/v1/services/push/send", post(edge_send))
        .route("/api/v1/services/push/vapid-key", post(edge_key))
        .with_state(calls.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let base_url = format!("http://{address}/api/v1/services");

    let provider = Arc::new(make_provider(base_url, Some(FIXTURE_KEY)));
    assert_eq!(provider.name(), "molecule");

    // Bond via PushClient and verify core fetch_public_key + public_key + send without options.
    let registry = Registry::default();
    let client = PushClient::new(&registry);
    client.set_provider(provider.clone()).unwrap();
    assert_eq!(client.public_key().unwrap(), None);
    assert_eq!(
        client.fetch_public_key().await.unwrap().as_deref(),
        Some("BPk1-edge")
    );
    assert_eq!(client.public_key().unwrap().as_deref(), Some("BPk1-edge"));
    let sent = client
        .send(&subscription("no-options"), &notification(), None)
        .await
        .unwrap();
    assert_eq!(sent.status_code, 201);

    // send_many with empty slice makes zero calls.
    let before = calls.load(Ordering::SeqCst);
    let empty_batch = provider.send_many(&[], &notification(), None).await;
    assert!(empty_batch.is_empty());
    assert_eq!(calls.load(Ordering::SeqCst), before);

    // send_many handles 201, 404 (gone), and 502 non-JSON HTML error page without aborting.
    let subs = [
        subscription("no-options"),
        subscription("gone-404"),
        subscription("bad-gateway-html"),
    ];
    let batch = provider.send_many(&subs, &notification(), None).await;
    assert_eq!(batch.len(), 3);
    assert_eq!(batch[0].outcome.as_ref().unwrap().status_code, 201);
    assert_eq!(
        batch[1].outcome.as_ref().err(),
        Some(&PushError::Rejected(404))
    );
    assert!(batch[1].outcome.as_ref().err().unwrap().subscription_gone());
    assert_eq!(
        batch[2].outcome.as_ref().err(),
        Some(&PushError::Rejected(502))
    );

    // Retry-After and non-JSON gateway refusal preserved cleanly on Error.
    let err = provider
        .send_hosted(&subscription("rate-limited"), &notification(), None)
        .await
        .err()
        .unwrap();
    assert_eq!(err.status(), Some(429));
    assert_eq!(err.retry_after_seconds(), Some(12));
    assert_eq!(err.error_key(), Some("broker.error.rateLimited"));

    let html_err = provider
        .send_hosted(&subscription("bad-gateway-html"), &notification(), None)
        .await
        .err()
        .unwrap();
    assert_eq!(html_err.status(), Some(502));
    assert_eq!(html_err.error_key(), None);

    // Local validation covers empty endpoint/p256dh/title, non-https endpoint, and key/endpoint length limits.
    let calls_before_invalid = calls.load(Ordering::SeqCst);
    let mut empty_endpoint = subscription("ok");
    empty_endpoint.endpoint.clear();
    assert_eq!(
        provider
            .send_hosted(&empty_endpoint, &notification(), None)
            .await
            .err()
            .unwrap()
            .status(),
        Some(400)
    );
    let mut empty_p256dh = subscription("ok");
    empty_p256dh.keys.p256dh.clear();
    assert_eq!(
        provider
            .send_hosted(&empty_p256dh, &notification(), None)
            .await
            .err()
            .unwrap()
            .status(),
        Some(400)
    );
    let mut empty_title = notification();
    empty_title.title.clear();
    assert_eq!(
        provider
            .send_hosted(&subscription("ok"), &empty_title, None)
            .await
            .err()
            .unwrap()
            .status(),
        Some(400)
    );
    let mut long_endpoint = subscription("ok");
    long_endpoint.endpoint = format!(
        "https://fcm.googleapis.com/{}",
        "a".repeat(MAX_ENDPOINT_CHARS)
    );
    assert_eq!(
        provider
            .send_hosted(&long_endpoint, &notification(), None)
            .await
            .err()
            .unwrap()
            .status(),
        Some(413)
    );
    let mut long_key = subscription("ok");
    long_key.keys.p256dh = "k".repeat(MAX_KEY_CHARS + 1);
    assert_eq!(
        provider
            .send_hosted(&long_key, &notification(), None)
            .await
            .err()
            .unwrap()
            .status(),
        Some(413)
    );
    assert_eq!(calls.load(Ordering::SeqCst), calls_before_invalid);
}

async fn edge_send(
    State(calls): State<Arc<AtomicUsize>>,
    Json(body): Json<Value>,
) -> (StatusCode, HeaderMap, String) {
    calls.fetch_add(1, Ordering::SeqCst);
    let endpoint = body["subscription"]["endpoint"].as_str().unwrap();
    if endpoint.ends_with("no-options") {
        assert!(
            body.get("options").is_none(),
            "options must be omitted when None"
        );
        return (
            StatusCode::OK,
            HeaderMap::new(),
            json!({"statusCode": 201, "headers": {}, "body": ""}).to_string(),
        );
    }
    if endpoint.ends_with("gone-404") {
        return (
            StatusCode::OK,
            HeaderMap::new(),
            json!({"statusCode": 404, "headers": {}, "body": "not found"}).to_string(),
        );
    }
    if endpoint.ends_with("rate-limited") {
        let mut headers = HeaderMap::new();
        headers.insert("retry-after", "12".parse().unwrap());
        return (
            StatusCode::TOO_MANY_REQUESTS,
            headers,
            json!({"error": "slow down", "errorKey": "broker.error.rateLimited"}).to_string(),
        );
    }
    (
        StatusCode::BAD_GATEWAY,
        HeaderMap::new(),
        "<html>502 Bad Gateway</html>".to_owned(),
    )
}

async fn edge_key() -> Json<Value> {
    Json(json!({"publicKey": "BPk1-edge"}))
}
