use std::sync::Arc;

use axum::{Json, Router, body::to_bytes, extract::Request, http::header, routing::post};
use chrono::Utc;
use hmac::{Hmac, Mac};
use molecule_api::{
    bond::Registry,
    email::EMAILS,
    email_inbound::{
        EMAILS_INBOUND, Header, InboundEmailProvider, InboundError, Payload, Reply, provider,
    },
    secrets::SecretValue,
};
use molecule_api_email::{Mailgun, MailgunOptions};
use molecule_api_email_inbound_mailgun::MailgunInbound;
use serde_json::json;
use sha2::Sha256;
use tokio::net::TcpListener;

fn signed(secret: &str, timestamp: i64, fields: &[(&str, &str)]) -> Vec<u8> {
    let timestamp = timestamp.to_string();
    let token = "rust-fixture-delivery-token";
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(timestamp.as_bytes());
    mac.update(token.as_bytes());
    let signature = hex::encode(mac.finalize().into_bytes());
    let mut form = url::form_urlencoded::Serializer::new(String::new());
    form.extend_pairs(fields.iter().copied())
        .append_pair("timestamp", &timestamp)
        .append_pair("token", token)
        .append_pair("signature", &signature);
    form.finish().into_bytes()
}

#[tokio::test]
async fn mailgun_inbound_verifies_and_normalizes_headers_attachments_and_thread_ids() {
    let bonds = Arc::new(Registry::default());
    let key = "rust-synthetic-mailgun-signing";
    let mail = Arc::new(MailgunInbound::new(
        Some(SecretValue::new(key)),
        Some(300),
        bonds.clone(),
    ));
    bonds.bond(EMAILS_INBOUND, mail);
    let mail = provider(&bonds).unwrap();
    let headers = http::HeaderMap::new();
    let fields = [
        ("From", "Rust Sender <sender@example.invalid>"),
        (
            "To",
            "\"Rust Team, Support\" <support@example.invalid>, ops@example.invalid",
        ),
        ("Cc", "review@example.invalid"),
        ("Subject", "Rust signed fixture"),
        ("Message-Id", "<rust-thread@example.invalid>"),
        ("In-Reply-To", "<rust-prior@example.invalid>"),
        (
            "References",
            "<rust-base@example.invalid> <rust-prior@example.invalid>",
        ),
        (
            "message-headers",
            r#"[["Received","rust-hop-one"],["Received","rust-hop-two"],["Date","Thu, 12 Feb 2026 10:00:00 +0000"]]"#,
        ),
        ("body-plain", "rust text content"),
        ("body-html", "<p>rust html content</p>"),
        ("attachment-count", "18446744073709551615"),
        (
            "attachment-1",
            r#"{"name":"rust-note.txt","content-type":"text/plain","size":3,"content":"cnN0","content-id":"rust-inline"}"#,
        ),
        ("attachment-2", "invalid-json"),
    ];
    let timestamp = Utc::now().timestamp();
    let raw = signed(key, timestamp, &fields);
    assert!(mail.verify_signature(&headers, &raw).await.unwrap());
    let result = mail.receive(&headers, &raw).await.unwrap();
    assert_eq!(result.id, "rust-thread@example.invalid");
    assert_eq!(
        result.in_reply_to.as_deref(),
        Some("rust-prior@example.invalid")
    );
    assert_eq!(result.references.unwrap().len(), 2);
    assert_eq!(
        result.to,
        [
            "\"Rust Team, Support\" <support@example.invalid>",
            "ops@example.invalid"
        ]
    );
    assert_eq!(result.received_at.timestamp(), timestamp);
    assert!(matches!(&result.headers["received"], Header::Multiple(values) if values.len()==2));
    let attachments = result.attachments.unwrap();
    assert_eq!(attachments.len(), 1);
    assert_eq!(attachments[0].content_base64, "cnN0");
    assert_eq!(attachments[0].content_id.as_deref(), Some("rust-inline"));

    let stale = signed(key, timestamp - 301, &fields);
    assert_eq!(
        mail.receive(&headers, &stale).await.unwrap_err(),
        InboundError::InvalidSignature
    );
    let forged = signed("rust-incorrect-signing-key", timestamp, &fields);
    assert!(!mail.verify_signature(&headers, &forged).await.unwrap());
    let mut duplicated = raw.clone();
    duplicated.extend_from_slice(b"&timestamp=0");
    assert!(!mail.verify_signature(&headers, &duplicated).await.unwrap());
}

#[tokio::test]
async fn mailgun_inbound_fallback_id_survives_webhook_retries() {
    let mail = MailgunInbound::new(None, None, Arc::new(Registry::default()));
    let headers = http::HeaderMap::new();
    let mut data = json!({
        "from":"rust-sender@example.invalid",
        "recipient":"rust-recipient@example.invalid",
        "subject":"rust fallback",
        "message-headers":r#"[["Date","Thu, 12 Feb 2026 10:00:00 +0000"]]"#,
        "timestamp":100,
    })
    .as_object()
    .unwrap()
    .clone();
    let first = mail
        .parse_webhook(&headers, Payload::Fields(&data))
        .await
        .unwrap();
    data.insert("timestamp".to_owned(), json!(200));
    let retry = mail
        .parse_webhook(&headers, Payload::Fields(&data))
        .await
        .unwrap();
    assert_eq!(first.id, retry.id);
    assert!(first.id.starts_with("mailgun-"));
    assert_eq!(first.id.len(), 40);
    assert_ne!(first.received_at, retry.received_at);
    assert_eq!(
        mail.verify_signature(&headers, &[]).await.unwrap_err(),
        InboundError::NotConfigured
    );
}

#[tokio::test]
async fn inbound_mailgun_reply_reuses_mailgun_mime_and_retains_threading_headers() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let fixture = tokio::spawn(async move {
        let route = post(|request: Request| async move {
            assert_eq!(
                request.headers()[header::AUTHORIZATION],
                "Basic YXBpOnJ1c3Qtc3ludGhldGljLW91dGJvdW5k"
            );
            let body = to_bytes(request.into_body(), 16_384).await.unwrap();
            let mime = std::str::from_utf8(&body).unwrap().to_ascii_lowercase();
            assert!(mime.contains("in-reply-to: <rust-current@example.invalid>"));
            assert!(mime.contains(
                "references: <rust-original@example.invalid> <rust-current@example.invalid>"
            ));
            assert!(mime.contains("x-rust-thread: rust-fixture"));
            assert!(mime.contains("subject: re: rust thread"));
            assert!(mime.contains("rust reply content"));
            Json(json!({"id":"rust-reply@example.invalid","message":"rust-fixture accepted"}))
        });
        axum::serve(
            listener,
            Router::new().route("/v3/sandbox-rust.mailgun.org/messages.mime", route),
        )
        .await
        .unwrap();
    });
    let registry = Arc::new(Registry::default());
    let mut options = MailgunOptions::new("sandbox-rust.mailgun.org");
    options.base_url = format!("http://{address}");
    let delivery = Mailgun::new("rust-synthetic-outbound", options).unwrap();
    registry.bond(EMAILS, Arc::new(delivery));
    let mail = MailgunInbound::new(None, None, registry);
    let fields = json!({
        "From":"rust-sender@example.invalid","To":"rust-inbound@example.invalid","Subject":"Rust thread",
        "Message-Id":"<rust-current@example.invalid>","References":"<rust-original@example.invalid>"
    });
    let original = mail
        .parse_webhook(
            &http::HeaderMap::new(),
            Payload::Fields(fields.as_object().unwrap()),
        )
        .await
        .unwrap();
    let reply = mail
        .reply_to(
            &original,
            Reply {
                text_body: Some("Rust reply content".to_owned()),
                headers: Some([("X-Rust-Thread".to_owned(), "rust-fixture".to_owned())].into()),
                ..Reply::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(reply.id, "rust-reply@example.invalid");
    fixture.abort();
}

#[tokio::test]
#[ignore = "uses one configured Mailgun key in an isolated signing verification; sends no email"]
async fn mailgun_inbound_checks_a_synthetic_signature_with_configured_key() {
    let key = ["MAILGUN_SIGNING_KEY", "MAILGUN_API_KEY"]
        .into_iter()
        .find_map(|slot| std::env::var(slot).ok().filter(|secret| !secret.is_empty()))
        .expect("configure the Mailgun signing credential");
    let payload = signed(
        &key,
        Utc::now().timestamp(),
        &[("Subject", "rust-synthetic signing verification")],
    );
    let provider = MailgunInbound::from_environment(Arc::new(Registry::default()));
    assert!(
        provider
            .verify_signature(&http::HeaderMap::new(), &payload)
            .await
            .unwrap()
    );
    assert!(
        provider
            .receive(&http::HeaderMap::new(), &payload)
            .await
            .is_ok()
    );
}
