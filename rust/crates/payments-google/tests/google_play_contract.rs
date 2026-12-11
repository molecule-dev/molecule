use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Form, Json, Router,
    extract::{Path, State},
    http::{HeaderMap, Request, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::Utc;
use molecule_api::{
    http::HttpError,
    jwt::{Algorithm, JwtProvider, VerifyOptions},
    payments::{
        NotificationEntitlement, PaymentError, PaymentProvider, SubscriptionStatus,
        VerificationFlow,
    },
    secrets::Definitions,
};
use molecule_api_jwt_jsonwebtoken::JsonWebToken;
use molecule_api_payments_google::{
    Config, GooglePlay, is_subscription_active, normalize_subscription,
};
use rand::rngs::OsRng;
use rsa::{
    RsaPrivateKey,
    pkcs8::{EncodePrivateKey, EncodePublicKey, LineEnding},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{net::TcpListener, task::JoinHandle};

struct Fixture {
    origin: String,
    verifier: JsonWebToken,
    token_requests: AtomicUsize,
    acknowledgements: AtomicUsize,
    voided_requests: AtomicUsize,
}

struct LocalGoogle {
    provider: GooglePlay,
    fixture: Arc<Fixture>,
    task: JoinHandle<()>,
}

impl Drop for LocalGoogle {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl LocalGoogle {
    async fn start() -> Self {
        let key = RsaPrivateKey::new(&mut OsRng, 2048).expect("ephemeral fixture signing key");
        let private = key
            .to_pkcs8_pem(LineEnding::LF)
            .expect("private fixture encoding");
        let public = key
            .to_public_key()
            .to_public_key_pem(LineEnding::LF)
            .expect("public fixture encoding");
        let socket = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("fixture socket");
        let origin = format!("http://{}", socket.local_addr().expect("fixture port"));
        let fixture = Arc::new(Fixture {
            origin: origin.clone(),
            verifier: JsonWebToken::rsa(Algorithm::RS256, None, Some(&public))
                .expect("fixture verifier"),
            token_requests: AtomicUsize::new(0),
            acknowledgements: AtomicUsize::new(0),
            voided_requests: AtomicUsize::new(0),
        });
        let scope = json!({"client_email":"rust-issuer@example.invalid","private_key":private.as_str(),"private_key_id":"rust-key-id"});
        let provider = GooglePlay::new(Config {
            token_endpoint: format!("{origin}/token"),
            publisher_base: format!("{origin}/applications"),
            ..Config::new(scope.to_string(), "com.rust.fixture".to_owned())
        })
        .expect("Google Play fixture provider");
        let app = Router::new()
            .route("/token", post(grant))
            .route("/applications/com.rust.fixture/subscriptions", get(catalog))
            .route("/applications/com.rust.fixture/purchases/subscriptionsv2/tokens/{receipt}", get(subscription))
            .route("/applications/com.rust.fixture/purchases/subscriptions/rust-product/tokens/{receipt}", post(acknowledge))
            .route("/applications/com.rust.fixture/purchases/products/rust-product/tokens/{receipt}", get(product).post(acknowledge))
            .route("/applications/com.rust.fixture/purchases/voidedpurchases", get(voided))
            .with_state(fixture.clone());
        let task = tokio::spawn(async move {
            axum::serve(socket, app).await.expect("fixture server");
        });
        Self {
            provider,
            fixture,
            task,
        }
    }
}

async fn catalog(headers: HeaderMap, request: Request<axum::body::Body>) -> impl IntoResponse {
    assert!(matches_auth(&headers, "Bearer rust-access-1"));
    assert_eq!(request.uri().query(), Some("pageSize=1"));
    Json(json!({ "subscriptions": [] }))
}

async fn grant(
    State(fixture): State<Arc<Fixture>>,
    Form(fields): Form<BTreeMap<String, String>>,
) -> Json<Value> {
    assert_eq!(
        fields.get("grant_type").map(String::as_str),
        Some("urn:ietf:params:oauth:grant-type:jwt-bearer")
    );
    let jwt = fixture
        .verifier
        .verify(
            &fields["assertion"],
            VerifyOptions {
                issuer: Some(vec!["rust-issuer@example.invalid".to_owned()]),
                audience: Some(vec![format!("{}/token", fixture.origin)]),
                ..VerifyOptions::default()
            },
        )
        .expect("signature, issuer and audience verified");
    assert_eq!(jwt.header.key_id.as_deref(), Some("rust-key-id"));
    assert_eq!(
        jwt.claims["scope"],
        "https://www.googleapis.com/auth/androidpublisher"
    );
    let ordinal = fixture.token_requests.fetch_add(1, Ordering::SeqCst) + 1;
    Json(
        json!({"access_token":format!("rust-access-{ordinal}"),"token_type":"Bearer","expires_in":3600}),
    )
}

fn matches_auth(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        == Some(expected)
}

async fn subscription(headers: HeaderMap, request: Request<axum::body::Body>) -> impl IntoResponse {
    let path = request.uri().path();
    let receipt = path.rsplit('/').next().expect("fixture receipt");
    if receipt == "rust-retry" && !matches_auth(&headers, "Bearer rust-access-2") {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !matches_auth(&headers, "Bearer rust-access-1")
        && !matches_auth(&headers, "Bearer rust-access-2")
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if receipt == "rust-missing" {
        return StatusCode::NOT_FOUND.into_response();
    }
    let (status, expiry, id) = match receipt {
        "rust-pending" => (
            "SUBSCRIPTION_STATE_PENDING",
            "2099-12-01T00:00:00Z",
            Some("rust-order"),
        ),
        "rust-expired" => (
            "SUBSCRIPTION_STATE_ACTIVE",
            "2020-01-01T00:00:00Z",
            Some("rust-order"),
        ),
        "rust-no-order" => ("SUBSCRIPTION_STATE_ACTIVE", "2099-12-01T00:00:00Z", None),
        "rust-canceled" => (
            "SUBSCRIPTION_STATE_CANCELED",
            "2099-12-01T00:00:00Z",
            Some("rust-order"),
        ),
        "rust-legacy-order" => ("SUBSCRIPTION_STATE_ACTIVE", "2099-12-01T00:00:00Z", None),
        _ => (
            "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
            "2099-12-01T00:00:00Z",
            Some("rust-order"),
        ),
    };
    let mut purchase = json!({
        "subscriptionState":status, "startTime":"2026-12-01T00:00:00Z",
        "acknowledgementState":"ACKNOWLEDGEMENT_STATE_PENDING",
        "lineItems":[{"productId":"rust-product","expiryTime":expiry,"latestSuccessfulOrderId":id,
                    "autoRenewingPlan":{"autoRenewEnabled":true}}]
    });
    if receipt == "rust-legacy-order" {
        purchase["latestOrderId"] = json!("rust-order-legacy..2");
        purchase["lineItems"].as_array_mut().unwrap().insert(
            0,
            json!({"productId":"rust-unrelated","latestSuccessfulOrderId":"rust-unrelated"}),
        );
    }
    Json(purchase).into_response()
}

async fn acknowledge(
    State(fixture): State<Arc<Fixture>>,
    headers: HeaderMap,
    request: Request<axum::body::Body>,
) -> impl IntoResponse {
    assert!(
        matches_auth(&headers, "Bearer rust-access-1")
            || matches_auth(&headers, "Bearer rust-access-2")
    );
    assert!(request.uri().path().ends_with(":acknowledge"));
    fixture.acknowledgements.fetch_add(1, Ordering::SeqCst);
    StatusCode::NO_CONTENT
}

async fn product(Path(receipt): Path<String>, headers: HeaderMap) -> impl IntoResponse {
    assert!(
        matches_auth(&headers, "Bearer rust-access-1")
            || matches_auth(&headers, "Bearer rust-access-2")
    );
    Json(
        json!({"orderId":"rust-one-time","purchaseState":u8::from(receipt == "rust-product-canceled")}),
    )
}

async fn voided(
    State(fixture): State<Arc<Fixture>>,
    headers: HeaderMap,
    request: Request<axum::body::Body>,
) -> Json<Value> {
    assert!(matches_auth(&headers, "Bearer rust-access-1"));
    fixture.voided_requests.fetch_add(1, Ordering::SeqCst);
    let query = url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
        .collect::<BTreeMap<_, _>>();
    assert_eq!(query["type"], "1");
    assert_eq!(query["includeQuantityBasedPartialRefund"], "false");
    if query.get("token").is_some_and(|token| token == "rust-next") {
        return Json(json!({"voidedPurchases":[
            {"orderId":"rust-voided-order","purchaseToken":"rust-voided-token"},
        ]}));
    }
    Json(json!({
        "voidedPurchases":[
            {"orderId":"rust-other-order","purchaseToken":"rust-voided-token"},
            {"orderId":"rust-voided-order","purchaseToken":"rust-other-token"},
        ],
        "tokenPagination":{"nextPageToken":"rust-next"},
    }))
}

#[tokio::test]
async fn google_play_protocol_verifies_receipts_refreshes_auth_and_acknowledges() {
    let local = LocalGoogle::start().await;
    let provider = &local.provider;
    assert_eq!(provider.verification_flow(), VerificationFlow::Receipt);
    let (first, second) = tokio::join!(provider.authenticate(), provider.authenticate());
    first.expect("scoped grant");
    second.expect("cached scoped grant");
    assert_eq!(local.fixture.token_requests.load(Ordering::SeqCst), 1);
    for (token, product) in [
        ("rust-missing", "rust-product"),
        ("rust-pending", "rust-product"),
        ("rust-expired", "rust-product"),
        ("rust-no-order", "rust-product"),
        ("rust-ok", "rust-different-product"),
    ] {
        assert!(
            provider
                .verify_receipt(token, product)
                .await
                .expect("verified response without valid entitlement")
                .is_none()
        );
    }
    assert_eq!(local.fixture.acknowledgements.load(Ordering::SeqCst), 0);
    let proof = provider
        .verify_receipt("rust-canceled", "rust-product")
        .await
        .expect("Google response")
        .expect("paid through expiry");
    assert_eq!(proof.transaction_id.as_deref(), Some("rust-order"));
    assert!(proof.expires_at.is_some());
    let normalized = normalize_subscription(proof.data, "rust-product");
    assert_eq!(normalized.status, SubscriptionStatus::Canceled);
    assert!(!normalized.is_active);
    assert!(
        provider
            .read_subscription("rust-retry")
            .await
            .expect("refresh after unauthorized")
            .is_some()
    );
    assert_eq!(local.fixture.token_requests.load(Ordering::SeqCst), 2);
    assert_eq!(
        provider
            .read_product("rust-product", "rust-one-time")
            .await
            .expect("product read")
            .expect("product")["orderId"],
        "rust-one-time"
    );
    provider
        .acknowledge_product("rust-product", "rust-one-time")
        .await
        .expect("product acknowledged");
    assert_eq!(local.fixture.acknowledgements.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn google_play_rtdn_rechecks_subscription_and_product_against_the_publisher() {
    let local = LocalGoogle::start().await;
    let provider = &local.provider;
    let now = Utc::now().timestamp_millis();
    let headers = HeaderMap::new();
    let push = |package_name, notice: Value, encode| {
        let mut data = json!({"packageName":package_name,"eventTimeMillis":now.to_string()});
        data.as_object_mut()
            .unwrap()
            .append(&mut notice.as_object().unwrap().clone());
        let data = if encode {
            json!(STANDARD.encode(data.to_string()))
        } else {
            data
        };
        json!({
            "message":{
                "messageId":"rust-message","message_id":"rust-message","data":data,
            },
        })
        .to_string()
        .into_bytes()
    };
    let subscribe = |event, token, sku| {
        json!({"subscriptionNotification":{
            "notificationType":event,"purchaseToken":token,"subscriptionId":sku,
        }})
    };
    let renewal = push(
        "com.rust.fixture",
        subscribe(2, "rust-legacy-order", "rust-product"),
        true,
    );
    let renewal = provider
        .verify_notification(&headers, &renewal)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(renewal.id, "rust-message");
    assert_eq!(renewal.created_at, now);
    assert_eq!(renewal.transaction_id, "rust-order-legacy..2");
    assert_eq!(renewal.event_type, "renewed");
    let hash = format!("{:x}", Sha256::digest(b"rust-legacy-order"));
    assert_eq!(renewal.customer_id.as_deref(), Some(hash.as_str()));
    let identity = renewal.recurring_receipt.as_ref().unwrap();
    assert_eq!(identity.reference, "rust-order-legacy");
    assert_eq!(identity.fingerprint, hash);
    assert!(matches!(
        renewal.entitlement,
        NotificationEntitlement::Renew {
            product_id: Some(product), expires_at: Some(expiry), auto_renews: Some(true), ..
        } if product == "rust-product" && expiry == "2099-12-01T00:00:00.000Z"
    ));
    let proof = provider
        .verify_receipt("rust-legacy-order", "rust-product")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(proof.data["customerId"], hash);
    assert_eq!(
        proof.transaction_id.as_deref(),
        Some("rust-order-legacy..2")
    );
    let owner = provider
        .recurring_receipt("rust-legacy-order", &proof)
        .unwrap();
    assert_eq!(owner.reference, identity.reference);
    assert_eq!(owner.fingerprint, identity.fingerprint);
    for (package, payload) in [
        ("com.rust.other", subscribe(2, "rust-ok", "rust-product")),
        (
            "com.rust.fixture",
            subscribe(2, "rust-ok", "rust-fabricated"),
        ),
        ("com.rust.fixture", subscribe(12, "rust-ok", "rust-product")),
        (
            "com.rust.fixture",
            subscribe(13, "rust-pending", "rust-product"),
        ),
        (
            "com.rust.fixture",
            subscribe(2, "rust-missing", "rust-product"),
        ),
        (
            "com.rust.fixture",
            json!({"testNotification":{"version":"1.0"}}),
        ),
    ] {
        assert!(
            provider
                .verify_notification(&headers, &push(package, payload, true))
                .await
                .unwrap()
                .is_none()
        );
    }
    let expiration = push(
        "com.rust.fixture",
        subscribe(13, "rust-expired", "rust-product"),
        true,
    );
    let expiration = provider
        .verify_notification(&headers, &expiration)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(expiration.event_type, "expired");
    assert!(matches!(
        expiration.entitlement,
        NotificationEntitlement::Revoke
    ));
    for (kind, token, is_purchase) in [
        (1, "rust-product-ok", true),
        (2, "rust-product-canceled", false),
    ] {
        let payload = push(
            "com.rust.fixture",
            json!({"oneTimeProductNotification":{
                "notificationType":kind,"purchaseToken":token,"sku":"rust-product",
            }}),
            false,
        );
        let notice = provider
            .verify_notification(&headers, &payload)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(notice.transaction_id, "rust-one-time");
        if is_purchase {
            assert!(matches!(
                notice.entitlement,
                NotificationEntitlement::Observe
            ));
        } else {
            assert!(matches!(
                notice.entitlement,
                NotificationEntitlement::Revoke
            ));
        }
    }
    assert_eq!(local.fixture.acknowledgements.load(Ordering::SeqCst), 2);
    let refund = |token, refund_type, product_type| {
        push(
            "com.rust.fixture",
            json!({"voidedPurchaseNotification":{
                "orderId":"rust-voided-order","purchaseToken":token,"refundType":refund_type,
                "productType":product_type,
            }}),
            true,
        )
    };
    let verified = provider
        .verify_notification(&headers, &refund("rust-voided-token", 1, 2))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(verified.event_type, "refund");
    assert_eq!(verified.transaction_id, "rust-voided-order");
    assert!(matches!(
        verified.entitlement,
        NotificationEntitlement::Revoke
    ));
    assert_eq!(local.fixture.voided_requests.load(Ordering::SeqCst), 2);
    for (token, refund_type, product_type) in [
        ("rust-forged-token", 1, 2),
        ("rust-voided-token", 2, 2),
        ("rust-voided-token", 1, 1),
    ] {
        assert!(
            provider
                .verify_notification(&headers, &refund(token, refund_type, product_type))
                .await
                .unwrap()
                .is_none()
        );
    }
    assert_eq!(local.fixture.voided_requests.load(Ordering::SeqCst), 6);
}

#[tokio::test]
#[ignore = "exchanges the configured Google Play service-account key for one scoped grant"]
async fn google_play_live_authenticates_scoped_service_account() {
    let credentials =
        std::env::var("GOOGLE_API_SERVICE_KEY_OBJECT").expect("configured service-account binding");
    let package =
        std::env::var("GOOGLE_PLAY_PACKAGE_NAME").expect("configured Google Play package binding");
    let provider = GooglePlay::new(Config::new(credentials, package)).expect("valid config");
    provider
        .authenticate()
        .await
        .expect("Android Publisher OAuth grant");
}

#[tokio::test]
async fn google_play_catalog_check_uses_one_scoped_read() {
    let local = LocalGoogle::start().await;
    local.provider.verify_catalog_access().await.unwrap();
    assert_eq!(local.fixture.token_requests.load(Ordering::SeqCst), 1);
    assert_eq!(local.fixture.acknowledgements.load(Ordering::SeqCst), 0);
}

#[tokio::test]
#[ignore = "uses the configured Google Play key for one read-only subscription catalog request"]
async fn google_play_live_reads_the_configured_subscription_catalog() {
    let credentials =
        std::env::var("GOOGLE_API_SERVICE_KEY_OBJECT").expect("configured service-account binding");
    let package =
        std::env::var("GOOGLE_PLAY_PACKAGE_NAME").expect("configured Google Play package binding");
    let provider = GooglePlay::new(Config::new(credentials, package)).expect("valid config");
    provider
        .verify_catalog_access()
        .await
        .expect("credentialed subscription catalog read");
}

#[tokio::test]
#[ignore = "uses an invalid rust-prefixed receipt for a read-only Android Publisher lookup"]
async fn google_play_live_refuses_synthetic_purchase_without_acknowledgement() {
    let credentials =
        std::env::var("GOOGLE_API_SERVICE_KEY_OBJECT").expect("configured service-account binding");
    let package =
        std::env::var("GOOGLE_PLAY_PACKAGE_NAME").expect("configured Google Play package binding");
    let provider = GooglePlay::new(Config::new(credentials, package)).expect("valid config");
    provider
        .authenticate()
        .await
        .expect("Android Publisher OAuth grant");
    let outcome = provider
        .read_subscription("rust-synthetic-google-play-purchase-no-entitlement")
        .await;
    assert!(!matches!(outcome, Ok(Some(_))));
    assert!(!matches!(
        outcome,
        Err(PaymentError::Transport(
            HttpError::Unavailable | HttpError::TimedOut
        ))
    ));
    assert_eq!(
        outcome.expect("credentialed publisher read accepted and purchase rejected"),
        None
    );
}

#[tokio::test]
async fn google_play_registers_secrets_verifies_one_time_purchases_and_normalizes_all_states() {
    let definitions = Definitions::default();
    GooglePlay::register_secrets(&definitions);
    let key_def = definitions
        .get("GOOGLE_API_SERVICE_KEY_OBJECT")
        .expect("GOOGLE_API_SERVICE_KEY_OBJECT must be registered");
    assert!(key_def.required);
    assert_eq!(
        key_def.help_url.as_deref(),
        Some("https://console.cloud.google.com/iam-admin/serviceaccounts")
    );
    assert_eq!(
        key_def.example.as_deref(),
        Some("{\"type\":\"service_account\",...}")
    );
    let pkg_def = definitions
        .get("GOOGLE_PLAY_PACKAGE_NAME")
        .expect("GOOGLE_PLAY_PACKAGE_NAME must be registered");
    assert!(pkg_def.required);
    assert_eq!(pkg_def.example.as_deref(), Some("com.example.app"));

    // Invalid config validation (bad package name, bad JSON, insecure endpoint).
    assert_eq!(
        GooglePlay::new(Config::new("{}".to_owned(), "invalidpackage".to_owned())).err(),
        Some(PaymentError::Transport(HttpError::InvalidConfiguration))
    );
    assert_eq!(
        GooglePlay::new(Config::new(
            "not-json".to_owned(),
            "com.example.app".to_owned()
        ))
        .err(),
        Some(PaymentError::Transport(HttpError::InvalidConfiguration))
    );

    // is_subscription_active + normalize_subscription across all Google Play states.
    for (state, expected_status, expected_active) in [
        (
            "SUBSCRIPTION_STATE_PENDING",
            SubscriptionStatus::Pending,
            false,
        ),
        (
            "SUBSCRIPTION_STATE_ACTIVE",
            SubscriptionStatus::Active,
            true,
        ),
        (
            "SUBSCRIPTION_STATE_PAUSED",
            SubscriptionStatus::Paused,
            false,
        ),
        (
            "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
            SubscriptionStatus::Active,
            true,
        ),
        (
            "SUBSCRIPTION_STATE_ON_HOLD",
            SubscriptionStatus::PastDue,
            false,
        ),
        (
            "SUBSCRIPTION_STATE_CANCELED",
            SubscriptionStatus::Canceled,
            false,
        ),
        (
            "SUBSCRIPTION_STATE_EXPIRED",
            SubscriptionStatus::Expired,
            false,
        ),
        (
            "SUBSCRIPTION_STATE_UNSPECIFIED",
            SubscriptionStatus::Unknown,
            false,
        ),
    ] {
        let payload = json!({
            "subscriptionState": state,
            "startTime": "2026-12-01T00:00:00Z",
            "canceledStateContext": {
                "userInitiatedCancellation": { "cancelTime": "2026-12-02T00:00:00Z" }
            },
            "lineItems": [{
                "productId": "pro_monthly",
                "expiryTime": "2099-12-01T00:00:00Z",
                "latestSuccessfulOrderId": "GPA.1234",
                "autoRenewingPlan": { "autoRenewEnabled": expected_active }
            }]
        });
        assert_eq!(is_subscription_active(&payload), expected_active);
        let normalized = normalize_subscription(payload, "pro_monthly");
        assert_eq!(normalized.provider, "google");
        assert_eq!(normalized.subscription_id, "GPA.1234");
        assert_eq!(normalized.status, expected_status);
        assert_eq!(normalized.is_active, expected_active);
        assert_eq!(normalized.will_renew, Some(expected_active));
        assert!(normalized.current_period_start.is_some());
        assert!(normalized.current_period_end.is_some());
        assert!(normalized.canceled_at.is_some());
    }

    // One-time product verification via PaymentProvider::verify_purchase + UTC ms expiry normalization.
    let local = LocalGoogle::start().await;
    let provider = &local.provider;
    assert_eq!(provider.provider_name(), "google");

    let proof = provider
        .verify_receipt("rust-ok", "rust-product")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        proof.expires_at.as_deref(),
        Some("2099-12-01T00:00:00.000Z")
    );

    let one_time = provider
        .verify_purchase("rust-product-ok", "rust-product")
        .await
        .unwrap()
        .expect("purchased one-time item must verify");
    assert_eq!(one_time.provider, "google");
    assert_eq!(one_time.purchase_id, "rust-one-time");
    assert_eq!(one_time.product_id, "rust-product");
    assert!(one_time.is_valid);
    // verify_receipt acknowledged the subscription + verify_purchase acknowledged the one-time product.
    assert_eq!(local.fixture.acknowledgements.load(Ordering::SeqCst), 2);

    // Canceled one-time purchase returns None without acknowledging.
    assert!(
        provider
            .verify_purchase("rust-product-canceled", "rust-product")
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(local.fixture.acknowledgements.load(Ordering::SeqCst), 2);
}
