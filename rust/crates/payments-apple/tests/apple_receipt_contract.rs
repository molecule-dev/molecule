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
    AppleStore, Config, Environment, describe_status, normalize_subscription,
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
    json!({
        "status":0, "environment":environment, "receipt":{"bundle_id":bundle_id},
        "latest_receipt_info":[{"product_id":"rust-product","original_transaction_id":"rust-obsolete","expires_date_ms":"1600000000000"},latest],
        "pending_renewal_info":[{"original_transaction_id":"rust-purchase","auto_renew_status":"0"}],
    })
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
