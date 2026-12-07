use std::time::Duration;

use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    routing::post,
};
use hmac::{Hmac, Mac};
use molecule_api::channel::{
    Attachment, AttachmentSource, Button, ChannelError, ChannelProvider, Content, OutboundMessage,
};
use molecule_api_channels::{GraphOptions, MessagingType, Messenger, Template, WhatsApp};
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::{net::TcpListener, sync::mpsc, task::JoinHandle};

const TOKEN: &str = "rust-meta-fixture-token";
const SECRET: &str = "rust-meta-fixture-signing";
const WHATSAPP_SENDER: &str = "15550101";

#[tokio::test]
async fn whatsapp_cloud_contract_sends_text_buttons_media_and_preapproved_templates() {
    let (endpoint, mut requests, server) = server().await;
    let provider =
        WhatsApp::new(Some(TOKEN), Some(WHATSAPP_SENDER), Some(SECRET), endpoint).unwrap();
    assert!(provider.features().signed_webhooks);
    assert!(!provider.features().threads);
    let result = provider
        .send("rust-whatsapp-recipient", &text())
        .await
        .unwrap();
    assert_eq!(result.message_id, "rust-whatsapp-message");
    let (sender, request) = requests.recv().await.unwrap();
    assert_eq!(sender, WHATSAPP_SENDER);
    assert_eq!(
        request,
        json!({
            "messaging_product":"whatsapp", "recipient_type":"individual",
            "to":"rust-whatsapp-recipient","type":"text","text":{"body":"rust hello"},
        })
    );

    provider
        .send("rust-whatsapp-recipient", &buttons(5))
        .await
        .unwrap();
    let (_, request) = requests.recv().await.unwrap();
    assert_eq!(
        request["interactive"]["action"]["buttons"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        request["interactive"]["action"]["buttons"][0]["reply"]["id"],
        "rust-button-0"
    );

    provider
        .send("rust-whatsapp-recipient", &media())
        .await
        .unwrap();
    let (_, request) = requests.recv().await.unwrap();
    assert_eq!(request["type"], "document");
    assert_eq!(
        request["document"],
        json!({
            "filename":"rust-file.pdf", "link":"https://images.example.test/rust-file.pdf", "caption":"rust caption",
        })
    );

    provider
        .send_template(
            "rust-whatsapp-recipient",
            Template {
                name: "rust_fixture_confirmation",
                language: "en_US",
                body_parameters: &["rust-order".to_owned()],
            },
        )
        .await
        .unwrap();
    let (_, request) = requests.recv().await.unwrap();
    assert_eq!(request["type"], "template");
    assert_eq!(
        request["template"]["components"][0]["parameters"][0]["text"],
        "rust-order"
    );
    let refusal = provider.send("rust-vendor-refusal", &text()).await;
    assert!(matches!(refusal, Err(ChannelError::Unavailable)));
    server.abort();
}

#[tokio::test]
async fn messenger_send_contract_uses_bearer_and_switches_button_and_quick_reply_shapes() {
    let (endpoint, mut requests, server) = server().await;
    let provider = Messenger::new(
        Some(TOKEN),
        Some(SECRET),
        MessagingType::MessageTag("CONFIRMED_EVENT_UPDATE".to_owned()),
        endpoint,
    )
    .unwrap();
    assert_eq!(
        provider
            .send("rust-messenger-recipient", &buttons(2))
            .await
            .unwrap()
            .message_id,
        "rust-messenger-message"
    );
    let (sender, request) = requests.recv().await.unwrap();
    assert_eq!(sender, "me");
    assert_eq!(request["recipient"]["id"], "rust-messenger-recipient");
    assert_eq!(request["messaging_type"], "MESSAGE_TAG");
    assert_eq!(request["tag"], "CONFIRMED_EVENT_UPDATE");
    assert_eq!(
        request["message"]["attachment"]["payload"]["buttons"][1]["payload"],
        "rust-button-1"
    );

    provider
        .send("rust-messenger-recipient", &buttons(14))
        .await
        .unwrap();
    let (_, request) = requests.recv().await.unwrap();
    assert_eq!(
        request["message"]["quick_replies"]
            .as_array()
            .unwrap()
            .len(),
        13
    );
    assert_eq!(request["message"]["text"], "rust choose");

    provider
        .send("rust-messenger-recipient", &media())
        .await
        .unwrap();
    let (_, request) = requests.recv().await.unwrap();
    assert_eq!(request["message"]["attachment"]["type"], "file");
    assert_eq!(
        request["message"]["attachment"]["payload"]["is_reusable"],
        false
    );

    assert!(matches!(
        provider.send("", &text()).await,
        Err(ChannelError::InvalidMessage)
    ));
    server.abort();
}

#[test]
fn meta_signatures_bind_raw_bytes_and_inbound_events_preserve_channel_metadata() {
    let whatsapp = WhatsApp::new(None, None, Some(SECRET), GraphOptions::default()).unwrap();
    let messenger = Messenger::new(
        None,
        Some(SECRET),
        MessagingType::Response,
        GraphOptions::default(),
    )
    .unwrap();
    let payload = json!({
        "entry":[{"changes":[{"value":{"messages":[{
            "from":"rust-whatsapp-recipient","timestamp":"1700000000","type":"interactive",
            "interactive":{"button_reply":{"id":"rust-selection"}},
        }]}}]}],
    });
    let bytes = serde_json::to_vec(&payload).unwrap();
    let mut mac = Hmac::<Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
    mac.update(&bytes);
    let signature = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));
    let mut headers = HeaderMap::new();
    headers.insert(
        "x-hub-signature-256",
        HeaderValue::from_str(&signature).unwrap(),
    );
    for provider in [&whatsapp as &dyn ChannelProvider, &messenger] {
        assert!(provider.verify_webhook_signature(&headers, &bytes));
        assert!(!provider.verify_webhook_signature(&headers, b"rust-tampered"));
        let mut duplicates = headers.clone();
        duplicates.append("x-hub-signature-256", HeaderValue::from_static("sha256=00"));
        assert!(!provider.verify_webhook_signature(&duplicates, &bytes));
    }
    let parsed = whatsapp.parse_inbound(payload).unwrap();
    assert_eq!(parsed.from, "rust-whatsapp-recipient");
    assert_eq!(parsed.text.as_deref(), Some("rust-selection"));
    assert_eq!(parsed.received_at.timestamp(), 1_700_000_000);
    let delivery = whatsapp
        .parse_inbound(json!({"entry":[{"changes":[{"value":{
            "metadata":{"display_phone_number":"rust-business"},"statuses":[{"id":"rust-delivery"}],
        }}]}]}))
        .unwrap();
    assert_eq!(delivery.from, "rust-business");
    assert!(delivery.text.is_none());

    let received = messenger.parse_inbound(json!({"entry":[{"messaging":[{
        "sender":{"id":"rust-messenger-recipient"},"timestamp":1700000000100_i64,
        "message":{"text":"rust plain","quick_reply":{"payload":"rust-action"},
        "attachments":[{"type":"image","payload":{"url":"https://images.example.test/rust-asset"}}]},
    }]}]})).unwrap();
    assert_eq!(received.text.as_deref(), Some("rust-action"));
    assert_eq!(
        received.attachments[0].content_type.as_deref(),
        Some("image/*")
    );
    assert_eq!(received.received_at.timestamp_millis(), 1_700_000_000_100);
    assert!(matches!(
        messenger.parse_inbound(json!({"entry":[]})),
        Err(ChannelError::InvalidPayload)
    ));
    let receipt = messenger
        .parse_inbound(json!({"entry":[{"messaging":[{"read":{"watermark":1700000000000_i64}}]}]}))
        .unwrap();
    assert!(receipt.text.is_none());
}

fn text() -> OutboundMessage {
    OutboundMessage {
        content: Content::Text {
            text: "rust hello".to_owned(),
        },
        attachments: Vec::new(),
        thread_id: None,
    }
}

fn buttons(count: u32) -> OutboundMessage {
    OutboundMessage {
        content: Content::Rich {
            text: "rust choose".to_owned(),
            buttons: (0..count)
                .map(|index| Button {
                    label: format!("rust {index}"),
                    value: format!("rust-button-{index}"),
                })
                .collect(),
        },
        attachments: Vec::new(),
        thread_id: None,
    }
}

fn media() -> OutboundMessage {
    OutboundMessage {
        content: Content::Media {
            text: Some("rust caption".to_owned()),
        },
        attachments: vec![Attachment {
            filename: Some("rust-file.pdf".to_owned()),
            content_type: Some("application/pdf".to_owned()),
            source: Some(AttachmentSource::Url {
                url: "https://images.example.test/rust-file.pdf".to_owned(),
            }),
            caption: None,
        }],
        thread_id: None,
    }
}

type Requests = mpsc::Receiver<(String, Value)>;

async fn server() -> (GraphOptions, Requests, JoinHandle<()>) {
    let (tx, rx) = mpsc::channel(16);
    let router = Router::new()
        .route("/v22.0/{sender}/messages", post(send_message))
        .with_state(tx);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let options = GraphOptions {
        endpoint: format!("http://{}", listener.local_addr().unwrap()),
        timeout: Duration::from_secs(5),
        ..GraphOptions::default()
    };
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (options, rx, server)
}

async fn send_message(
    Path(sender): Path<String>,
    State(requests): State<mpsc::Sender<(String, Value)>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    assert!(
        headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value == format!("Bearer {TOKEN}"))
    );
    if body["to"] == "rust-vendor-refusal" {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"error":{"message":"rust-sensitive-fixture-message"}})),
        );
    }
    requests.send((sender.clone(), body)).await.unwrap();
    let response = if sender == WHATSAPP_SENDER {
        json!({"messages":[{"id":"rust-whatsapp-message"}]})
    } else {
        json!({"message_id":"rust-messenger-message"})
    };
    (StatusCode::OK, Json(response))
}
