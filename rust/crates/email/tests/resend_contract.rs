use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use molecule_api::{
    bond::Registry,
    email::{Address, EMAILS, EmailError, Message},
};
use molecule_api_email::{Resend, ResendOptions};
use serde_json::{Value, json};
use tokio::net::TcpListener;

async fn reply(
    State(calls): State<Arc<AtomicUsize>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    calls.fetch_add(1, Ordering::Relaxed);
    assert!(
        headers
            .get(header::AUTHORIZATION)
            .is_some_and(|value| value == "Bearer rust-resend-fixture")
    );
    match body["subject"].as_str() {
        Some("rust-resend-rejected") => (
            StatusCode::FORBIDDEN,
            Json(json!({"name":"validation_error","message":"rust-response-not-for-caller"})),
        )
            .into_response(),
        Some("rust-resend-empty") => StatusCode::ACCEPTED.into_response(),
        Some("rust-resend-redirect") => (
            StatusCode::TEMPORARY_REDIRECT,
            [(header::LOCATION, "/redirection")],
        )
            .into_response(),
        _ => {
            assert_eq!(body["from"], "Rust sender <rust-default@example.test>");
            assert_eq!(
                body["to"],
                json!([
                    "\"Rust, Example\" <rust-primary@example.test>",
                    "rust-second@example.test"
                ])
            );
            assert_eq!(body["cc"], json!(["rust-cc@example.test"]));
            assert_eq!(body["bcc"], json!(["rust-safe@example.test"]));
            assert_eq!(body["reply_to"], "Rust replies <rust-reply@example.test>");
            assert_eq!(body["html"], "<p>Rust body</p>");
            assert!(body.get("text").is_none());
            assert_eq!(
                body["attachments"],
                json!([{
                    "content":"cnVzdA==","filename":"rust.pdf",
                    "content_type":"application/pdf","content_id":"rust-inline",
                }])
            );
            Json(json!({"id":"rust-resend-id"})).into_response()
        }
    }
}

async fn fixture() -> (String, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let count = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route("/emails", post(reply))
        .route("/redirection", post(reply))
        .with_state(count.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, count, server)
}

fn message(subject: &str) -> Message {
    serde_json::from_value(json!({
        "from":"",
        "subject":subject,
        "to":[{"name":"Rust,\r\nExample","address":"rust-primary@example.test"},"rust-second@example.test"],
        "cc":"rust-cc@example.test",
        "bcc":["rust-safe@example.test"],
        "replyTo":{"name":"Rust replies","address":"rust-reply@example.test"},
        "text":"",
        "html":"<p>Rust body</p>",
        "attachments":[{
            "filename":"rust.pdf","content":"cnVzdA==","encoding":"base64",
            "contentType":"application/pdf","cid":"rust-inline"
        }]
    })).unwrap()
}

#[tokio::test]
async fn resend_preserves_address_attachment_and_delivery_contract_without_leaking_errors() {
    let (base_url, count, server) = fixture().await;
    let options = ResendOptions {
        base_url,
        from: Some(Address::Named {
            name: Some("Rust sender".to_owned()),
            address: "rust-default@example.test".to_owned(),
        }),
        ..ResendOptions::default()
    };
    let registry = Registry::default();
    registry.bond(
        EMAILS,
        Arc::new(Resend::new("rust-resend-fixture", options).unwrap()),
    );
    let provider = registry.require(EMAILS).unwrap();
    let sent = provider
        .send_mail(message("rust-resend-send"))
        .await
        .unwrap();
    assert_eq!(
        sent.accepted,
        ["rust-primary@example.test", "rust-second@example.test"]
    );
    assert!(sent.rejected.is_empty());
    assert_eq!(sent.message_id.as_deref(), Some("rust-resend-id"));
    assert_eq!(sent.response.as_deref(), Some("200"));
    let since = provider
        .send_mail(message("rust-resend-empty"))
        .await
        .unwrap();
    assert!(since.message_id.is_none());
    assert_eq!(since.response.as_deref(), Some("202"));
    assert!(matches!(
        provider.send_mail(message("rust-resend-rejected")).await,
        Err(EmailError::AuthFailed)
    ));
    assert!(matches!(
        provider.send_mail(message("rust-resend-redirect")).await,
        Err(EmailError::SendFailed)
    ));
    assert!(matches!(
        provider.send_mail(message("rust-injection\r\ntest")).await,
        Err(EmailError::InvalidMessage)
    ));
    let mut invalid = message("rust-resend-invalid");
    invalid.reply_to = Some(Address::Plain(
        "rust-injection@example.test\r\nBcc: rust-other@example.test".to_owned(),
    ));
    assert!(matches!(
        provider.send_mail(invalid).await,
        Err(EmailError::InvalidMessage)
    ));
    assert_eq!(count.load(Ordering::Relaxed), 4);
    server.abort();
}

#[tokio::test]
async fn resend_fails_closed_without_credentials_sender_or_secure_endpoint() {
    let (base_url, count, server) = fixture().await;
    assert!(matches!(
        Resend::new("", ResendOptions::default()),
        Err(EmailError::InvalidConfig)
    ));
    assert!(matches!(
        Resend::new(
            "rust-resend-fixture",
            ResendOptions {
                base_url: "http://example.test/".to_owned(),
                ..ResendOptions::default()
            }
        ),
        Err(EmailError::InvalidConfig)
    ));
    let provider = Resend::new(
        "rust-resend-fixture",
        ResendOptions {
            base_url,
            ..ResendOptions::default()
        },
    )
    .unwrap();
    use molecule_api::email::EmailTransport;
    assert!(matches!(
        provider.send_mail(message("rust-resend-missing")).await,
        Err(EmailError::InvalidConfig)
    ));
    assert_eq!(count.load(Ordering::Relaxed), 0);
    server.abort();
}
