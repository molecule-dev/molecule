use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, HeaderValue, Uri};
use axum::routing::post;
use axum::{Json, Router};
use molecule_api::channel::{
    Attachment, AttachmentSource, Button, ChannelProvider, Content, OutboundMessage,
};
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
) -> Json<Value> {
    sender.send((uri, body)).unwrap();
    Json(json!({"ok":true,"result":{"message_id":17,"date":1760000000}}))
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
#[ignore = "requires configured Telegram credentials and calls only the read-only getMe API"]
async fn telegram_live_get_me_accepts_configured_bot_credential() {
    let provider = Telegram::from_env()
        .unwrap_or_else(|_| panic!("Telegram provider configuration unavailable"));
    assert!(
        provider.verify_credentials().await.is_ok(),
        "Telegram did not accept the configured bot credential"
    );
}
