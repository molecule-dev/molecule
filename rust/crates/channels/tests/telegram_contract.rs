use std::{path::Path, process::Command};

use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use molecule_api::channel::{
    Attachment, AttachmentSource, Button, ChannelError, ChannelProvider, Content, OutboundMessage,
};
use molecule_api::secrets::Definitions;
use molecule_api_channels::{Telegram, TelegramOptions, TelegramParseMode};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};

#[test]
fn telegram_webhook_secret_and_inbound_updates_are_checked() {
    let provider = Telegram::new(
        None,
        Some("rust-telegram-fixture"),
        TelegramOptions::default(),
    )
    .unwrap();
    let mut headers = HeaderMap::new();
    assert!(!provider.verify_webhook_signature(&headers, b"rust"));
    headers.insert(
        "x-telegram-bot-api-secret-token",
        HeaderValue::from_static("rust-telegram-fixture"),
    );
    assert!(provider.verify_webhook_signature(&headers, b"rust"));
    headers.insert(
        "x-telegram-bot-api-secret-token",
        HeaderValue::from_static("rust-telegram-forged"),
    );
    assert!(!provider.verify_webhook_signature(&headers, b"rust"));
    assert!(!provider.features().signed_webhooks);

    let update = json!({"edited_channel_post":{
        "chat":{"id":-123},"message_thread_id":42,"date":1_760_000_000,"caption":"rust image",
        "photo":[{"file_id":"rust-small"},{"file_id":"rust-large","file_unique_id":"rust-largest"}],
        "document":{"file_name":"rust-doc.pdf","mime_type":"application/pdf"}
    }});
    let event = provider.parse_inbound(update.clone()).unwrap();
    assert_eq!(event.from, "-123");
    assert_eq!(event.channel, "telegram");
    assert_eq!(event.thread_id.as_deref(), Some("42"));
    assert_eq!(event.text.as_deref(), Some("rust image"));
    assert_eq!(
        event.attachments[0].filename.as_deref(),
        Some("rust-largest")
    );
    assert_eq!(
        event.attachments[1].content_type.as_deref(),
        Some("application/pdf")
    );
    assert_eq!(event.payload, Some(update));
    assert_eq!(event.received_at.timestamp(), 1_760_000_000);

    let callback=provider.parse_inbound(json!({"callback_query":{"from":{"id":321},"data":"rust-action","message":{"message_thread_id":5}}})).unwrap();
    assert_eq!(callback.text.as_deref(), Some("rust-action"));
    assert_eq!(callback.thread_id.as_deref(), Some("5"));
    let inline = provider
        .parse_inbound(json!({"inline_query":{"from":{"id":123},"query":"rust"}}))
        .unwrap();
    assert_eq!(inline.text.as_deref(), Some("rust"));
    assert!(
        provider
            .parse_inbound(json!({"message":{"from":{"id":"not-numeric"}}}))
            .is_err()
    );
}

async fn reply(
    State(sender): State<mpsc::UnboundedSender<(Uri, Value)>>,
    OriginalUri(uri): OriginalUri,
    Json(body): Json<Value>,
) -> Response {
    let response = match body["text"].as_str() {
        Some("rust-denied") => {
            (StatusCode::FORBIDDEN, "rust-private 123:rust-fixture").into_response()
        }
        Some("rust-bad-response") => "rust-private response".into_response(),
        Some("rust-error-envelope") => {
            Json(json!({"ok":false,"description":"rust-private response"})).into_response()
        }
        _ => Json(json!({"ok":true,"result":{"message_id":17,"date":1760000000}})).into_response(),
    };
    sender.send((uri, body)).unwrap();
    response
}

#[tokio::test]
async fn telegram_formats_messages_buttons_topics_and_media_calls() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/bot123:rust-fixture/sendMessage", post(reply))
        .route("/bot123:rust-fixture/sendPhoto", post(reply))
        .route("/bot123:rust-fixture/sendDocument", post(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Telegram::new(
        Some("123:rust-fixture"),
        None,
        TelegramOptions {
            base_url,
            parse_mode: TelegramParseMode::MarkdownV2,
            ..TelegramOptions::default()
        },
    )
    .unwrap();
    let result = provider
        .send(
            "rust-chat",
            &OutboundMessage {
                content: Content::Rich {
                    text: "rust hello".to_owned(),
                    buttons: vec![Button {
                        label: "Rust".to_owned(),
                        value: "rust-action".to_owned(),
                    }],
                },
                attachments: Vec::new(),
                thread_id: Some("321".to_owned()),
            },
        )
        .await
        .unwrap();
    assert_eq!(result.message_id, "17");
    assert_eq!(result.delivered_at.timestamp(), 1_760_000_000);
    let (uri, body) = requests.try_recv().unwrap();
    assert!(uri.path().ends_with("/sendMessage"));
    assert_eq!(body["parse_mode"], "MarkdownV2");
    assert_eq!(body["message_thread_id"], 321);
    assert_eq!(
        body["reply_markup"]["inline_keyboard"][0][0]["callback_data"],
        "rust-action"
    );
    for (filename, method, field) in [
        ("rust-image.webp", "sendPhoto", "photo"),
        ("rust-doc.pdf", "sendDocument", "document"),
    ] {
        provider
            .send(
                "rust-chat",
                &OutboundMessage {
                    content: Content::Media { text: None },
                    thread_id: None,
                    attachments: vec![Attachment {
                        filename: Some(filename.to_owned()),
                        content_type: None,
                        source: Some(AttachmentSource::Url {
                            url: format!("https://example.test/{filename}"),
                        }),
                        caption: Some("rust caption".to_owned()),
                    }],
                },
            )
            .await
            .unwrap();
        let (uri, body) = requests.try_recv().unwrap();
        assert!(uri.path().ends_with(method));
        assert_eq!(body[field], format!("https://example.test/{filename}"));
        assert_eq!(body["caption"], "rust caption");
    }
    server.abort();
}

#[tokio::test]
#[ignore = "requires the pinned published Telegram package and uses only local fixtures"]
async fn telegram_matches_published_delivery_and_inbound_normalization() {
    let module = std::env::var_os("MOLECULE_TEST_TELEGRAM_JS_MODULE").unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/telegram-reference.mjs");
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/bot123:rust-fixture/sendMessage", post(reply))
        .route("/bot123:rust-fixture/sendPhoto", post(reply))
        .route("/bot123:rust-fixture/sendDocument", post(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let output = tokio::task::spawn_blocking({
        let base_url = base_url.clone();
        move || {
            Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .arg(fixture)
                .arg(module)
                .arg(base_url)
                .output()
        }
    })
    .await
    .unwrap()
    .unwrap();
    assert!(output.status.success(), "published Telegram fixture failed");
    let expected: Value = serde_json::from_slice(&output.stdout).unwrap();
    let provider = Telegram::new(
        Some("123:rust-fixture"),
        Some("rust-telegram-fixture"),
        TelegramOptions {
            base_url,
            parse_mode: TelegramParseMode::MarkdownV2,
            ..TelegramOptions::default()
        },
    )
    .unwrap();
    assert_eq!(json!(provider.features()), expected["features"]);
    let mut correct = HeaderMap::new();
    correct.insert(
        "x-telegram-bot-api-secret-token",
        HeaderValue::from_static("rust-telegram-fixture"),
    );
    let mut forged = correct.clone();
    forged.insert(
        "x-telegram-bot-api-secret-token",
        HeaderValue::from_static("rust-telegram-forged"),
    );
    let checks = [HeaderMap::new(), correct, forged]
        .map(|headers| provider.verify_webhook_signature(&headers, b"rust-fixture"));
    assert_eq!(json!(checks), expected["checks"]);
    let definitions = Definitions::default();
    Telegram::register_secrets(&definitions);
    for secret in expected["secrets"].as_array().unwrap() {
        let definition = definitions.get(secret["key"].as_str().unwrap()).unwrap();
        assert_eq!(secret["description"], definition.description);
        assert_eq!(secret["required"], definition.required);
        assert_eq!(secret["helpUrl"], json!(definition.help_url));
        assert_eq!(secret["example"], json!(definition.example));
    }

    let mut inbound = Vec::new();
    for (index, update) in expected["updates"].as_array().unwrap().iter().enumerate() {
        let mut event = json!(provider.parse_inbound(update.clone()).unwrap());
        if index >= 4 {
            event.as_object_mut().unwrap().remove("receivedAt");
        }
        inbound.push(event);
    }
    assert_eq!(json!(inbound), expected["inbound"]);
    let decimal: Value =
        serde_json::from_str(r#"{"message":{"from":{"id":123.0},"message_thread_id":42.0}}"#)
            .unwrap();
    let decimal = provider.parse_inbound(decimal).unwrap();
    assert_eq!(decimal.from, "123");
    assert_eq!(decimal.thread_id.as_deref(), Some("42"));
    assert!(
        provider
            .parse_inbound(json!({"message":{"from":{"id":9007199254740992i64}}}))
            .is_err()
    );
    assert!(
        provider
            .parse_inbound(json!({"message":false,"edited_message":{"from":{"id":123}}}))
            .is_err()
    );

    let mut sent = Vec::new();
    for data in expected["messages"].as_array().unwrap() {
        let message: OutboundMessage = serde_json::from_value(data.clone()).unwrap();
        sent.push(provider.send("rust-chat", &message).await.unwrap());
    }
    assert_eq!(json!(sent), expected["sent"]);
    for text in ["rust-denied", "rust-bad-response", "rust-error-envelope"] {
        let message = OutboundMessage {
            content: Content::Text {
                text: text.to_owned(),
            },
            attachments: Vec::new(),
            thread_id: None,
        };
        assert!(matches!(
            provider.send("rust-chat", &message).await,
            Err(ChannelError::Unavailable)
        ));
    }
    let handled = std::iter::from_fn(|| requests.try_recv().ok()).collect::<Vec<_>>();
    assert_eq!(handled.len(), 16);
    assert!(
        handled[..8] == handled[8..],
        "Telegram method or request bodies differ"
    );
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured Telegram credentials and calls only the read-only getMe API"]
async fn telegram_live_get_me_accepts_configured_bot_credential() {
    let provider = Telegram::from_env()
        .unwrap_or_else(|_| panic!("Telegram provider configuration unavailable"));
    assert!(
        provider.verify_credentials().await.is_ok(),
        "Telegram did not accept the configured bot credential"
    );
}
