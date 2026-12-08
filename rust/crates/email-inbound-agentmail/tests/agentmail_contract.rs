use std::net::SocketAddr;

use axum::{Json, Router, extract::Path, http::StatusCode, routing::get};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::Utc;
use hmac::{Hmac, Mac};
use http::{HeaderMap, HeaderValue, header};
use molecule_api::{
    email_inbound::{Header, InboundEmailProvider, InboundError, Payload, Reply},
    secrets::SecretValue,
};
use molecule_api_email_inbound_agentmail::{AgentMailInbound, AgentMailOptions};
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::{net::TcpListener, task::JoinHandle};

const SIGNING_KEY: &[u8] = b"rust-agentmail-fixture-signing-only";
const INBOX: &str = "rust-fixture+inbox@example.invalid";
const MESSAGE: &str = "<rust-fixture/message@example.invalid>";
const ATTACHMENT: &str = "rust-fixture/attachment";
const FROM: &str = "Rust Fixture <rust-fixture-sender@example.invalid>";

fn sign(body: &[u8], timestamp: i64, aliases: bool) -> HeaderMap {
    let id = "rust-fixture-svix";
    let mut mac = Hmac::<Sha256>::new_from_slice(SIGNING_KEY).unwrap();
    mac.update(format!("{id}.{timestamp}.").as_bytes());
    mac.update(body);
    let signature = STANDARD.encode(mac.finalize().into_bytes());
    let (id_header, timestamp_header, signature_header) = if aliases {
        ("webhook-id", "webhook-timestamp", "webhook-signature")
    } else {
        ("svix-id", "svix-timestamp", "svix-signature")
    };
    let mut headers = HeaderMap::new();
    headers.insert(id_header, HeaderValue::from_static(id));
    headers.insert(timestamp_header, HeaderValue::from(timestamp));
    headers.insert(
        signature_header,
        format!("v2,ignored v1,invalid v1,{signature}")
            .parse()
            .unwrap(),
    );
    headers
}

fn configured_options() -> AgentMailOptions {
    AgentMailOptions {
        webhook_secret: Some(SecretValue::new(format!(
            "whsec_{}",
            STANDARD.encode(SIGNING_KEY)
        ))),
        ..AgentMailOptions::default()
    }
}

fn fixture_body() -> Value {
    json!({"event_type": "message.received", "event_id": "rust-fixture-event", "message": {
        "inbox_id": INBOX, "message_id": MESSAGE, "from_": [FROM], "to": INBOX,
        "cc": [" ", "  rust-fixture-cc@example.invalid  ", 12], "subject": "Rust synthetic thread",
        "in_reply_to": "<rust-prior@example.invalid>",
        "references": ["<rust-initial@example.invalid>", " <rust-prior@example.invalid> "],
        "timestamp": "2026-04-03T02:01:00+00:00",
        "headers": {"Received": "rust-upper", "received": ["rust-lower", 15], "X-Rust-Fixture": "rust-value"},
        "text": "rust fixture message"
    }})
}

#[tokio::test]
async fn agentmail_checks_raw_signature_freshness_and_inbox_scope() {
    let agent = AgentMailInbound::new(AgentMailOptions {
        inbox_id: Some(INBOX.to_owned()),
        ..configured_options()
    })
    .unwrap();
    let body = serde_json::to_vec(&fixture_body()).unwrap();
    let now = Utc::now().timestamp();
    let accepted = agent
        .receive(&sign(&body, now, false), &body)
        .await
        .unwrap();
    assert_eq!(accepted.id, MESSAGE);
    assert_eq!(
        accepted.message_id.as_deref(),
        Some("rust-fixture/message@example.invalid")
    );
    assert_eq!(accepted.from, FROM);
    assert_eq!(accepted.cc.unwrap(), ["rust-fixture-cc@example.invalid"]);
    assert_eq!(
        accepted.in_reply_to.as_deref(),
        Some("rust-prior@example.invalid")
    );
    assert_eq!(
        accepted.references.unwrap(),
        ["rust-initial@example.invalid", "rust-prior@example.invalid"]
    );
    assert_eq!(
        accepted.received_at.to_rfc3339(),
        "2026-04-03T02:01:00+00:00"
    );
    assert!(
        matches!(&accepted.headers["received"], Header::Multiple(values) if values == &["rust-upper", "rust-lower"])
    );
    assert!(
        agent
            .verify_signature(&sign(&body, now, true), &body)
            .await
            .unwrap()
    );
    let mut tampered = body.clone();
    tampered.push(b' ');
    assert_eq!(
        agent
            .receive(&sign(&body, now, false), &tampered)
            .await
            .unwrap_err(),
        InboundError::InvalidSignature
    );
    assert_eq!(
        agent
            .receive(&sign(&body, now - 301, false), &body)
            .await
            .unwrap_err(),
        InboundError::InvalidSignature
    );
    for changed in [
        ("event_type", json!("message.sent")),
        (
            "message",
            json!({"inbox_id": "rust-unrelated-inbox", "message_id": MESSAGE}),
        ),
    ] {
        let mut altered = fixture_body();
        altered[changed.0] = changed.1;
        let raw = serde_json::to_vec(&altered).unwrap();
        assert_eq!(
            agent
                .receive(&sign(&raw, now, false), &raw)
                .await
                .unwrap_err(),
            InboundError::InvalidPayload
        );
    }
    let unconfigured = AgentMailInbound::new(AgentMailOptions::default()).unwrap();
    assert_eq!(
        unconfigured
            .receive(&HeaderMap::new(), &body)
            .await
            .unwrap_err(),
        InboundError::NotConfigured
    );
}

struct Fixture {
    address: SocketAddr,
    task: JoinHandle<()>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn fixture() -> Fixture {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let api = Router::new()
        .route("/v0/inboxes/{inbox}/messages/{message}", get(|route, headers| async move {
            expect_agentmail_auth(route, headers);
            Json(json!({"inbox_id": "rust-wrong-inbox-in-upstream-payload", "message_id": "rust-wrong-id-in-upstream-payload", "text": "rust hydrated text", "html": "<p>rust hydrated HTML</p>", "attachments": [null, {"attachment_id":ATTACHMENT, "filename":"rust-img.png", "content_type":"image/png", "size":4,"content_id":"rust-fixture-inline"}]}))
        }))
        .route("/v0/inboxes/{inbox}/messages/{message}/attachments/{attachment}", get(move |Path((inbox, message, attachment)): Path<(String, String, String)>, headers| async move {
            expect_agentmail_auth(Path((inbox, message)), headers);
            assert_eq!(attachment, ATTACHMENT);
            Json(json!({"download_url": format!("http://{address}/rust-presigned-download?fixture=rust-synthetic")}))
        }))
        .route("/rust-presigned-download", get(|headers: HeaderMap| async move {
            assert!(!headers.contains_key(header::AUTHORIZATION));
            [0, 1, 2, 3]
        }))
        .route("/v0/inboxes/{inbox}/messages/{message}/reply", axum::routing::post(|route, headers, Json(payload): Json<Value>| async move {
            expect_agentmail_auth(route, headers);
            assert_eq!(payload["to"], FROM);
            assert_eq!(payload["text"], "rust reply text");
            assert!(payload.get("subject").is_none());
            assert!(payload.get("from").is_none());
            assert_eq!(payload["headers"]["X-Rust-Fixture"], "rust-reply");
            assert_eq!(payload["attachments"], json!([{"filename":"rust-img.png", "content_type":"image/png", "content":"AAECAw==","content_id":"rust-fixture-inline", "content_disposition":"inline"}]));
            Json(json!({"message_id":"<rust-fixture-reply@example.invalid>"}))
        }));
    let task = tokio::spawn(async move { axum::serve(listener, api).await.unwrap() });
    Fixture { address, task }
}

fn expect_agentmail_auth(Path((inbox, message)): Path<(String, String)>, headers: HeaderMap) {
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-agentmail-fixture-api-key"
    );
    assert_eq!(inbox, INBOX);
    assert_eq!(message, MESSAGE);
}

#[tokio::test]
async fn agentmail_hydrates_body_and_attachments_without_forwarding_bearer_and_replies() {
    let fixture = fixture().await;
    let options = || AgentMailOptions {
        api_key: Some(SecretValue::new("rust-agentmail-fixture-api-key")),
        base_url: format!("http://{}/", fixture.address),
        ..configured_options()
    };
    let agent = AgentMailInbound::new(AgentMailOptions {
        trusted_download_sockets: vec![fixture.address],
        ..options()
    })
    .unwrap();
    let mut event = fixture_body();
    event["message"].as_object_mut().unwrap().remove("text");
    let body = serde_json::to_vec(&event).unwrap();
    let headers = sign(&body, Utc::now().timestamp(), true);
    let email = agent.receive(&headers, &body).await.unwrap();
    assert_eq!(email.id, MESSAGE);
    assert_eq!(email.text_body.as_deref(), Some("rust hydrated text"));
    assert_eq!(
        email.html_body.as_deref(),
        Some("<p>rust hydrated HTML</p>")
    );
    let attachments = email.attachments.clone().unwrap();
    assert_eq!(attachments[0].content_base64, "AAECAw==");
    assert!(agent.supports_reply());
    let reply = agent
        .reply_to(
            &email,
            Reply {
                subject: Some("rust provider retains subject".to_owned()),
                from: Some("rust provider retains inbox".to_owned()),
                text_body: Some("rust reply text".to_owned()),
                headers: Some([("X-Rust-Fixture".to_owned(), "rust-reply".to_owned())].into()),
                attachments: Some(attachments),
                ..Reply::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(reply.id, "<rust-fixture-reply@example.invalid>");
    let safe_defaults = AgentMailInbound::new(options()).unwrap();
    assert_eq!(
        safe_defaults.receive(&headers, &body).await.unwrap_err(),
        InboundError::UpstreamUnavailable
    );
    assert_eq!(
        safe_defaults
            .reply_to(&email, Reply::default())
            .await
            .unwrap_err(),
        InboundError::InvalidReply
    );
}

#[tokio::test]
async fn agentmail_retains_upstream_rate_limit_status_and_delay() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let api = Router::new()
            .fallback(|| async { (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "42")]) });
        axum::serve(listener, api).await.unwrap();
    });
    let agent = AgentMailInbound::new(AgentMailOptions {
        api_key: Some(SecretValue::new("rust-agentmail-fixture-api-key")),
        base_url: format!("http://{address}"),
        ..configured_options()
    })
    .unwrap();
    let mut body = fixture_body();
    body["message"].as_object_mut().unwrap().remove("text");
    assert_eq!(
        agent
            .parse_webhook(
                &HeaderMap::new(),
                Payload::Fields(body.as_object().unwrap())
            )
            .await
            .unwrap_err(),
        InboundError::UpstreamStatus {
            status: 429,
            retry_after_seconds: Some(42)
        }
    );
    task.abort();
}
