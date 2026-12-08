use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Router,
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, header},
    routing::get,
};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use molecule_api::payments::{PaymentError, PaymentProvider, SubscriptionStatus, VerificationFlow};
use molecule_api_payments_revenuecat::{Config, RevenueCat, Subscription, WebhookAuthentication};
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::net::TcpListener;
use uuid::Uuid;

#[derive(Clone)]
struct Fixture {
    calls: Arc<AtomicUsize>,
    user: Uuid,
}

#[tokio::test]
async fn revenuecat_binds_app_user_ids_and_validates_store_entitlements() {
    let user = Uuid::new_v4();
    let fixture = Fixture {
        calls: Arc::new(AtomicUsize::new(0)),
        user,
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1/", listener.local_addr().unwrap());
    let app = Router::new()
        .route("/v1/subscribers/{account}", get(subscriber))
        .with_state(fixture.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let config = |allow_sandbox| Config {
        base_url: base_url.clone(),
        allow_sandbox,
        ..Config::default()
    };
    let keyless = RevenueCat::new(None, config(false)).unwrap();
    assert_eq!(
        keyless
            .verify_receipt("rust-test-subscriber", "rust-pro")
            .await
            .unwrap_err(),
        PaymentError::Unsupported
    );
    let provider = RevenueCat::new(Some("rust-revenuecat-test"), config(false)).unwrap();
    assert_eq!(provider.verification_flow(), VerificationFlow::Receipt);
    assert_eq!(
        provider
            .verify_receipt_for(user, "rust-other-profile", "rust-pro")
            .await
            .unwrap_err(),
        PaymentError::OwnershipMismatch
    );
    assert_eq!(fixture.calls.load(Ordering::Relaxed), 0);

    let receipt = user.to_string();
    let verified = provider
        .verify_receipt_for(user, &receipt, "rust-pro")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(verified.product_id, "rust-app-monthly");
    assert_eq!(verified.price_id.as_deref(), Some("rust-pro"));
    assert_eq!(verified.transaction_id.as_deref(), Some("128001001"));
    assert_eq!(
        verified.expires_at.as_deref(),
        Some("2099-03-15T00:00:00.000Z")
    );
    assert_eq!(verified.auto_renews, Some(false));
    assert_eq!(verified.data["customerId"], "rust-original-alias");
    assert_eq!(verified.data["appUserId"], receipt);

    let by_product = provider
        .verify_receipt_for(user, &receipt, "rust-app-monthly")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(by_product.price_id.as_deref(), Some("rust-pro"));
    for rejected in [
        "rust-one-time",
        "rust-refunded",
        "rust-expired",
        "rust-sandbox",
        "rust-unknown",
    ] {
        assert!(
            provider
                .verify_receipt_for(user, &receipt, rejected)
                .await
                .unwrap()
                .is_none()
        );
    }
    let enabled = RevenueCat::new(Some("rust-revenuecat-test"), config(true)).unwrap();
    assert!(
        enabled
            .verify_receipt_for(user, &receipt, "rust-sandbox")
            .await
            .unwrap()
            .is_some()
    );
    let entry = provider.subscriber("rust-name/space").await.unwrap();
    let latest = entry.latest_subscription().unwrap();
    assert_eq!(latest.product_id, "rust-app-monthly");
    let normalized = latest.subscription.normalize(latest.product_id, Utc::now());
    assert_eq!(normalized.status, SubscriptionStatus::Trialing);
    assert!(!normalized.will_renew.unwrap());
    let past_due: Subscription = serde_json::from_value(json!({"expires_date":"2099-03-15T00:00:00Z","billing_issues_detected_at":"2099-03-14T00:00:00Z"})).unwrap();
    assert_eq!(past_due.status(Utc::now()), SubscriptionStatus::PastDue);
    assert!(!past_due.normalize("rust-app-monthly", Utc::now()).is_active);
    server.abort();
}

async fn subscriber(
    State(fixture): State<Fixture>,
    Path(account): Path<String>,
    headers: HeaderMap,
) -> axum::Json<Value> {
    assert!(account == fixture.user.to_string() || account == "rust-name/space");
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-revenuecat-test"
    );
    fixture.calls.fetch_add(1, Ordering::Relaxed);
    axum::Json(json!({"subscriber":{
        "original_app_user_id":"rust-original-alias",
        "entitlements": {
            "rust-pro":{"product_identifier":"rust-app-monthly"},
            "rust-one-time":{"product_identifier":"rust-lifetime"},
        },
        "subscriptions":{
            "rust-app-monthly":{"expires_date":"2099-03-01T00:00:00Z","grace_period_expires_date":"2099-03-15T00:00:00Z","store_transaction_id":128001001,"period_type":"trial","unsubscribe_detected_at":"2098-01-01T00:00:00Z"},
            "rust-refunded":{"expires_date":"2099-03-01T00:00:00Z","refunded_at":"2098-01-01T00:00:00Z"},
            "rust-expired":{"expires_date":"2001-01-01T00:00:00Z"},
            "rust-sandbox":{"expires_date":"2099-03-01T00:00:00Z","is_sandbox":true},
        },
    }}))
}

#[test]
fn revenuecat_webhooks_require_every_configured_credential_and_preserve_paid_access() {
    let duration = Duration::from_secs(300);
    let authentication = WebhookAuthentication::new(
        Some("Bearer rust-fixture"),
        Some(b"rust-fixture-hmac"),
        duration,
        false,
    );
    let now = DateTime::from_timestamp(1_800_000_000, 500_000_000).unwrap();
    let event = br#"{ "event": { "type": "CANCELLATION", "environment": "PRODUCTION", "original_app_user_id": "rust-canonical", "app_user_id": "rust-latest", "entitlement_ids": ["rust-pro"], "product_id": "rust-product", "expiration_at_ms": 1800000001000 } }"#;
    let headers = sign(event, now.timestamp());
    let parsed = authentication
        .verify(&headers, event, now)
        .unwrap()
        .unwrap();
    assert_eq!(parsed.kind, "unsubscribed");
    let subscription = parsed.subscription.unwrap();
    assert!(subscription.is_active);
    assert!(!subscription.auto_renews);
    assert_eq!(subscription.customer_id.as_deref(), Some("rust-canonical"));
    assert_eq!(subscription.price_id.as_deref(), Some("rust-pro"));

    let mut altered = headers.clone();
    altered.remove(header::AUTHORIZATION);
    assert_eq!(
        authentication.verify(&altered, event, now).unwrap_err(),
        PaymentError::InvalidSignature
    );
    let mut altered = headers.clone();
    altered.remove("x-revenuecat-webhook-signature");
    assert_eq!(
        authentication.verify(&altered, event, now).unwrap_err(),
        PaymentError::InvalidSignature
    );
    let compact = serde_json::to_vec(&serde_json::from_slice::<Value>(event).unwrap()).unwrap();
    assert_eq!(
        authentication.verify(&headers, &compact, now).unwrap_err(),
        PaymentError::InvalidSignature
    );
    let expired = sign(event, now.timestamp() - 301);
    assert_eq!(
        authentication.verify(&expired, event, now).unwrap_err(),
        PaymentError::ExpiredSignature
    );
    let keyless = WebhookAuthentication::new(None, None, duration, false);
    assert_eq!(
        keyless.verify(&headers, event, now).unwrap_err(),
        PaymentError::Unsupported
    );

    for (value, outcome, state) in [
        (
            json!({"event":{"type":"CANCELLATION","cancel_reason":"CUSTOMER_SUPPORT"}}),
            "refund",
            Some(SubscriptionStatus::Canceled),
        ),
        (
            json!({"event":{"type":"BILLING_ISSUE"}}),
            "billing_issue",
            Some(SubscriptionStatus::PastDue),
        ),
        (json!({"event":{"type":"TRANSFER"}}), "transfer", None),
        (
            json!({"event":{"type":"TEST","environment":"SANDBOX"}}),
            "test",
            None,
        ),
    ] {
        let raw = serde_json::to_vec(&value).unwrap();
        let event = authentication
            .verify(&sign(&raw, now.timestamp()), &raw, now)
            .unwrap()
            .unwrap();
        assert_eq!(event.kind, outcome);
        assert_eq!(
            event.subscription.map(|subscription| subscription.status),
            state
        );
    }
    let test_purchase = br#"{"event":{"type":"INITIAL_PURCHASE","environment":"SANDBOX"}}"#;
    assert!(
        authentication
            .verify(&sign(test_purchase, now.timestamp()), test_purchase, now)
            .unwrap()
            .is_none()
    );
}

fn sign(bytes: &[u8], timestamp: i64) -> HeaderMap {
    let mut mac = Hmac::<Sha256>::new_from_slice(b"rust-fixture-hmac").unwrap();
    mac.update(format!("{timestamp}.").as_bytes());
    mac.update(bytes);
    let digest = hex::encode(mac.finalize().into_bytes());
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer rust-fixture"),
    );
    headers.insert(
        "x-revenuecat-webhook-signature",
        HeaderValue::from_str(&format!("t={timestamp},v1={digest}")).unwrap(),
    );
    headers
}
