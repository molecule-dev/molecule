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
use molecule_api::push::{
    Notification, NotificationOptions, PushError, PushProvider, SendOptions, Subscription,
    SubscriptionKeys, Urgency,
};
use molecule_api_push_notifications_molecule::{Config, Error, HostedPush, MAX_PAYLOAD_CHARS};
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
