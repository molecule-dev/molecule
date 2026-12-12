use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use axum::{Json, Router, extract::State, routing::post};
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    http::HttpError,
    payments::{PaymentError, PaymentProvider, SubscriptionStatus, VerificationFlow},
};
use molecule_api_payments_apple::{
    APPLE_ROOT_CA_G3_DER, AppleStore, Config, Environment, describe_status, is_subscription_active,
    normalize_subscription,
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, task::JoinHandle};

const FIXTURE: &str = "rust-synthetic-apple-shared-secret";

struct Fixture {
    origin: String,
    sandbox_count: Arc<AtomicUsize>,
    task: JoinHandle<()>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Fixture {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("loopback listener");
        let origin = format!("http://{}", listener.local_addr().expect("fixture origin"));
        let sandbox_count = Arc::new(AtomicUsize::new(0));
        let app = Router::new()
            .route("/production", post(prod))
            .route("/sandbox", post(sandbox))
            .with_state(sandbox_count.clone());
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("fixture server");
        });
        Self {
            origin,
            sandbox_count,
            task,
        }
    }

    fn provider(&self, allow_sandbox: bool) -> AppleStore {
        AppleStore::new(Config {
            production_endpoint: format!("{}/production", self.origin),
            sandbox_endpoint: format!("{}/sandbox", self.origin),
            allow_sandbox,
            bundle_id: Some("com.rust.fixture".to_owned()),
            ..Config::new(FIXTURE.to_owned())
        })
        .expect("Apple receipt fixture")
    }
}

async fn prod(Json(request): Json<Value>) -> Json<Value> {
    assert!(request["password"].as_str() == Some(FIXTURE));
    assert_eq!(request["exclude-old-transactions"], true);
    let data = request["receipt-data"].as_str().expect("receipt");
    match data {
        "rust-sandbox" => Json(json!({"status":21007})),
        "rust-bad-secret" => Json(json!({"status":21004})),
        "rust-invalid" => Json(json!({"status":21003})),
        _ => Json(receipt_response(data, "Production")),
    }
}

async fn sandbox(State(count): State<Arc<AtomicUsize>>, Json(request): Json<Value>) -> Json<Value> {
    assert!(request["password"].as_str() == Some(FIXTURE));
    assert_eq!(request["receipt-data"], "rust-sandbox");
    count.fetch_add(1, Ordering::SeqCst);
    Json(receipt_response("rust-sandbox", "Sandbox"))
}

fn receipt_response(data: &str, environment: &str) -> Value {
    let mut latest = json!({
        "product_id":"rust-product", "original_transaction_id":"rust-purchase", "expires_date_ms":"4070908800000",
        "purchase_date_ms":"1796083200000", "is_trial_period":"true",
    });
    match data {
        "rust-refunded" => latest["cancellation_date_ms"] = json!("1796083200000"),
        "rust-expired" => latest["expires_date_ms"] = json!("1606780800000"),
        "rust-no-id" => latest["original_transaction_id"] = Value::Null,
        "rust-wrong-product" => latest["product_id"] = json!("rust-other-product"),
        _ => {}
    }
    let bundle_id = if data == "rust-wrong-bundle" {
        "com.rust.other"
    } else {
        "com.rust.fixture"
    };
    let mut body = json!({
        "status":0, "environment":environment, "receipt":{"bundle_id":bundle_id},
        "latest_receipt_info":[{"product_id":"rust-product","original_transaction_id":"rust-obsolete","expires_date_ms":"1600000000000"},latest],
    });
    match data {
        "rust-no-renewal-info" => {}
        "rust-unmatched-renewal" => {
            body["pending_renewal_info"] =
                json!([{"original_transaction_id":"rust-different","auto_renew_status":"1"}]);
        }
        "rust-autorenew-on" => {
            body["pending_renewal_info"] =
                json!([{"original_transaction_id":"rust-purchase","auto_renew_status":"1"}]);
        }
        _ => {
            body["pending_renewal_info"] =
                json!([{"original_transaction_id":"rust-purchase","auto_renew_status":"0"}]);
        }
    }
    body
}

#[tokio::test]
async fn apple_receipt_protocol_normalizes_latest_and_denies_unentitled_purchases() {
    let fixture = Fixture::start().await;
    let provider = fixture.provider(false);
    assert_eq!(provider.verification_flow(), VerificationFlow::Receipt);
    for receipt in [
        "rust-invalid",
        "rust-refunded",
        "rust-expired",
        "rust-no-id",
        "rust-wrong-product",
        "rust-wrong-bundle",
    ] {
        assert!(
            provider
                .verify_receipt(receipt, "rust-product")
                .await
                .expect("receipt response")
                .is_none()
        );
    }
    let error = provider
        .verify_receipt("rust-bad-secret", "rust-product")
        .await
        .unwrap_err();
    assert_eq!(
        error,
        PaymentError::Transport(HttpError::InvalidConfiguration)
    );
    assert!(!error.to_string().contains(FIXTURE));
    assert!(describe_status(21004).contains("shared secret"));
    let verified = provider
        .verify_receipt("rust-valid", "rust-product")
        .await
        .expect("receipt response")
        .expect("verified purchase");
    assert_eq!(verified.transaction_id.as_deref(), Some("rust-purchase"));
    assert_eq!(verified.auto_renews, Some(false));
    let raw = provider
        .inspect_receipt("rust-valid", Environment::Production)
        .await
        .expect("raw response");
    let normalized = normalize_subscription(verified.data, Some(&raw));
    assert!(normalized.is_active);
    assert_eq!(normalized.status, SubscriptionStatus::Trialing);
    assert_eq!(normalized.will_renew, Some(false));
}

#[tokio::test]
async fn apple_sandbox_receipts_require_explicit_opt_in() {
    let fixture = Fixture::start().await;
    let strict = fixture.provider(false);
    assert!(
        strict
            .verify_receipt("rust-sandbox", "rust-product")
            .await
            .expect("sandbox redirect rejected")
            .is_none()
    );
    assert!(matches!(
        strict
            .inspect_receipt("rust-sandbox", Environment::Sandbox)
            .await,
        Err(PaymentError::Unsupported)
    ));
    assert_eq!(fixture.sandbox_count.load(Ordering::SeqCst), 0);
    let isolated = fixture.provider(true);
    assert!(
        isolated
            .verify_receipt("rust-sandbox", "rust-product")
            .await
            .expect("isolated sandbox accepted")
            .is_some()
    );
    assert_eq!(fixture.sandbox_count.load(Ordering::SeqCst), 1);
}

#[tokio::test]
#[ignore = "calls the Apple sandbox with an invalid synthetic receipt and no entitlement writes"]
async fn apple_live_sandbox_rejects_invalid_synthetic_receipt() {
    let configured =
        std::env::var("APPLE_SHARED_SECRET").expect("configured Apple credential binding");
    let provider = AppleStore::new(Config {
        allow_sandbox: true,
        ..Config::new(configured)
    })
    .expect("wired Apple sandbox client");
    let test = STANDARD.encode(b"rust-not-an-app-store-purchase-receipt");
    let reply = provider
        .inspect_receipt(&test, Environment::Sandbox)
        .await
        .expect("Apple sandbox receipt response");
    let status = reply.status();
    assert!(matches!(status, 21002..=21004));
    println!("Apple sandbox status for synthetic receipt: {status}");
}

#[tokio::test]
async fn apple_v1_notifications_secrets_in_app_fallback_and_normalization_match_contract() {
    use http::HeaderMap;
    use molecule_api::payments::NotificationEntitlement;
    use molecule_api::secrets::Definitions;

    // Pinned Apple Root CA G3 DER matches TS byte length.
    assert_eq!(APPLE_ROOT_CA_G3_DER.len(), 583);

    // Secret definitions match TypeScript secrets.ts.
    let definitions = Definitions::default();
    AppleStore::register_secrets(&definitions);
    let shared = definitions.get("APPLE_SHARED_SECRET").unwrap();
    assert!(shared.required);
    assert_eq!(
        shared.help_url.as_deref(),
        Some("https://appstoreconnect.apple.com/")
    );
    let bundle = definitions.get("APPLE_IAP_BUNDLE_ID").unwrap();
    assert!(!bundle.required);

    let fixture = Fixture::start().await;
    let provider = fixture.provider(false);
    let headers = HeaderMap::new();

    // V1 notification re-verifies embedded latest_receipt and derives fields ONLY from Apple's response.
    let v1_renewed = json!({
        "notification_type": "DID_RENEW",
        "unified_receipt": { "latest_receipt": "rust-valid" },
        "auto_renew_product_id": "spoofed-product"
    })
    .to_string()
    .into_bytes();
    let parsed = provider
        .parse_notification(&v1_renewed)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(parsed.event_type, "renewed");
    assert_eq!(parsed.product_id.as_deref(), Some("rust-product"));
    assert_eq!(parsed.transaction_id.as_deref(), Some("rust-purchase"));
    assert_eq!(parsed.auto_renews, Some(false));

    let verified = provider
        .verify_notification(&headers, &v1_renewed)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(verified.event_type, "renewed");
    assert_eq!(verified.transaction_id, "rust-purchase");
    assert!(matches!(
        verified.entitlement,
        NotificationEntitlement::Renew {
            product_id: Some(ref product),
            auto_renews: Some(false),
            ..
        } if product == "rust-product"
    ));

    // V1 root latest_receipt fallback for CANCEL on refunded receipt -> Revoke.
    let v1_cancel = json!({
        "notification_type": "CANCEL",
        "latest_receipt": "rust-refunded"
    })
    .to_string()
    .into_bytes();
    let canceled_notice = provider
        .verify_notification(&headers, &v1_cancel)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(canceled_notice.event_type, "canceled");
    assert!(matches!(
        canceled_notice.entitlement,
        NotificationEntitlement::Revoke
    ));

    // V1 EXPIRED on expired receipt -> Revoke; V1 EXPIRED on active receipt -> None; V1 DID_RENEW on expired -> None.
    let v1_expired_ok = json!({
        "notification_type": "EXPIRED",
        "latest_receipt": "rust-expired"
    })
    .to_string()
    .into_bytes();
    assert!(matches!(
        provider
            .verify_notification(&headers, &v1_expired_ok)
            .await
            .unwrap()
            .unwrap()
            .entitlement,
        NotificationEntitlement::Revoke
    ));
    let v1_expired_active = json!({
        "notification_type": "EXPIRED",
        "latest_receipt": "rust-valid"
    })
    .to_string()
    .into_bytes();
    assert!(
        provider
            .verify_notification(&headers, &v1_expired_active)
            .await
            .unwrap()
            .is_none()
    );
    let v1_renew_expired = json!({
        "notification_type": "DID_RENEW",
        "latest_receipt": "rust-expired"
    })
    .to_string()
    .into_bytes();
    assert!(
        provider
            .verify_notification(&headers, &v1_renew_expired)
            .await
            .unwrap()
            .is_none()
    );
    let v1_cancel_active = json!({
        "notification_type": "CANCEL",
        "latest_receipt": "rust-valid"
    })
    .to_string()
    .into_bytes();
    assert!(
        provider
            .verify_notification(&headers, &v1_cancel_active)
            .await
            .unwrap()
            .is_none()
    );

    // V1 TEST and CONSUMPTION_REQUEST ignored; missing latest_receipt fails InvalidEvent.
    for ignored in ["TEST", "CONSUMPTION_REQUEST"] {
        let body = json!({"notification_type": ignored})
            .to_string()
            .into_bytes();
        assert!(
            provider
                .verify_notification(&headers, &body)
                .await
                .unwrap()
                .is_none()
        );
    }
    assert_eq!(
        provider
            .verify_notification(&headers, br#"{"notification_type":"DID_RENEW"}"#)
            .await
            .unwrap_err(),
        PaymentError::InvalidEvent
    );

    // Input validation & normalization status matrix + is_subscription_active.
    assert_eq!(
        provider
            .verify_receipt("", "rust-product")
            .await
            .unwrap_err(),
        PaymentError::InvalidInput
    );
    assert_eq!(
        provider
            .verify_receipt("rust-valid", "   ")
            .await
            .unwrap_err(),
        PaymentError::InvalidInput
    );
    let active_sub = json!({
        "product_id": "p1",
        "original_transaction_id": "tx1",
        "expires_date_ms": "4070908800000",
        "purchase_date_ms": "1796083200000"
    });
    assert!(is_subscription_active(&active_sub));
    let norm_active = normalize_subscription(active_sub, None);
    assert_eq!(norm_active.status, SubscriptionStatus::Active);
    assert_eq!(norm_active.will_renew, Some(true));

    let canceled_sub = json!({
        "product_id": "p1",
        "original_transaction_id": "tx1",
        "expires_date_ms": "4070908800000",
        "cancellation_date": "2026-01-01 00:00:00 Etc/GMT"
    });
    assert!(!is_subscription_active(&canceled_sub));
    assert_eq!(
        normalize_subscription(canceled_sub, None).status,
        SubscriptionStatus::Canceled
    );

    let expired_sub = json!({
        "product_id": "p1",
        "original_transaction_id": "tx1",
        "expires_date_ms": "1606780800000"
    });
    assert!(!is_subscription_active(&expired_sub));
    assert_eq!(
        normalize_subscription(expired_sub, None).status,
        SubscriptionStatus::Expired
    );
}

#[tokio::test]
async fn apple_v1_notification_preserves_optional_auto_renews_when_pending_renewal_info_absent() {
    use http::HeaderMap;
    use molecule_api::payments::NotificationEntitlement;

    let fixture = Fixture::start().await;
    let provider = fixture.provider(false);
    let headers = HeaderMap::new();

    // Absent pending_renewal_info -> auto_renews stays None (not coerced to Some(true)).
    for receipt in ["rust-no-renewal-info", "rust-unmatched-renewal"] {
        let body = json!({
            "notification_type": "DID_RENEW",
            "unified_receipt": { "latest_receipt": receipt }
        })
        .to_string()
        .into_bytes();

        let parsed = provider
            .parse_notification(&body)
            .await
            .unwrap()
            .expect("parsed V1 notification");
        assert_eq!(parsed.event_type, "renewed");
        assert_eq!(parsed.product_id.as_deref(), Some("rust-product"));
        assert_eq!(parsed.transaction_id.as_deref(), Some("rust-purchase"));
        assert_eq!(parsed.auto_renews, None);

        let verified = provider
            .verify_notification(&headers, &body)
            .await
            .unwrap()
            .expect("verified V1 notification");
        assert!(matches!(
            verified.entitlement,
            NotificationEntitlement::Renew {
                product_id: Some(ref product),
                auto_renews: None,
                ..
            } if product == "rust-product"
        ));
    }

    // Explicit auto_renew_status="1" propagates Some(true) through both entry points.
    let enabled_body = json!({
        "notification_type": "DID_RENEW",
        "unified_receipt": { "latest_receipt": "rust-autorenew-on" }
    })
    .to_string()
    .into_bytes();
    assert_eq!(
        provider
            .parse_notification(&enabled_body)
            .await
            .unwrap()
            .unwrap()
            .auto_renews,
        Some(true)
    );
    assert!(matches!(
        provider
            .verify_notification(&headers, &enabled_body)
            .await
            .unwrap()
            .unwrap()
            .entitlement,
        NotificationEntitlement::Renew {
            auto_renews: Some(true),
            ..
        }
    ));

    // verify_receipt still infers auto_renews = Some(true) when active without pending_renewal_info, matching TS.
    let verified_receipt = provider
        .verify_receipt("rust-no-renewal-info", "rust-product")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(verified_receipt.auto_renews, Some(true));
}
