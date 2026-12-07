use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{OriginalUri, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use hmac::{Hmac, Mac};
use molecule_api::{
    bond::Registry,
    http::HttpError,
    kyc::{CreateSession, EventKind, KYC, KycError, KycProvider, Status, VerificationType},
    secrets::SecretValue,
};
use molecule_api_kyc_stripe_identity::{StripeIdentity, StripeIdentityConfig};
use serde_json::json;
use sha2::Sha256;
use tokio::{net::TcpListener, sync::mpsc};
use url::form_urlencoded;
use uuid::Uuid;

type Call = (String, Method, HeaderMap, BTreeMap<String, String>);

struct Fixture {
    calls: mpsc::UnboundedSender<Call>,
    canceled: AtomicBool,
}

async fn vendor(
    State(observed): State<Arc<Fixture>>,
    OriginalUri(uri): OriginalUri,
    method: Method,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let path = uri.path();
    let form = form_urlencoded::parse(&bytes).into_owned().collect();
    let reply = if path.ends_with("/cancel") {
        if observed.canceled.swap(true, Ordering::Relaxed) {
            (StatusCode::BAD_REQUEST, "rust-credential-echo").into_response()
        } else {
            Json(json!({"id":"vs_rust-test","status":"canceled","type":"document"})).into_response()
        }
    } else if path.ends_with("verification_sessions") {
        Json(json!({
            "id":"vs_rust-test","url":"https://stripe.example/rust-preview-token","expires_at":1_767_225_600,
            "client_secret":"rust-internal-jwt"
        })).into_response()
    } else if path.ends_with("/rust-denied") {
        (StatusCode::FORBIDDEN, "rust-credential-echo").into_response()
    } else if observed.canceled.load(Ordering::Relaxed) {
        Json(json!({"id":"vs_rust-test","status":"canceled","type":"document"})).into_response()
    } else {
        Json(json!({
            "id":"vs_rust-test","status":"requires_action","type":"document",
            "last_error":{"code":"document_glare","reason":"Image unreadable"}
        }))
        .into_response()
    };
    observed
        .calls
        .send((path.to_owned(), method, headers, form))
        .unwrap();
    reply
}

async fn fixture() -> (
    String,
    mpsc::UnboundedReceiver<Call>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, calls) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/wire/v1/identity/verification_sessions", post(vendor))
        .route("/wire/v1/identity/verification_sessions/{id}", get(vendor))
        .route(
            "/wire/v1/identity/verification_sessions/{id}/cancel",
            post(vendor),
        )
        .with_state(Arc::new(Fixture {
            calls: observed,
            canceled: AtomicBool::default(),
        }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/wire", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, calls, server)
}

#[tokio::test]
async fn stripe_identity_creates_reads_and_cancels_with_scoped_metadata() {
    let (base_url, mut calls, server) = fixture().await;
    let registry = Registry::default();
    registry.bond(
        KYC,
        Arc::new(
            StripeIdentity::new(
                Some(SecretValue::new("rust-stripe-fixture")),
                None,
                StripeIdentityConfig {
                    base_url,
                    ..StripeIdentityConfig::default()
                },
            )
            .unwrap(),
        ),
    );
    let provider = registry.require(KYC).unwrap();
    let session = provider
        .create_session(&CreateSession {
            user_id: "rust-user".to_owned(),
            kind: VerificationType::Document,
            return_url: Some("https://example.test/rust-return".to_owned()),
            metadata: BTreeMap::from([
                ("molecule_user_id".to_owned(), "rust-overridden".to_owned()),
                ("rust-case".to_owned(), "rust-request".to_owned()),
            ]),
        })
        .await
        .unwrap();
    assert_eq!(session.session_id, "vs_rust-test");
    assert_eq!(session.expires_at, Some(1_767_225_600_000));
    assert!(!format!("{session:?}").contains("rust-preview-token"));
    assert_eq!(
        serde_json::to_value(&session).unwrap(),
        json!({
            "sessionId":"vs_rust-test","url":"https://stripe.example/rust-preview-token","expiresAt":1_767_225_600_000_u64
        })
    );
    let (path, method, headers, form) = calls.try_recv().unwrap();
    assert_eq!(path, "/wire/v1/identity/verification_sessions");
    assert_eq!(method, Method::POST);
    assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-stripe-fixture");
    assert_eq!(headers["stripe-version"], "2024-06-20");
    assert_eq!(
        headers[header::CONTENT_TYPE],
        "application/x-www-form-urlencoded"
    );
    assert_eq!(form["metadata[molecule_user_id]"], "rust-user");
    assert_eq!(form["metadata[molecule_verification_type]"], "document");
    assert_eq!(form["metadata[rust-case]"], "rust-request");
    assert_eq!(form["return_url"], "https://example.test/rust-return");
    let status = provider.get_status("rust/handle").await.unwrap();
    assert_eq!(status.status, Status::RequiresInput);
    assert_eq!(status.last_error_code.as_deref(), Some("document_glare"));
    assert_eq!(
        calls.try_recv().unwrap().0,
        "/wire/v1/identity/verification_sessions/rust%2Fhandle"
    );
    let error = provider.get_status("rust-denied").await.err().unwrap();
    assert_eq!(error, KycError::Transport(HttpError::Rejected(403)));
    assert!(!format!("{error:?}").contains("rust-credential-echo"));
    calls.try_recv().unwrap();
    assert_eq!(
        provider
            .cancel_session(&session.session_id)
            .await
            .unwrap()
            .status,
        Status::Canceled
    );
    assert!(calls.try_recv().unwrap().0.ends_with("/cancel"));
    assert_eq!(
        provider
            .cancel_session(&session.session_id)
            .await
            .unwrap()
            .status,
        Status::Canceled
    );
    assert!(calls.try_recv().unwrap().0.ends_with("/cancel"));
    assert_eq!(calls.try_recv().unwrap().1, Method::GET);
    server.abort();
}

fn signed(secret: &[u8], body: &[u8], stamp: i64) -> HeaderMap {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).unwrap();
    mac.update(stamp.to_string().as_bytes());
    mac.update(b".");
    mac.update(body);
    let mut headers = HeaderMap::new();
    headers.insert(
        "stripe-signature",
        format!(
            "t={stamp},v1={},v1={}",
            "00".repeat(32),
            hex::encode(mac.finalize().into_bytes())
        )
        .parse()
        .unwrap(),
    );
    headers
}

#[test]
fn stripe_identity_checks_raw_signature_and_maps_signed_events() {
    let key = "rust-signature-fixture";
    let provider = StripeIdentity::new(
        None,
        Some(SecretValue::new(key)),
        StripeIdentityConfig {
            webhook_tolerance: Duration::from_secs(30),
            ..StripeIdentityConfig::default()
        },
    )
    .unwrap();
    let now = 1_767_225_600;
    let payload = br#"{"id":"evt_rust","type":"identity.verification_session.requires_input","data":{"object":{"id":"vs_rust","type":"document","metadata":{"molecule_user_id":"rust-user","rust-case":"rust-ticket"},"last_error":{"code":"document_glare","reason":"Image unreadable"}}}}"#;
    let headers = signed(key.as_bytes(), payload, now);
    let event = provider.process_webhook_at(&headers, payload, now).unwrap();
    assert_eq!(event.kind, EventKind::RequiresInput);
    assert_eq!(event.user_id.as_deref(), Some("rust-user"));
    assert_eq!(event.verification_type, Some(VerificationType::Document));
    assert_eq!(event.last_error_reason.as_deref(), Some("Image unreadable"));
    assert_eq!(event.raw.as_ref().unwrap()["id"], "evt_rust");
    assert_eq!(
        provider
            .process_webhook_at(&headers, payload, now + 31)
            .err(),
        Some(KycError::ExpiredSignature)
    );
    let mut altered = payload.to_vec();
    altered.push(b' ');
    assert_eq!(
        provider.process_webhook_at(&headers, &altered, now).err(),
        Some(KycError::InvalidSignature)
    );
    let unexpected = br#"{"type":"unrecognized","data":{"object":{"id":"vs_rust"}}}"#;
    let unexpected_headers = signed(key.as_bytes(), unexpected, now);
    assert_eq!(
        provider
            .process_webhook_at(&unexpected_headers, unexpected, now)
            .err(),
        Some(KycError::UnsupportedEvent)
    );
    let malformed = b"rust-invalid-json";
    let malformed_headers = signed(key.as_bytes(), malformed, now);
    assert_eq!(
        provider
            .process_webhook_at(&malformed_headers, malformed, now)
            .err(),
        Some(KycError::InvalidEvent)
    );
}

#[tokio::test]
#[ignore = "requires a Stripe Identity-enabled test key and creates one canceled sandbox session"]
async fn stripe_identity_live_creates_reads_and_cancels_one_isolated_session() {
    let key =
        std::env::var("STRIPE_SECRET_KEY").expect("Stripe test credential must be configured");
    assert!(
        key.starts_with("sk_test_") || key.starts_with("rk_test_"),
        "Stripe live verification requires a test-mode key"
    );
    let provider = StripeIdentity::new(
        Some(SecretValue::new(key)),
        None,
        StripeIdentityConfig::default(),
    )
    .unwrap();
    let id = format!("rust-{}", Uuid::new_v4().simple());
    let session = provider
        .create_session(&CreateSession {
            user_id: id.clone(),
            kind: VerificationType::Document,
            return_url: None,
            metadata: BTreeMap::from([("rust-conformance".to_owned(), id)]),
        })
        .await
        .unwrap();
    let initial = provider.get_status(&session.session_id).await;
    let result = provider.cancel_session(&session.session_id).await;
    let final_status = provider.get_status(&session.session_id).await;
    assert!(matches!(
        initial.unwrap().status,
        Status::Pending | Status::RequiresInput
    ));
    assert_eq!(result.unwrap().status, Status::Canceled);
    assert_eq!(final_status.unwrap().status, Status::Canceled);
}
