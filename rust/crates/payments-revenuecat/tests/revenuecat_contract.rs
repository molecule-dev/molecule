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
use molecule_api::{
    payments::{
        NotificationAuthentication, NotificationEntitlement, PaymentError, PaymentProvider,
        SubscriptionStatus, VerificationFlow,
    },
    secrets::Definitions,
};
use molecule_api_payments_revenuecat::{
    Config, DEFAULT_SIGNATURE_TOLERANCE_SECONDS, REVENUECAT_API_BASE_URL,
    REVENUECAT_SIGNATURE_HEADER, RevenueCat, Subscription, WebhookAuthentication, map_event_status,
    map_event_type, parse_signature_header, parse_webhook_event, register_secrets,
    verify_webhook_authorization, verify_webhook_signature,
};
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
    let keyless_err = keyless
        .verify_receipt("rust-test-subscriber", "rust-pro")
        .await
        .unwrap_err();
    assert!(keyless_err.is_not_configured());
    assert_eq!(
        keyless_err.not_configured().unwrap().key(),
        "REVENUECAT_SECRET_API_KEY"
    );
    assert_eq!(fixture.calls.load(Ordering::Relaxed), 0);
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
    let keyless_err = keyless.verify(&headers, event, now).unwrap_err();
    assert!(keyless_err.is_not_configured());
    assert_eq!(
        keyless_err.not_configured().unwrap().key(),
        "REVENUECAT_WEBHOOK_SIGNING_SECRET"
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

#[tokio::test]
async fn revenuecat_provider_notifications_secrets_and_helpers_match_typescript() {
    assert_eq!(REVENUECAT_API_BASE_URL, "https://api.revenuecat.com/v1");
    assert_eq!(
        REVENUECAT_SIGNATURE_HEADER,
        "x-revenuecat-webhook-signature"
    );
    assert_eq!(DEFAULT_SIGNATURE_TOLERANCE_SECONDS, 300);

    let definitions = Definitions::default();
    register_secrets(&definitions);
    assert!(
        definitions
            .get("REVENUECAT_SECRET_API_KEY")
            .unwrap()
            .required
    );
    assert!(
        !definitions
            .get("REVENUECAT_WEBHOOK_AUTHORIZATION")
            .unwrap()
            .required
    );
    assert!(
        !definitions
            .get("REVENUECAT_WEBHOOK_SIGNING_SECRET")
            .unwrap()
            .required
    );

    // Loopback stub testing multiple trailing slashes, 201 empty subscriber, and full Subscriber fields
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1///", listener.local_addr().unwrap());
    let app = Router::new().route(
        "/v1/subscribers/{account}",
        get(|Path(account): Path<String>| async move {
            if account == "new-user" {
                return (
                    axum::http::StatusCode::CREATED,
                    axum::Json(json!({ "subscriber": { "original_app_user_id": "new-user" } })),
                );
            }
            (
                axum::http::StatusCode::OK,
                axum::Json(json!({
                    "subscriber": {
                        "original_app_user_id": "orig-user",
                        "first_seen": "2026-01-01T00:00:00Z",
                        "management_url": "https://apps.apple.com/account/subscriptions",
                        "original_purchase_date": "2026-01-02T00:00:00Z",
                        "entitlements": {
                            "pro": {
                                "product_identifier": "pro_monthly",
                                "expires_date": "2099-05-01T00:00:00Z"
                            }
                        },
                        "subscriptions": {
                            "pro_monthly": {
                                "expires_date": "2099-05-01T00:00:00Z",
                                "period_type": "intro",
                                "purchase_date": "2026-01-02T00:00:00Z"
                            }
                        },
                        "non_subscriptions": {
                            "coins": [{ "id": "ns-1", "store": "app_store", "is_sandbox": false }]
                        }
                    }
                })),
            )
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let auth = WebhookAuthentication::new(
        Some("Bearer rust-fixture"),
        Some(b"rust-fixture-hmac"),
        Duration::from_secs(300),
        false,
    );
    let provider = RevenueCat::new(
        Some("rust-key"),
        Config {
            base_url,
            allow_sandbox: false,
            ..Config::default()
        },
    )
    .unwrap()
    .with_webhook_authentication(auth);
    assert_eq!(
        provider.notification_authentication(),
        NotificationAuthentication::SignedWebhook
    );

    let created = provider.subscriber("new-user").await.unwrap();
    assert_eq!(created.original_app_user_id.as_deref(), Some("new-user"));
    assert!(created.subscriptions.is_empty());

    let full = provider.subscriber("orig-user").await.unwrap();
    assert_eq!(
        full.management_url.as_deref(),
        Some("https://apps.apple.com/account/subscriptions")
    );
    assert_eq!(full.first_seen.as_deref(), Some("2026-01-01T00:00:00Z"));
    assert!(full.entitlements.contains_key("pro"));
    assert_eq!(full.non_subscriptions["coins"][0].id, "ns-1");
    let intro_sub = full.find_subscription("pro").unwrap().subscription;
    assert_eq!(intro_sub.status(Utc::now()), SubscriptionStatus::Active);

    // PaymentProvider::verify_notification handles Renew, Unsubscribed, Revoke, Lifetime, Future Skew
    let now = Utc::now();
    let now_ms = now.timestamp_millis();
    let future_ms = now_ms + 3_600_000;

    let renew_body = serde_json::to_vec(&json!({
        "event": {
            "id": "evt-renew-1",
            "type": "RENEWAL",
            "environment": "PRODUCTION",
            "original_app_user_id": "orig-user",
            "product_id": "pro_monthly",
            "entitlement_ids": ["pro"],
            "expiration_at_ms": future_ms,
            "event_timestamp_ms": now_ms,
            "transaction_id": "tx-2"
        }
    }))
    .unwrap();
    let renew_headers = sign(&renew_body, now.timestamp());
    let notice = provider
        .verify_notification(&renew_headers, &renew_body)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(notice.id, "evt-renew-1");
    assert_eq!(notice.customer_id.as_deref(), Some("orig-user"));
    assert_eq!(notice.transaction_id, "tx-2");
    assert!(matches!(
        notice.entitlement,
        NotificationEntitlement::Renew {
            auto_renews: Some(true),
            ..
        }
    ));

    // Lifetime non-renewing purchase (expiration_at_ms: null) maps to Renew with expires_at: None
    let lifetime_body = serde_json::to_vec(&json!({
        "event": {
            "id": "evt-life-1",
            "type": "NON_RENEWING_PURCHASE",
            "environment": "PRODUCTION",
            "original_app_user_id": "orig-user",
            "product_id": "pro_lifetime",
            "entitlement_ids": ["pro"],
            "expiration_at_ms": null,
            "event_timestamp_ms": now_ms
        }
    }))
    .unwrap();
    let lifetime_notice = provider
        .verify_notification(&sign(&lifetime_body, now.timestamp()), &lifetime_body)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        lifetime_notice.entitlement,
        NotificationEntitlement::Renew {
            expires_at: None,
            auto_renews: Some(false),
            ..
        }
    ));

    // Unsubscribed cancellation while still active preserves access with auto_renews: false
    let unsub_body = serde_json::to_vec(&json!({
        "event": {
            "id": "evt-unsub-1",
            "type": "CANCELLATION",
            "cancel_reason": "UNSUBSCRIBE",
            "environment": "PRODUCTION",
            "original_app_user_id": "orig-user",
            "product_id": "pro_monthly",
            "entitlement_ids": ["pro"],
            "expiration_at_ms": future_ms,
            "event_timestamp_ms": now_ms
        }
    }))
    .unwrap();
    let unsub_notice = provider
        .verify_notification(&sign(&unsub_body, now.timestamp()), &unsub_body)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        unsub_notice.entitlement,
        NotificationEntitlement::Renew {
            auto_renews: Some(false),
            ..
        }
    ));

    // Expiration & customer support refund map to Revoke
    for (kind, reason) in [
        ("EXPIRATION", None),
        ("CANCELLATION", Some("CUSTOMER_SUPPORT")),
    ] {
        let body = serde_json::to_vec(&json!({
            "event": {
                "id": format!("evt-{kind}"),
                "type": kind,
                "cancel_reason": reason,
                "environment": "PRODUCTION",
                "original_app_user_id": "orig-user",
                "event_timestamp_ms": now_ms
            }
        }))
        .unwrap();
        let notice = provider
            .verify_notification(&sign(&body, now.timestamp()), &body)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(notice.entitlement, NotificationEntitlement::Revoke);
    }

    // Future timestamp skew (>300s) rejected with ExpiredSignature; standalone helpers match
    let future_headers = sign(&renew_body, now.timestamp() + 301);
    assert_eq!(
        provider
            .verify_notification(&future_headers, &renew_body)
            .await
            .unwrap_err(),
        PaymentError::ExpiredSignature
    );
    let sig_header = renew_headers[REVENUECAT_SIGNATURE_HEADER].to_str().unwrap();
    let parts = parse_signature_header(&format!("v0=ignored,{sig_header}")).unwrap();
    assert_eq!(parts.timestamp, now.timestamp());
    assert!(verify_webhook_authorization(
        "Bearer rust-fixture",
        "Bearer rust-fixture"
    ));
    assert!(!verify_webhook_authorization(
        "Bearer wrong",
        "Bearer rust-fixture"
    ));
    assert!(
        verify_webhook_signature(
            sig_header,
            b"rust-fixture-hmac",
            &renew_body,
            now,
            Duration::from_secs(300)
        )
        .is_ok()
    );
    assert_eq!(
        map_event_type("CANCELLATION", Some("CUSTOMER_SUPPORT")),
        "refund"
    );
    assert_eq!(
        map_event_type("CANCELLATION", Some("UNSUBSCRIBE")),
        "unsubscribed"
    );
    assert_eq!(
        map_event_status(
            "INITIAL_PURCHASE",
            None,
            Some(future_ms),
            Some("TRIAL"),
            now_ms
        ),
        SubscriptionStatus::Trialing
    );
    let parsed = parse_webhook_event(&renew_body, now, false)
        .unwrap()
        .unwrap();
    assert_eq!(parsed.kind, "renewed");

    // Provider without webhook auth returns NotConfigured
    let no_hook = RevenueCat::new(Some("rust-key"), Config::default()).unwrap();
    assert!(
        no_hook
            .verify_notification(&renew_headers, &renew_body)
            .await
            .unwrap_err()
            .is_not_configured()
    );

    server.abort();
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
