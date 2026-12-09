use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue};
use axum::routing::post;
use axum::{Json, Router};
use chrono::Utc;
use hmac::{Hmac, Mac};
use molecule_api::channel::{
    Attachment, AttachmentSource, Button, ChannelProvider, Content, OutboundMessage,
};
use molecule_api_channels::{Slack, SlackOptions};
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::{net::TcpListener, sync::mpsc};

fn signed(body: &[u8], timestamp: i64, key: &str) -> HeaderMap {
    let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).unwrap();
    mac.update(format!("v0:{timestamp}:").as_bytes());
    mac.update(body);
    let signature = format!("v0={}", hex::encode(mac.finalize().into_bytes()));
    let mut headers = HeaderMap::new();
    headers.insert(
        "x-slack-request-timestamp",
        HeaderValue::from_str(&timestamp.to_string()).unwrap(),
    );
    headers.insert(
        "x-slack-signature",
        HeaderValue::from_str(&signature).unwrap(),
    );
    headers
}

#[test]
fn slack_signatures_enforce_freshness_and_normalize_events_and_commands() {
    let key = "rust-slack-signing-fixture";
    let provider = Slack::new(None, Some(key), SlackOptions::default()).unwrap();
    let form = b"command=%2Frust&user_id=rust-slack-actor&text=hello+from+rust";
    let now = Utc::now().timestamp();
    let headers = signed(form, now, key);
    assert!(provider.verify_webhook_signature(&headers, form));
    assert!(!provider.verify_webhook_signature(&headers, b"rust altered"));
    assert!(!provider.verify_webhook_signature(&signed(form, now - 301, key), form));
    assert!(!provider.verify_webhook_signature(&signed(form, now + 302, key), form));
    assert!(!provider.verify_webhook_signature(&signed(form, now, "rust-other-key"), form));
    let slash = provider
        .parse_inbound(Value::String(String::from_utf8_lossy(form).into_owned()))
        .unwrap();
    assert_eq!(slash.from, "rust-slack-actor");
    assert_eq!(slash.channel, "slack");
    assert_eq!(slash.text.as_deref(), Some("/rust hello from rust"));
    assert!(slash.payload.is_some());
    let payload = json!({"type":"event_callback","event":{"user":"rust-slack-actor","ts":"1760000000.455","thread_ts":"rust-thread","text":"rust event"}});
    let event = provider.parse_inbound(payload.clone()).unwrap();
    assert_eq!(event.text.as_deref(), Some("rust event"));
    assert_eq!(event.thread_id.as_deref(), Some("rust-thread"));
    assert_eq!(event.received_at.timestamp_millis(), 1_760_000_000_455);
    assert_eq!(event.payload, Some(payload));
    assert!(provider.parse_inbound(json!({"type":"unknown"})).is_err());
}

async fn reply(
    State(sender): State<mpsc::UnboundedSender<(HeaderMap, Value)>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    sender.send((headers, body)).unwrap();
    Json(json!({"ok":true,"ts":"1760000000.123456","channel":"rust-slack-room"}))
}

#[tokio::test]
async fn slack_formats_blocks_threads_and_attachments_at_chat_post_message() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/api/chat.postMessage", post(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/api", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Slack::new(
        Some("rust-slack-bot-fixture"),
        None,
        SlackOptions {
            base_url,
            ..SlackOptions::default()
        },
    )
    .unwrap();
    let result = provider
        .send(
            "rust-slack-room",
            &OutboundMessage {
                content: Content::Rich {
                    text: "rust hello".to_owned(),
                    buttons: vec![Button {
                        label: "Rust action".to_owned(),
                        value: "rust-action".to_owned(),
                    }],
                },
                attachments: vec![Attachment {
                    filename: Some("rust-fixture.png".to_owned()),
                    content_type: Some("image/png".to_owned()),
                    caption: Some("rust caption".to_owned()),
                    source: Some(AttachmentSource::Url {
                        url: "https://example.test/rust-fixture.png".to_owned(),
                    }),
                }],
                thread_id: Some("rust-thread".to_owned()),
            },
        )
        .await
        .unwrap();
    assert_eq!(result.message_id, "1760000000.123456");
    assert_eq!(
        result.delivered_at.timestamp_micros(),
        1_760_000_000_123_456
    );
    let (headers, body) = requests.try_recv().unwrap();
    assert_eq!(headers["authorization"], "Bearer rust-slack-bot-fixture");
    assert_eq!(body["thread_ts"], "rust-thread");
    assert_eq!(
        body["blocks"][1]["elements"][0]["action_id"],
        "mol_action_0"
    );
    assert_eq!(
        body["attachments"][0]["image_url"],
        "https://example.test/rust-fixture.png"
    );
    assert_eq!(body["attachments"][0]["fallback"], "rust caption");
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured Slack credentials and calls only the read-only auth.test API"]
async fn slack_live_auth_test_accepts_configured_bot_credential() {
    let provider =
        Slack::from_env().unwrap_or_else(|_| panic!("Slack provider configuration unavailable"));
    assert!(
        provider.verify_credentials().await.is_ok(),
        "Slack did not accept the configured bot credential"
    );
}

#[test]
#[ignore = "requires the configured Slack webhook signing key, with no network requests"]
fn slack_configured_signing_key_verifies_one_synthetic_webhook() {
    let signing_key = std::env::var("SLACK_SIGNING_SECRET")
        .ok()
        .filter(|key| !key.is_empty())
        .expect("configure the Slack webhook signing credential");
    let provider =
        Slack::from_env().unwrap_or_else(|_| panic!("Slack provider configuration unavailable"));
    let payload = br#"{"type":"event_callback","event":{"user":"rust-slack-signer","text":"rust-signature-fixture"}}"#;
    let now = Utc::now().timestamp();
    let headers = signed(payload, now, &signing_key);
    assert!(provider.verify_webhook_signature(&headers, payload));
    assert!(!provider.verify_webhook_signature(&headers, b"rust-tampered"));
    assert!(!provider.verify_webhook_signature(&signed(payload, now - 301, &signing_key), payload));
}
