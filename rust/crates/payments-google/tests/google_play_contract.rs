use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Form, Json, Router,
    extract::State,
    http::{HeaderMap, Request, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use molecule_api::{
    http::HttpError,
    jwt::{Algorithm, JwtProvider, VerifyOptions},
    payments::{PaymentError, PaymentProvider, SubscriptionStatus, VerificationFlow},
};
use molecule_api_jwt_jsonwebtoken::JsonWebToken;
use molecule_api_payments_google::{Config, GooglePlay, normalize_subscription};
use rand::rngs::OsRng;
use rsa::{
    RsaPrivateKey,
    pkcs8::{EncodePrivateKey, EncodePublicKey, LineEnding},
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, task::JoinHandle};

struct Fixture {
    origin: String,
    verifier: JsonWebToken,
    token_requests: AtomicUsize,
    acknowledgements: AtomicUsize,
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
        _ => (
            "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
            "2099-12-01T00:00:00Z",
            Some("rust-order"),
        ),
    };
    Json(json!({
        "subscriptionState":status, "startTime":"2026-12-01T00:00:00Z",
        "acknowledgementState":"ACKNOWLEDGEMENT_STATE_PENDING",
        "lineItems":[{"productId":"rust-product","expiryTime":expiry,"latestSuccessfulOrderId":id,
                    "autoRenewingPlan":{"autoRenewEnabled":true}}]
    }))
    .into_response()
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

async fn product(headers: HeaderMap) -> impl IntoResponse {
    assert!(matches_auth(&headers, "Bearer rust-access-2"));
    Json(json!({"orderId":"rust-one-time","purchaseState":0}))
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
