use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Path, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use hmac::{Hmac, Mac};
use molecule_api::{
    bond::Registry,
    esign::{
        self, Document, ESIGN, EsignProvider, NewRequest, Prefill, RequestStatus, Signer,
        SignerStatus, WebhookKind,
    },
    http::HttpError,
    secrets::Definitions,
};
use molecule_api_esign_hellosign::{DEFAULT_ENDPOINT, HelloSign, HelloSignConfig};
use serde_json::{Value, json};
use sha2::Sha256;

const KEY: &str = "rust-hellosign-fixture";
const SIGNED: &str = "rust-completed-request";
const PENDING: &str = "rust-pending-request";
type Capture = Arc<Mutex<Vec<(&'static str, Value)>>>;

#[tokio::test]
async fn hellosign_sends_all_document_forms_and_reads_normalized_states() {
    let fixture = Fixture::new().await;
    let registry = Registry::default();
    assert!(registry.get(ESIGN).is_none());
    assert_eq!(
        esign::get_signature_request(&registry, SIGNED).await.err(),
        Some(HttpError::InvalidConfiguration)
    );
    registry.bond(ESIGN, Arc::new(fixture.provider()));
    let provider = registry.get(ESIGN).unwrap();

    let url = input(Document::Url {
        url: "https://example.test/rust-document.pdf".to_owned(),
        filename: None,
    });
    let url_request = esign::create_signature_request(&registry, url)
        .await
        .unwrap();
    assert_eq!(url_request.id, PENDING);
    assert_eq!(url_request.status, RequestStatus::AwaitingSignatures);
    let file = input(Document::Bytes(b"%PDF-1.7 rust-fixture".to_vec()));
    assert_eq!(
        provider.create_signature_request(file).await.unwrap().id,
        PENDING
    );
    let template = input(Document::Template {
        template_id: "rust-template".to_owned(),
        prefill: Some(BTreeMap::from([(
            "rust-label".to_owned(),
            Prefill::Text("Rust contract".to_owned()),
        )])),
    });
    assert_eq!(
        provider
            .create_signature_request(template)
            .await
            .unwrap()
            .id,
        PENDING
    );

    let observed = fixture.requests.lock().unwrap().clone();
    assert_eq!(observed[0].0, "url");
    assert_eq!(
        observed[0].1["file_url"],
        json!(["https://example.test/rust-document.pdf"])
    );
    assert_eq!(
        observed[0].1["signers"][0]["email_address"],
        "rust-signer@example.test"
    );
    assert_eq!(observed[1].0, "multipart");
    let mime = observed[1].1.as_str().unwrap();
    assert!(mime.contains(r#"name="signers[0][email_address]""#));
    assert!(mime.contains(r#"name="file[0]"; filename="document.pdf""#));
    assert!(mime.contains("%PDF-1.7 rust-fixture"));
    assert_eq!(observed[2].0, "template");
    assert_eq!(observed[2].1["template_ids"], json!(["rust-template"]));
    assert_eq!(observed[2].1["signers"][0]["role"], "Signer 1");
    assert_eq!(
        observed[2].1["custom_fields"],
        json!([{"name":"rust-label","value":"Rust contract"}])
    );

    let signed = esign::get_signature_request(&registry, SIGNED)
        .await
        .unwrap();
    assert_eq!(signed.status, RequestStatus::Signed);
    assert_eq!(signed.signers.len(), 2);
    assert_eq!(signed.signed_at, signed.signers[1].signed_at);
    assert_eq!(
        esign::get_signed_document(&registry, SIGNED).await.unwrap(),
        b"%PDF-1.7 rust-verified"
    );
    esign::cancel_signature_request(&registry, PENDING)
        .await
        .unwrap();
    let error = provider
        .get_signature_request("rust-unknown")
        .await
        .err()
        .unwrap();
    assert_eq!(error, HttpError::Rejected(404));
    assert!(!error.to_string().contains("rust-fixture-vendor-detail"));
    let unsafe_url = input(Document::Url {
        url: "http://127.0.0.1/rust-local".to_owned(),
        filename: None,
    });
    assert_eq!(
        provider.create_signature_request(unsafe_url).await.err(),
        Some(HttpError::InvalidRequest)
    );
}

#[tokio::test]
async fn hellosign_checks_callback_signatures_and_authoritative_signer_identity() {
    let fixture = Fixture::new().await;
    let registry = Registry::default();
    registry.bond(ESIGN, Arc::new(fixture.provider()));
    let provider = registry.get(ESIGN).unwrap();
    let headers = HeaderMap::new();
    let valid = callback(
        "signature_request_signed",
        SIGNED,
        Some("rust-signature-second"),
    );
    let form = json!({"json":valid.to_string()});
    let event = esign::process_webhook(&registry, &headers, form)
        .await
        .unwrap();
    assert_eq!(event.kind, WebhookKind::SignatureRequestSigned);
    assert_eq!(
        event.signer_email.as_deref(),
        Some("rust-second@example.test")
    );
    assert_eq!(event.signature_request_id, SIGNED);
    assert_eq!(event.raw, valid);
    let completed = provider
        .process_webhook(
            &headers,
            callback("signature_request_all_signed", SIGNED, None),
        )
        .await
        .unwrap();
    assert_eq!(completed.kind, WebhookKind::SignatureRequestAllSigned);

    let inconsistent = callback("signature_request_all_signed", PENDING, None);
    assert_eq!(
        provider.process_webhook(&headers, inconsistent).await.err(),
        Some(HttpError::InvalidResponse)
    );
    let absent = callback(
        "signature_request_signed",
        SIGNED,
        Some("rust-unrecognized-signer"),
    );
    assert_eq!(
        provider.process_webhook(&headers, absent).await.err(),
        Some(HttpError::InvalidResponse)
    );

    let mut invalid = callback("signature_request_signed", SIGNED, None);
    invalid["event"]["event_hash"] = "invalid-digest".into();
    let network_requests = fixture.requests.lock().unwrap().len();
    assert_eq!(
        provider.process_webhook(&headers, invalid).await.err(),
        Some(HttpError::Rejected(401))
    );
    assert_eq!(fixture.requests.lock().unwrap().len(), network_requests);
}

fn input(document: Document) -> NewRequest {
    NewRequest {
        title: "Rust test signing".to_owned(),
        signers: vec![Signer {
            name: "Rust Signer".to_owned(),
            email: "rust-signer@example.test".to_owned(),
            role: None,
        }],
        document,
        ccs: Some(vec!["rust-copy@example.test".to_owned()]),
        message: Some("Rust signing invitation".to_owned()),
    }
}

fn callback(kind: &str, id: &str, related: Option<&str>) -> Value {
    let time = "1790000000";
    let mut hmac = Hmac::<Sha256>::new_from_slice(KEY.as_bytes()).unwrap();
    hmac.update(time.as_bytes());
    hmac.update(kind.as_bytes());
    json!({
        "event":{"event_type":kind,"event_time":time,"event_hash":hex::encode(hmac.finalize().into_bytes()),
                  "event_metadata":{"related_signature_id": related}},
        "signature_request":{"signature_request_id":id,"signatures":[{"signer_email_address":"rust-nonauthoritative@example.test"}]},
    })
}

struct Fixture {
    base: String,
    requests: Capture,
    task: tokio::task::JoinHandle<()>,
}

impl Fixture {
    async fn new() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v3", listener.local_addr().unwrap());
        let requests = Capture::default();
        let router = Router::new()
            .route("/v3/signature_request/send", post(create))
            .route("/v3/signature_request/send_with_template", post(template))
            .route("/v3/signature_request/{id}", get(read))
            .route("/v3/signature_request/cancel/{id}", post(cancel))
            .route("/v3/signature_request/files/{id}", get(document))
            .with_state(requests.clone());
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self {
            base,
            requests,
            task,
        }
    }

    fn provider(&self) -> HelloSign {
        HelloSign::new(
            KEY,
            HelloSignConfig {
                endpoint: self.base.clone(),
                timeout: Duration::from_secs(3),
            },
        )
        .unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn authorize(headers: &HeaderMap) {
    let expected = format!("Basic {}", STANDARD.encode(format!("{KEY}:")));
    let received = headers
        .get(header::AUTHORIZATION)
        .and_then(|header| header.to_str().ok());
    assert!(received == Some(expected.as_str()));
}

fn raw(id: &str) -> Value {
    if id == SIGNED {
        json!({"signature_request":{
            "signature_request_id":id,"is_complete":true,
            "signatures":[
                {"signature_id":"rust-signature-first","signer_name":"Rust First","signer_email_address":"rust-first@example.test","status_code":"signed","signed_at":1790000001},
                {"signature_id":"rust-signature-second","signer_name":"Rust Second","signer_email_address":"rust-second@example.test","status_code":"signed","signed_at":1790000003},
            ],
        }})
    } else {
        json!({"signature_request":{"signature_request_id":id,"signatures":[]}})
    }
}

async fn create(State(capture): State<Capture>, request: Request) -> Json<Value> {
    authorize(request.headers());
    let content_type = request.headers()[header::CONTENT_TYPE]
        .to_str()
        .unwrap()
        .to_owned();
    let bytes = to_bytes(request.into_body(), 256 * 1024).await.unwrap();
    let (name, payload) = if content_type.starts_with("multipart/") {
        (
            "multipart",
            Value::String(String::from_utf8(bytes.to_vec()).unwrap()),
        )
    } else {
        ("url", serde_json::from_slice(&bytes).unwrap())
    };
    capture.lock().unwrap().push((name, payload));
    Json(raw(PENDING))
}

async fn template(
    State(capture): State<Capture>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    authorize(&headers);
    capture.lock().unwrap().push(("template", body));
    Json(raw(PENDING))
}

async fn read(
    State(capture): State<Capture>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    authorize(&headers);
    capture
        .lock()
        .unwrap()
        .push(("read", Value::String(id.clone())));
    if id == SIGNED || id == PENDING {
        Json(raw(&id)).into_response()
    } else {
        (StatusCode::NOT_FOUND, "rust-fixture-vendor-detail").into_response()
    }
}

async fn cancel(headers: HeaderMap, Path(id): Path<String>) -> StatusCode {
    authorize(&headers);
    assert_eq!(id, PENDING);
    StatusCode::NO_CONTENT
}

async fn document(headers: HeaderMap, Path(id): Path<String>) -> Response {
    authorize(&headers);
    assert_eq!(id, SIGNED);
    (
        [(header::CONTENT_TYPE, "application/pdf")],
        "%PDF-1.7 rust-verified",
    )
        .into_response()
}

#[tokio::test]
async fn hellosign_handles_callback_test_all_event_types_prefill_types_and_registers_secrets() {
    assert_eq!(DEFAULT_ENDPOINT, "https://api.hellosign.com/v3");

    let definitions = Definitions::default();
    HelloSign::register_secrets(&definitions);
    assert!(definitions.get("HELLOSIGN_API_KEY").is_some());
    assert!(definitions.get("HELLOSIGN_API_KEY").unwrap().required);

    assert_eq!(
        HelloSign::new("", HelloSignConfig::default()).err(),
        Some(HttpError::InvalidConfiguration)
    );
    assert_eq!(
        HelloSign::new("bad:key", HelloSignConfig::default()).err(),
        Some(HttpError::InvalidConfiguration)
    );
    assert_eq!(
        HelloSign::new(
            KEY,
            HelloSignConfig {
                endpoint: "http://example.com/v3".into(),
                ..HelloSignConfig::default()
            }
        )
        .err(),
        Some(HttpError::InvalidConfiguration)
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v3", listener.local_addr().unwrap());
    let captured = Capture::default();
    let app = Router::new()
        .route("/v3/signature_request/send_with_template", post(template))
        .route("/v3/signature_request/{id}", get(read_states))
        .with_state(captured.clone());
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = HelloSign::new(
        KEY,
        HelloSignConfig {
            endpoint: base,
            timeout: Duration::from_secs(3),
        },
    )
    .unwrap();
    let headers = HeaderMap::new();

    // Template prefill supports number, bool, and text values and preserves explicit signer role.
    let mut prefill = BTreeMap::new();
    prefill.insert(
        "salary".to_owned(),
        Prefill::Number(serde_json::Number::from(100_000)),
    );
    prefill.insert("full_time".to_owned(), Prefill::Boolean(true));
    prefill.insert("manager".to_owned(), Prefill::Text("Carol".to_owned()));
    let mut req = input(Document::Template {
        template_id: "tpl_onboarding".to_owned(),
        prefill: Some(prefill),
    });
    req.signers[0].role = Some("Employee".to_owned());
    provider.create_signature_request(req).await.unwrap();
    let sent = captured.lock().unwrap()[0].1.clone();
    assert_eq!(sent["signers"][0]["role"], "Employee");
    assert_eq!(
        sent["custom_fields"],
        json!([
            {"name": "full_time", "value": true},
            {"name": "manager", "value": "Carol"},
            {"name": "salary", "value": 100000},
        ])
    );

    // State mapping covers declined (including on_hold signer), cancelled (has_error/is_canceled), and expired.
    let declined = provider
        .get_signature_request("sig_declined")
        .await
        .unwrap();
    assert_eq!(declined.status, RequestStatus::Declined);
    assert_eq!(declined.signers[0].status, SignerStatus::Declined);
    assert_eq!(
        provider
            .get_signature_request("sig_cancelled")
            .await
            .unwrap()
            .status,
        RequestStatus::Cancelled
    );
    assert_eq!(
        provider
            .get_signature_request("sig_expired")
            .await
            .unwrap()
            .status,
        RequestStatus::Expired
    );

    // callback_test without signature_request succeeds after HMAC verification without upstream fetch.
    let reads_before = captured.lock().unwrap().len();
    let time = "1790000010";
    let mut hmac = Hmac::<Sha256>::new_from_slice(KEY.as_bytes()).unwrap();
    hmac.update(time.as_bytes());
    hmac.update(b"callback_test");
    let test_event = json!({
        "event": {
            "event_type": "callback_test",
            "event_time": time,
            "event_hash": hex::encode(hmac.finalize().into_bytes()),
        }
    });
    let parsed_test = provider
        .process_webhook(&headers, json!({"json": test_event.to_string()}))
        .await
        .unwrap();
    assert_eq!(parsed_test.kind, WebhookKind::Unknown);
    assert_eq!(parsed_test.signature_request_id, "");
    assert_eq!(parsed_test.signer_email, None);
    assert_eq!(captured.lock().unwrap().len(), reads_before);

    // All remaining webhook event types normalize cleanly against canonical state.
    for (raw_type, id, expected) in [
        (
            "signature_request_declined",
            "sig_declined",
            WebhookKind::SignatureRequestDeclined,
        ),
        (
            "signature_request_canceled",
            "sig_cancelled",
            WebhookKind::SignatureRequestCancelled,
        ),
        (
            "signature_request_cancelled",
            "sig_cancelled",
            WebhookKind::SignatureRequestCancelled,
        ),
        (
            "signature_request_expired",
            "sig_expired",
            WebhookKind::SignatureRequestExpired,
        ),
    ] {
        let ev = provider
            .process_webhook(&headers, callback(raw_type, id, None))
            .await
            .unwrap();
        assert_eq!(ev.kind, expected);
        assert_eq!(ev.signature_request_id, id);
    }

    // Malformed payloads rejected cleanly before hitting upstream.
    assert_eq!(
        provider
            .process_webhook(&headers, json!({"json": "null"}))
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );
    assert_eq!(
        provider
            .process_webhook(&headers, Value::String("not-an-object".into()))
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );
    assert_eq!(
        provider
            .process_webhook(
                &headers,
                json!({
                    "event": {"event_time": "1790000010", "event_type": "signature_request_signed", "event_hash": ""},
                    "signature_request": {"signature_request_id": "sig_declined"}
                })
            )
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );

    task.abort();
}

async fn read_states(headers: HeaderMap, Path(id): Path<String>) -> Response {
    authorize(&headers);
    let body = match id.as_str() {
        "sig_declined" => json!({
            "signature_request": {
                "signature_request_id": id,
                "is_declined": true,
                "signatures": [
                    {
                        "signature_id": "s1",
                        "signer_name": "Alice",
                        "signer_email_address": "alice@example.test",
                        "status_code": "on_hold"
                    }
                ]
            }
        }),
        "sig_cancelled" => json!({
            "signature_request": {
                "signature_request_id": id,
                "has_error": true,
                "signatures": []
            }
        }),
        "sig_expired" => json!({
            "signature_request": {
                "signature_request_id": id,
                "is_expired": true,
                "signatures": []
            }
        }),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    Json(body).into_response()
}
