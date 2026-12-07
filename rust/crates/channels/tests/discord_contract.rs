use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue};
use axum::routing::post;
use axum::{Json, Router};
use ed25519_dalek::{Signer, SigningKey};
use molecule_api::channel::{
    Attachment, AttachmentSource, Button, ChannelProvider, Content, OutboundMessage,
};
use molecule_api_channels::{Discord, DiscordOptions};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};

#[test]
fn discord_verifies_signed_raw_interactions_and_normalizes_messages() {
    let key = SigningKey::from_bytes(&[17; 32]);
    let public = hex::encode(key.verifying_key().to_bytes());
    let provider = Discord::new(None, Some(&public), DiscordOptions::default()).unwrap();
    let payload = json!({"type":2,"member":{"user":{"id":"rust-discord-user"}},"channel":{"id":"rust-discord-thread"},"data":{"name":"rust"}});
    let body = serde_json::to_vec(&payload).unwrap();
    let stamp = b"1760000000";
    let signed = [&stamp[..], &body].concat();
    let signature = hex::encode(key.sign(&signed).to_bytes());
    let mut headers = HeaderMap::new();
    headers.insert(
        "x-signature-timestamp",
        HeaderValue::from_static("1760000000"),
    );
    headers.insert(
        "x-signature-ed25519",
        HeaderValue::from_str(&signature).unwrap(),
    );
    assert!(provider.verify_webhook_signature(&headers, &body));
    assert!(!provider.verify_webhook_signature(&headers, b"rust modified"));
    headers.insert(
        "x-signature-timestamp",
        HeaderValue::from_static("1760000001"),
    );
    assert!(!provider.verify_webhook_signature(&headers, &body));
    let event = provider.parse_inbound(payload).unwrap();
    assert_eq!(event.text.as_deref(), Some("/rust"));
    assert_eq!(event.from, "rust-discord-user");
    assert_eq!(event.thread_id.as_deref(), Some("rust-discord-thread"));
    let click=provider.parse_inbound(json!({
        "type":3,"channel_id":"rust-topic","user":{"id":"rust-user"},"data":{"custom_id":"rust-click"},
        "message":{"attachments":[{"filename":"rust-file.png","content_type":"image/png","url":"https://example.test/rust-file.png"}]}
    })).unwrap();
    assert_eq!(click.text.as_deref(), Some("rust-click"));
    assert_eq!(
        click.attachments[0].content_type.as_deref(),
        Some("image/png")
    );
    assert!(
        matches!(click.attachments[0].source.as_ref(),Some(AttachmentSource::Url { url }) if url == "https://example.test/rust-file.png")
    );
    let forwarded = provider
        .parse_inbound(json!({"author":{"id":"rust-user"},"content":"rust relay"}))
        .unwrap();
    assert_eq!(forwarded.text.as_deref(), Some("rust relay"));
    assert!(provider.parse_inbound(Value::Null).is_err());
}

async fn reply(
    State(sender): State<mpsc::UnboundedSender<(HeaderMap, Value)>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    sender.send((headers, body)).unwrap();
    Json(json!({"id":"rust-message","timestamp":"2026-03-07T23:00:00.123+00:00"}))
}

#[tokio::test]
async fn discord_formats_bot_components_embeds_and_threads_for_rest() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/api/v10/channels/rust-thread/messages", post(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/api/v10", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = Discord::new(
        Some("rust-discord-token"),
        None,
        DiscordOptions {
            base_url,
            ..DiscordOptions::default()
        },
    )
    .unwrap();
    let result = provider
        .send(
            "rust-thread",
            &OutboundMessage {
                content: Content::Rich {
                    text: "rust hello".to_owned(),
                    buttons: vec![Button {
                        label: "Rust".to_owned(),
                        value: "rust-hit".to_owned(),
                    }],
                },
                thread_id: Some("rust-thread".to_owned()),
                attachments: vec![Attachment {
                    filename: None,
                    content_type: Some("image/png".to_owned()),
                    caption: Some("rust caption".to_owned()),
                    source: Some(AttachmentSource::Url {
                        url: "https://example.test/rust.png".to_owned(),
                    }),
                }],
            },
        )
        .await
        .unwrap();
    assert_eq!(result.message_id, "rust-message");
    let (headers, body) = requests.try_recv().unwrap();
    assert_eq!(headers["authorization"], "Bot rust-discord-token");
    assert_eq!(body["thread_id"], "rust-thread");
    assert_eq!(
        body["components"][0]["components"][0]["custom_id"],
        "rust-hit"
    );
    assert_eq!(
        body["embeds"][0]["image"]["url"],
        "https://example.test/rust.png"
    );
    assert_eq!(body["embeds"][0]["description"], "rust caption");
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured Discord credentials and calls only the application read API"]
async fn discord_live_application_accepts_configured_bot_and_public_key() {
    let provider = Discord::from_env()
        .unwrap_or_else(|_| panic!("Discord provider configuration unavailable"));
    assert!(
        provider.verify_credentials().await.is_ok(),
        "Discord did not accept the configured bot or application key"
    );
}
