use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue};
use axum::routing::post;
use axum::{Json, Router};
use chrono::Utc;
use hmac::{Hmac, Mac};
use molecule_api::{
    channel::{
        Attachment, AttachmentSource, Button, ChannelError, ChannelProvider, Content,
        OutboundMessage,
    },
    secrets::Definitions,
};
use molecule_api_channels::{DEFAULT_SLACK_ENDPOINT, Slack, SlackOptions};
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::{net::TcpListener, sync::mpsc};

fn signed(body: &[u8], timestamp: i64, key: &str) -> HeaderMap {
    signed_stamp(body, &timestamp.to_string(), key)
}

fn signed_stamp(body: &[u8], timestamp: &str, key: &str) -> HeaderMap {
    let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).unwrap();
    mac.update(format!("v0:{timestamp}:").as_bytes());
    mac.update(body);
    let signature = format!("v0={}", hex::encode(mac.finalize().into_bytes()));
    let mut headers = HeaderMap::new();
    headers.insert(
        "x-slack-request-timestamp",
        HeaderValue::from_str(timestamp).unwrap(),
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
    assert!(!provider.verify_webhook_signature(&signed_stamp(form, &format!("+{now}"), key), form));
    let mut duplicated = headers.clone();
    duplicated.append("x-slack-signature", headers["x-slack-signature"].clone());
    assert!(!provider.verify_webhook_signature(&duplicated, form));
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
    for value in ["text=rust-%ZZ", "text=rust-%FF", "text=rust-%"] {
        assert!(provider.parse_inbound(json!(value)).is_err());
    }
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
    let message = OutboundMessage {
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
    };
    let result = provider.send("rust-slack-room", &message).await.unwrap();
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
    if let Some(fixture) = std::env::var_os("MOLECULE_TEST_SLACK_JS_FIXTURE") {
        let expected = published_slack_reference(PathBuf::from(fixture), &message).await;
        assert_eq!(expected["request"], body);
        assert_eq!(expected["result"], json!(result));
        assert_eq!(expected["features"], json!(provider.features()));
    }
    server.abort();
}

async fn published_slack_reference(fixture: PathBuf, message: &OutboundMessage) -> Value {
    const KEY: &str = "rust-slack-signing-fixture";
    let form = "command=%2Frust&user_id=rust-slack-actor&text=first&text=rust+%26+Slack";
    let now = Utc::now().timestamp();
    let signed_for = |headers: HeaderMap, body: &str| {
        let headers: serde_json::Map<String, Value> = headers
            .iter()
            .map(|(name, value)| (name.as_str().to_owned(), json!(value.to_str().unwrap())))
            .collect();
        json!({"headers":headers,"body":body})
    };
    let good = signed(form.as_bytes(), now, KEY);
    let mut uppercase = good.clone();
    let digest = good["x-slack-signature"].to_str().unwrap();
    uppercase.insert(
        "x-slack-signature",
        format!("v0={}", digest[3..].to_ascii_uppercase())
            .parse()
            .unwrap(),
    );
    let signed_cases = [
        signed_for(good.clone(), form),
        signed_for(good, "rust-tampered"),
        signed_for(signed(form.as_bytes(), now - 301, KEY), form),
        signed_for(signed_stamp(form.as_bytes(), &format!("+{now}"), KEY), form),
        signed_for(uppercase, form),
    ];
    let inbound = [
        json!(form),
        json!({"command":"/rust","user_id":"rust-preparsed","text":"rust-preparsed-body"}),
        json!({"type":"event_callback","event":{"user":"rust-slack-event","ts":"1760000000.455","thread_ts":"rust-thread","text":"rust event"}}),
        json!("text=rust-%ZZ"),
        json!("text=rust-%FF"),
        json!({"type":"unknown"}),
    ];
    let input = json!({"signed":signed_cases,"inbound":inbound});
    let wire = serde_json::to_string(message).unwrap();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(fixture.join("reference.mjs"))
            .arg(wire)
            .arg(input.to_string())
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(output.status.success(), "published Slack fixture failed");
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    let provider = Slack::new(None, Some(KEY), SlackOptions::default()).unwrap();
    let verify = signed_cases.map(|fixture| {
        let mut headers = HeaderMap::new();
        for (name, value) in fixture["headers"].as_object().unwrap() {
            headers.insert(
                axum::http::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                value.as_str().unwrap().parse().unwrap(),
            );
        }
        provider.verify_webhook_signature(&headers, fixture["body"].as_str().unwrap().as_bytes())
    });
    assert_eq!(verify, [true, false, false, false, false]);
    assert_eq!(report["verify"], json!(verify));
    let parsed = inbound.map(|payload| {
        let uses_current_time = payload.is_string() || payload.get("command").is_some();
        let Ok(message) = provider.parse_inbound(payload) else {
            return Value::Null;
        };
        let mut normalized = serde_json::to_value(message).unwrap();
        if uses_current_time {
            normalized.as_object_mut().unwrap().remove("receivedAt");
        }
        normalized
    });
    assert_eq!(report["inbound"], json!(parsed));
    report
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

#[tokio::test]
async fn slack_handles_errors_auth_test_preparsed_commands_and_registers_secrets() {
    assert_eq!(DEFAULT_SLACK_ENDPOINT, "https://slack.com/api");

    let definitions = Definitions::default();
    Slack::register_secrets(&definitions);
    assert!(definitions.get("SLACK_BOT_TOKEN").is_some());
    assert!(definitions.get("SLACK_SIGNING_SECRET").is_some());

    // Missing bot token fails send without network.
    let unconfigured = Slack::new(None, None, SlackOptions::default()).unwrap();
    assert_eq!(unconfigured.name(), "slack");
    assert!(matches!(
        unconfigured
            .send(
                "C123",
                &OutboundMessage {
                    content: Content::Text {
                        text: "hi".to_owned()
                    },
                    attachments: Vec::new(),
                    thread_id: None,
                }
            )
            .await,
        Err(ChannelError::Unavailable)
    ));
    assert!(!unconfigured.verify_webhook_signature(&HeaderMap::new(), b"{}"));

    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/api/chat.postMessage", post(slack_edge_post))
        .route("/api/auth.test", post(slack_edge_auth))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/api", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let provider = Slack::new(
        Some("xoxb-rust-fixture"),
        Some("slack-secret"),
        SlackOptions {
            base_url: base_url.clone(),
            ..SlackOptions::default()
        },
    )
    .unwrap();

    // auth.test succeeds when user_id is present.
    provider.verify_credentials().await.unwrap();

    // Rich message with empty text omits section block; non-image attachment uses title_link.
    let rich_no_text = OutboundMessage {
        content: Content::Rich {
            text: String::new(),
            buttons: vec![Button {
                label: "Confirm".to_owned(),
                value: "ok".to_owned(),
            }],
        },
        attachments: vec![Attachment {
            filename: Some("spec.pdf".to_owned()),
            content_type: Some("application/pdf".to_owned()),
            caption: None,
            source: Some(AttachmentSource::Url {
                url: "https://example.test/spec.pdf".to_owned(),
            }),
        }],
        thread_id: None,
    };
    provider.send("C_OK", &rich_no_text).await.unwrap();
    let (_, body) = requests.try_recv().unwrap();
    assert_eq!(body["blocks"].as_array().unwrap().len(), 1);
    assert_eq!(body["blocks"][0]["type"], "actions");
    assert_eq!(
        body["attachments"][0]["title_link"],
        "https://example.test/spec.pdf"
    );
    assert!(body["attachments"][0].get("image_url").is_none());

    // ok:false and missing ts both surface ChannelError::Unavailable.
    let simple = OutboundMessage {
        content: Content::Text {
            text: "hi".to_owned(),
        },
        attachments: Vec::new(),
        thread_id: None,
    };
    assert!(matches!(
        provider.send("C_FAIL", &simple).await,
        Err(ChannelError::Unavailable)
    ));
    assert!(matches!(
        provider.send("C_NO_TS", &simple).await,
        Err(ChannelError::Unavailable)
    ));
    assert!(matches!(
        provider.send("", &simple).await,
        Err(ChannelError::InvalidMessage)
    ));

    // Pre-parsed slash command object, missing user defaults to "unknown", non-object fails.
    let cmd = provider
        .parse_inbound(json!({"command": "/deploy", "user_id": "U7", "text": "staging"}))
        .unwrap();
    assert_eq!(cmd.from, "U7");
    assert_eq!(cmd.text.as_deref(), Some("/deploy staging"));
    let anon = provider
        .parse_inbound(json!({"type": "event_callback", "event": {"text": "hello"}}))
        .unwrap();
    assert_eq!(anon.from, "unknown");
    assert!(provider.parse_inbound(Value::Null).is_err());
    assert!(provider.parse_inbound(json!(42)).is_err());

    server.abort();
}

async fn slack_edge_post(
    State(sender): State<mpsc::UnboundedSender<(HeaderMap, Value)>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    let channel = body["channel"].as_str().unwrap_or_default().to_owned();
    sender.send((headers, body)).unwrap();
    match channel.as_str() {
        "C_FAIL" => Json(json!({"ok": false, "error": "channel_not_found"})),
        "C_NO_TS" => Json(json!({"ok": true})),
        _ => Json(json!({"ok": true, "ts": "1760000000.000100"})),
    }
}

async fn slack_edge_auth() -> Json<Value> {
    Json(json!({"ok": true, "user_id": "U_BOT"}))
}
use std::{path::PathBuf, process::Command};
