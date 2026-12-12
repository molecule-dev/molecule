use std::{process::Command, sync::Arc};

use async_trait::async_trait;
use axum::extract::{OriginalUri, Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use ed25519_dalek::{Signer, SigningKey};
use molecule_api::channel::{
    Attachment, AttachmentSource, Button, ChannelError, ChannelProvider, Content, OutboundMessage,
};
use molecule_api::secrets::Definitions;
use molecule_api_channels::{Discord, DiscordDelivery, DiscordOptions, DiscordRest};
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
    let token = std::env::var("CHANNEL_DISCORD_BOT_TOKEN").expect("configure the Discord bot");
    let key =
        std::env::var("CHANNEL_DISCORD_PUBLIC_KEY").expect("configure the Discord public key");
    assert!(!token.is_empty() && !key.is_empty());
    let provider = Discord::new(Some(&token), Some(&key), DiscordOptions::default())
        .unwrap_or_else(|_| panic!("Discord provider configuration unavailable"));
    assert!(
        provider.verify_credentials().await.is_ok(),
        "Discord did not accept the configured bot or application key"
    );
}

const DELIVERED: &str = "2026-03-07T23:00:00.123+00:00";

struct RestFixture(mpsc::UnboundedSender<Value>);

#[async_trait]
impl DiscordRest for RestFixture {
    async fn post(&self, route: &str, body: Value) -> Result<DiscordDelivery, ChannelError> {
        self.0.send(json!({"route":route,"body":body})).unwrap();
        Ok(DiscordDelivery {
            id: Some("rust-delegated".into()),
            timestamp: Some(DELIVERED.into()),
        })
    }
}

async fn published_reply(
    State(sender): State<mpsc::UnboundedSender<Value>>,
    OriginalUri(uri): OriginalUri,
    Path(room): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let authorization = headers
        .get(header::AUTHORIZATION)
        .unwrap()
        .to_str()
        .unwrap();
    sender
        .send(json!({"route":uri.path(),"authorization":authorization,"body":body}))
        .unwrap();
    match room.as_str() {
        "rust-array" => Json(json!([])).into_response(),
        "rust-malformed" => "rust-response-private".into_response(),
        "rust-rejected" => (StatusCode::UNAUTHORIZED, "rust-response-private").into_response(),
        "rust-redirect" => (
            StatusCode::TEMPORARY_REDIRECT,
            [(header::LOCATION, "/api/v10/channels/rust-room%2Fa/messages")],
        )
            .into_response(),
        _ => Json(json!({"id":"rust-delivered","timestamp":DELIVERED})).into_response(),
    }
}

#[tokio::test]
#[ignore = "requires the pinned published Discord channel package"]
async fn discord_matches_published_delivery_and_interactions() {
    let (sender, mut records) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/api/v10/channels/{room}/messages", post(published_reply))
        .with_state(sender);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/api/v10", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let outbound = json!({
        "text":"rust fixture",
        "thread_id":"rust-room/a",
        "buttons":[{"label":"Run Rust","value":"rust-run"}],
        "attachments":[
            {"url":"https://example.test/rust.png","contentType":"image/png","caption":"rust image"},
            {"url":"https://example.test/rust.txt","contentType":"text/plain"},
            {"url":"","caption":"rust empty URL"},
            {"data":[17,23]}
        ]
    });
    let mut native_outbound = outbound.clone();
    native_outbound["kind"] = json!("rich");
    let native_outbound: OutboundMessage = serde_json::from_value(native_outbound).unwrap();
    let inbound = vec![
        json!({"type":2,"member":{"user":{"id":"rust-member"}},"user":{"id":"rust-user"},"channel":{"id":"rust-channel"},"channel_id":"rust-fallback","data":{"name":"rust-cmd"}}),
        json!({"type":3,"channel_id":"rust-thread","user":{"id":"rust-user"},"data":{"custom_id":"rust-approve"},"message":{"attachments":[{"filename":"rust.png","content_type":"image/png","url":"https://example.test/rust.png"}]}}),
        json!({"author":{"id":"rust-author"},"content":"rust gateway message"}),
        json!({"type":5,"channel_id":"","data":{"custom_id":"rust-modal"}}),
    ];
    let key = SigningKey::from_bytes(&[21; 32]);
    let public = hex::encode(key.verifying_key().to_bytes());
    let stamp = "1760000000";
    let body = serde_json::to_vec(&inbound[0]).unwrap();
    let signature = hex::encode(key.sign(&[stamp.as_bytes(), &body].concat()).to_bytes());
    let signed = [
        json!({"headers":{"X-Signature-Ed25519":signature,"X-Signature-Timestamp":stamp},"body":body}),
        json!({"headers":{"x-signature-ed25519":signature,"x-signature-timestamp":stamp},"body":b"rust changed"}),
        json!({"headers":{"x-signature-ed25519":"rust-invalid","x-signature-timestamp":stamp},"body":body}),
        json!({"headers":{"x-signature-ed25519":signature},"body":body}),
    ];
    let input = json!({"baseUrl":base_url,"message":outbound,"inbound":inbound,"publicKey":public,"signed":signed});
    let reference = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/discord-reference.mjs"
            ))
            .arg(
                std::env::var_os("MOLECULE_TEST_DISCORD_JS_MODULE")
                    .expect("configure the published Discord package path"),
            )
            .arg(input.to_string())
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        reference.status.success(),
        "published Discord fixture failed: {}",
        String::from_utf8_lossy(&reference.stderr)
    );
    let reference: Value = serde_json::from_slice(&reference.stdout).unwrap();
    let node_requests: Vec<_> = std::iter::from_fn(|| records.try_recv().ok()).collect();
    assert_eq!(node_requests.len(), 5);

    let provider = Discord::new(
        Some("rust-discord-fixture"),
        Some(&public),
        DiscordOptions {
            base_url,
            ..DiscordOptions::default()
        },
    )
    .unwrap();
    let delivered = provider
        .send("rust-room/a", &native_outbound)
        .await
        .unwrap();
    assert_eq!(json!(delivered), reference["delivered"]);
    for room in [
        "rust-array",
        "rust-malformed",
        "rust-rejected",
        "rust-redirect",
    ] {
        assert_eq!(
            provider.send(room, &native_outbound).await.unwrap_err(),
            ChannelError::Unavailable
        );
    }
    let rust_requests: Vec<_> = std::iter::from_fn(|| records.try_recv().ok()).collect();
    assert_eq!(rust_requests, node_requests);

    let (rest, mut seen) = mpsc::unbounded_channel();
    let delegated = Discord::new(None, None, DiscordOptions::default())
        .unwrap()
        .with_rest(Arc::new(RestFixture(rest)));
    let delivered = delegated
        .send("rust-room/a", &native_outbound)
        .await
        .unwrap();
    assert_eq!(json!(delivered), reference["delegated"]);
    assert_eq!(seen.try_recv().unwrap(), reference["delegatedRequest"]);
    assert_eq!(json!(provider.features()), reference["features"]);

    let events: Vec<_> = inbound
        .into_iter()
        .map(|event| {
            let mut value = json!(provider.parse_inbound(event).unwrap());
            assert!(
                value
                    .as_object_mut()
                    .unwrap()
                    .remove("receivedAt")
                    .is_some()
            );
            value
        })
        .collect();
    assert_eq!(json!(events), reference["events"]);

    let results: Vec<_> = signed
        .into_iter()
        .map(|fixture| {
            let mut headers = HeaderMap::new();
            for (name, value) in fixture["headers"].as_object().unwrap() {
                headers.insert(
                    name.parse::<header::HeaderName>().unwrap(),
                    HeaderValue::from_str(value.as_str().unwrap()).unwrap(),
                );
            }
            let raw: Vec<u8> = serde_json::from_value(fixture["body"].clone()).unwrap();
            provider.verify_webhook_signature(&headers, &raw)
        })
        .collect();
    assert_eq!(results, [true, false, false, false]);
    assert_eq!(json!(results), reference["signatureResults"]);

    let definitions = Definitions::default();
    Discord::register_secrets(&definitions);
    let secrets: Vec<_> = definitions.get_many(&["CHANNEL_DISCORD_BOT_TOKEN".into(), "CHANNEL_DISCORD_PUBLIC_KEY".into()]).into_iter().map(|definition| {
        json!({"key":definition.key,"description":definition.description,"helpUrl":definition.help_url,"required":definition.required})
    }).collect();
    assert_eq!(json!(secrets), reference["secrets"]);
    server.abort();
}
