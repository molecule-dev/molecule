use std::{
    path::PathBuf,
    process::Command,
    sync::{Arc, Mutex},
};

use axum::{Json, Router, body::to_bytes, extract::Request, http::header, routing::post};
use chrono::Utc;
use hmac::{Hmac, Mac};
use molecule_api::{
    bond::Registry,
    email::{EMAILS, EmailTransport, Message, SendFuture, SendResult},
    email_inbound::{
        Header, InboundEmail, InboundEmailClient, InboundEmailClientError, InboundEmailProvider,
        InboundError, Payload, Reply,
    },
    secrets::SecretValue,
};
use molecule_api_email::{Mailgun, MailgunOptions};
use molecule_api_email_inbound_mailgun::MailgunInbound;
use serde_json::{Value, json};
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
    let bonds = Registry::default();
    let mail = InboundEmailClient::new(&bonds);
    assert!(!mail.has_provider());
    let key = "rust-synthetic-mailgun-signing";
    mail.set_provider(Arc::new(MailgunInbound::new(
        Some(SecretValue::new(key)),
        Some(300),
        Arc::new(Registry::default()),
    )))
    .unwrap();
    assert!(mail.has_provider());
    assert!(bonds.validate_bonds().is_ok());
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
    assert!(matches!(
        mail.receive(&headers, &stale).await.unwrap_err(),
        InboundEmailClientError::Provider(InboundError::InvalidSignature)
    ));
    let forged = signed("rust-incorrect-signing-key", timestamp, &fields);
    assert!(!mail.verify_signature(&headers, &forged).await.unwrap());
    let mut duplicated = raw.clone();
    duplicated.extend_from_slice(b"&timestamp=0");
    assert!(!mail.verify_signature(&headers, &duplicated).await.unwrap());
}

struct ReceiveOnly;

#[async_trait::async_trait]
impl InboundEmailProvider for ReceiveOnly {
    async fn parse_webhook(
        &self,
        _: &http::HeaderMap,
        _: Payload<'_>,
    ) -> Result<InboundEmail, InboundError> {
        Err(InboundError::InvalidPayload)
    }

    async fn verify_signature(&self, _: &http::HeaderMap, _: &[u8]) -> Result<bool, InboundError> {
        Ok(false)
    }
}

#[tokio::test]
async fn inbound_registry_checks_provider_scope_and_refuses_unsupported_replies() {
    let application = Registry::default();
    let client = InboundEmailClient::new(&application);
    let other_application = Registry::default();
    let other = InboundEmailClient::new(&other_application);
    let missing = client.supports_reply().unwrap_err();
    assert!(matches!(
        missing,
        InboundEmailClientError::NotConfigured { .. }
    ));
    assert_eq!(
        missing.to_string(),
        "Inbound-emails provider not configured. Bond one first using bond('emails-inbound', provider)."
    );
    assert_eq!(
        application.validate_bonds().unwrap_err().missing,
        ["emails-inbound"]
    );
    let provider: Arc<dyn InboundEmailProvider> = Arc::new(ReceiveOnly);
    client.set_provider(provider.clone()).unwrap();
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &provider));
    assert!(client.has_provider());
    assert!(!other.has_provider());
    assert!(!client.supports_reply().unwrap());
    assert!(matches!(
        client
            .receive(&http::HeaderMap::new(), b"rust-fixture")
            .await,
        Err(InboundEmailClientError::Provider(
            InboundError::InvalidSignature
        ))
    ));

    let original: InboundEmail = serde_json::from_value(json!({
        "id":"rust-inbound", "from":"sender@example.invalid", "to":["inbox@example.invalid"],
        "subject":"Rust fixture", "headers":{}, "receivedAt":"2026-12-09T00:00:00.000Z"
    }))
    .unwrap();
    let error = client
        .reply_to(&original, Reply::default())
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        InboundEmailClientError::ReplyNotSupported(_)
    ));
    assert_eq!(
        error.to_string(),
        "Bonded inbound-emails provider does not support reply dispatch. Use the outbound @molecule/api-emails bond instead."
    );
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
    let incoming = Registry::default();
    let mail = InboundEmailClient::new(&incoming);
    mail.set_provider(Arc::new(MailgunInbound::new(None, None, registry)))
        .unwrap();
    assert!(mail.supports_reply().unwrap());
    let fields = json!({
        "From":"rust-sender@example.invalid","To":"rust-inbound@example.invalid","Subject":"Rust thread",
        "Message-Id":"<rust-current@example.invalid>","References":"<rust-original@example.invalid>"
    });
    let original = mail
        .parse_webhook_payload(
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
    let application = Registry::default();
    let provider = InboundEmailClient::new(&application);
    provider
        .set_provider(Arc::new(MailgunInbound::from_environment(Arc::new(
            Registry::default(),
        ))))
        .unwrap();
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

#[derive(Default)]
struct CapturedReply(Mutex<Option<Value>>);

impl EmailTransport for CapturedReply {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        self.send_mail_with_headers(message, http::HeaderMap::new())
    }

    fn send_mail_with_headers(&self, message: Message, headers: http::HeaderMap) -> SendFuture<'_> {
        let mut sent = serde_json::to_value(&message).unwrap();
        if !headers.is_empty() {
            sent["headers"] = Value::Object(
                headers
                    .iter()
                    .map(|(name, value)| (name.as_str().to_owned(), json!(value.to_str().unwrap())))
                    .collect(),
            );
        }
        *self.0.lock().unwrap() = Some(sent);
        Box::pin(async move {
            Ok(SendResult {
                accepted: vec![message.to.as_slice()[0].as_str().to_owned()],
                rejected: vec![],
                message_id: (message.subject != "rust-no-thread")
                    .then(|| "rust-reference-reply".to_owned()),
                response: None,
            })
        })
    }
}

#[tokio::test]
#[ignore = "requires the pinned published Mailgun inbound fixture"]
async fn mailgun_inbound_matches_published_form_and_threaded_reply_contract() {
    let fixture =
        PathBuf::from(std::env::var_os("MOLECULE_TEST_MAILGUN_INBOUND_JS_FIXTURE").unwrap());
    let now = Utc::now().timestamp();
    let key = "rust-reference-mailgun-signing";
    let values = [
        ("From", "rust-sender@example.invalid"),
        ("From", "rust-duplicate@example.invalid"),
        (
            "To",
            "\"Rust Inbox, Primary\" <rust-inbox@example.invalid>, rust-other@example.invalid",
        ),
        ("Cc", "rust-review@example.invalid"),
        ("Subject", "rust-primary"),
        ("Subject", "rust-shadow"),
        ("body-plain", "rust-plain"),
        ("body-html", "<p>rust-html</p>"),
        ("Message-Id", "<rust-message@example.invalid>"),
        ("In-Reply-To", "<rust-previous@example.invalid>"),
        (
            "References",
            "<rust-original@example.invalid> <rust-previous@example.invalid>",
        ),
        (
            "message-headers",
            r#"[["Received","rust-a"],["Received","rust-b"],["Date","Thu, 12 Feb 2026 10:00:00 +0000"]]"#,
        ),
        ("attachment-count", "4 files"),
        ("attachment-01", r#"{"name":"rust-leading-zero.txt"}"#),
        ("attachment-+1", r#"{"name":"rust-plus-index.txt"}"#),
        (
            "attachment-1",
            r#"{"name":"rust-inbound.txt","content":"cnVzdA==","size":4,"content-id":"rust-inline"}"#,
        ),
        ("attachment-2", "invalid JSON"),
        ("attachment-4", r#"{"content-type":"image/png"}"#),
    ];
    let valid = String::from_utf8(signed(key, now, &values)).unwrap();
    let fallback = json!({
        "sender":"rust-fallback@example.invalid",
        "recipient":["rust-inbox@example.invalid", "rust-other@example.invalid"],
        "subject":43.0,
        "body-plain":true,
        "body-html":{"text":"rust-form-object"},
        "timestamp":"\u{feff}+1770880000s",
        "message-headers":"invalid JSON"
    });
    let deliveries = [json!(valid), fallback];
    let signatures = [
        valid,
        String::from_utf8(signed("rust-forged-mailgun-signing", now, &values)).unwrap(),
        String::from_utf8(signed(key, now - 3600, &values)).unwrap(),
        "timestamp=invalid&token=rust-invalid".to_owned(),
    ];
    let reply_data = [
        json!({"textBody":"rust-reply","htmlBody":"<p>rust-reply</p>",
        "attachments":[{"name":"rust-response.txt","contentType":"text/plain","contentBase64":"cnVzdA==","contentId":"rust-response-inline"}],
        "headers":{"References":"<rust-override@example.invalid>","X-Rust-Thread":"rust-reference"}}),
        json!({"from":"rust-override@example.invalid","subject":"rust-no-thread",
            "attachments":[{"name":"rust-binary.txt","contentType":"application/octet-stream","contentBase64":" -_8\r\n"}]}),
    ];
    let input = json!({"deliveries":deliveries,"signatures":signatures});
    let reply_input = json!(reply_data).to_string();
    let reference = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("MAILGUN_API_KEY", key)
            .arg(fixture.join("reference.mjs"))
            .arg(input.to_string())
            .arg(reply_input)
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        reference.status.success(),
        "published inbound email fixture failed"
    );
    let expected: Value = serde_json::from_slice(&reference.stdout).unwrap();

    let bonds = Arc::new(Registry::default());
    let capture = Arc::new(CapturedReply::default());
    bonds.bond(EMAILS, capture.clone());
    let mail = MailgunInbound::new(Some(SecretValue::new(key)), None, bonds);
    let headers = http::HeaderMap::new();
    let mut native_messages = Vec::new();
    for delivery in &deliveries {
        let payload = match delivery {
            Value::String(form) => Payload::Raw(form.as_bytes()),
            Value::Object(fields) => Payload::Fields(fields),
            _ => unreachable!("fixture uses a raw form or object"),
        };
        native_messages.push(mail.parse_webhook(&headers, payload).await.unwrap());
    }
    let mut native_signatures = Vec::new();
    for body in &signatures {
        native_signatures.push(
            mail.verify_signature(&headers, body.as_bytes())
                .await
                .unwrap(),
        );
    }
    assert_eq!(native_signatures, [true, false, false, false]);
    assert_eq!(expected["signatures"], json!(native_signatures));
    assert_eq!(expected["messages"], json!(native_messages));
    assert_eq!(expected["supportsReply"], mail.supports_reply());
    for (index, data) in reply_data.into_iter().enumerate() {
        let result = mail
            .reply_to(
                &native_messages[index],
                serde_json::from_value(data).unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(expected["replies"][index]["result"], json!(result));
        assert_eq!(
            expected["replies"][index]["sent"],
            capture.0.lock().unwrap().take().unwrap()
        );
    }
}
