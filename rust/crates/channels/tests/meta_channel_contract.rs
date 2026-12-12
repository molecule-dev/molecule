use std::time::Duration;

use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    routing::post,
};
use hmac::{Hmac, Mac};
use molecule_api::{
    channel::{
        Attachment, AttachmentSource, Button, ChannelError, ChannelProvider, Content,
        OutboundMessage,
    },
    secrets::Definitions,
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

#[tokio::test]
async fn messenger_handles_all_media_types_postbacks_error_envelopes_and_registers_secrets() {
    let definitions = Definitions::default();
    Messenger::register_secrets(&definitions);
    assert!(
        definitions
            .get("CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN")
            .is_some()
    );
    assert!(definitions.get("CHANNEL_MESSENGER_APP_SECRET").is_some());

    let (tx, mut rx) = mpsc::channel::<Value>(16);
    let router = Router::new()
        .route("/v20.0/me/messages", post(messenger_edge_handler))
        .with_state(tx);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let options = GraphOptions {
        endpoint: format!("http://{}", listener.local_addr().unwrap()),
        version: "v20.0".to_owned(),
        timeout: Duration::from_secs(5),
    };
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    // Missing token returns Unavailable without sending.
    let no_token = Messenger::new(
        None,
        Some(SECRET),
        MessagingType::Response,
        GraphOptions {
            endpoint: options.endpoint.clone(),
            version: options.version.clone(),
            timeout: options.timeout,
        },
    )
    .unwrap();
    assert!(matches!(
        no_token.send("psid-1", &text()).await,
        Err(ChannelError::Unavailable)
    ));

    let provider =
        Messenger::new(Some(TOKEN), Some(SECRET), MessagingType::Update, options).unwrap();
    assert_eq!(provider.name(), "messenger");

    // Plain text with UPDATE messaging_type and custom apiVersion v20.0.
    let res = provider.send("psid-1", &text()).await.unwrap();
    assert_eq!(res.message_id, "mid.ok");
    let body = rx.recv().await.unwrap();
    assert_eq!(body["messaging_type"], "UPDATE");
    assert_eq!(body["message"]["text"], "rust hello");

    // Media type inference: image content-type, video filename, audio filename.
    for (att, expected_type) in [
        (
            Attachment {
                filename: None,
                content_type: Some("image/png".to_owned()),
                source: Some(AttachmentSource::Url {
                    url: "https://example.test/a.png".to_owned(),
                }),
                caption: None,
            },
            "image",
        ),
        (
            Attachment {
                filename: Some("clip.mp4".to_owned()),
                content_type: None,
                source: Some(AttachmentSource::Url {
                    url: "https://example.test/clip.mp4".to_owned(),
                }),
                caption: None,
            },
            "video",
        ),
        (
            Attachment {
                filename: Some("clip.mp3".to_owned()),
                content_type: None,
                source: Some(AttachmentSource::Url {
                    url: "https://example.test/clip.mp3".to_owned(),
                }),
                caption: None,
            },
            "audio",
        ),
    ] {
        let msg = OutboundMessage {
            content: Content::Media { text: None },
            attachments: vec![att],
            thread_id: None,
        };
        provider.send("psid-1", &msg).await.unwrap();
        let body = rx.recv().await.unwrap();
        assert_eq!(body["message"]["attachment"]["type"], expected_type);
    }

    // HTTP 200 containing an error envelope is rejected as Unavailable.
    assert!(matches!(
        provider.send("psid-error-200", &text()).await,
        Err(ChannelError::Unavailable)
    ));

    // Uppercase hex signature and surrounding whitespace accepted; missing secret/prefix rejected.
    let raw_body = br#"{"object":"page","entry":[]}"#;
    let mut mac = Hmac::<Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
    mac.update(raw_body);
    let upper = format!(
        "  sha256={}  ",
        hex::encode(mac.finalize().into_bytes()).to_ascii_uppercase()
    );
    let mut headers = HeaderMap::new();
    headers.insert(
        "x-hub-signature-256",
        HeaderValue::from_str(&upper).unwrap(),
    );
    assert!(provider.verify_webhook_signature(&headers, raw_body));
    let no_secret = Messenger::new(
        Some(TOKEN),
        None,
        MessagingType::Response,
        GraphOptions::default(),
    )
    .unwrap();
    assert!(!no_secret.verify_webhook_signature(&headers, raw_body));

    // Postback payload + title fallback, delivery receipt, unknown variant rejection.
    let postback = provider
        .parse_inbound(json!({"entry":[{"messaging":[{
            "sender":{"id":"psid-1"},"timestamp":1700000000000_i64,
            "postback":{"title":"Get Started","payload":"GET_STARTED"}
        }]}]}))
        .unwrap();
    assert_eq!(postback.text.as_deref(), Some("GET_STARTED"));
    let postback_title = provider
        .parse_inbound(json!({"entry":[{"messaging":[{
            "sender":{"id":"psid-1"},"timestamp":1700000000000_i64,
            "postback":{"title":"Hello"}
        }]}]}))
        .unwrap();
    assert_eq!(postback_title.text.as_deref(), Some("Hello"));
    let delivery = provider
        .parse_inbound(json!({"entry":[{"messaging":[{
            "sender":{"id":"psid-1"},"timestamp":1700000000000_i64,
            "delivery":{"mids":["m1"],"watermark":1700000000000_i64}
        }]}]}))
        .unwrap();
    assert_eq!(delivery.from, "psid-1");
    assert!(delivery.text.is_none());
    assert!(matches!(
        provider.parse_inbound(json!({"entry":[{"messaging":[{"sender":{"id":"a"}}]}]})),
        Err(ChannelError::InvalidPayload)
    ));
    assert!(matches!(
        provider.parse_inbound(Value::Null),
        Err(ChannelError::InvalidPayload)
    ));

    server.abort();
}

async fn messenger_edge_handler(
    State(tx): State<mpsc::Sender<Value>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    if body["recipient"]["id"] == "psid-error-200" {
        return Json(
            json!({"error": {"message": "bad token", "code": 190}, "message_id": "mid.bad"}),
        );
    }
    tx.send(body).await.unwrap();
    Json(json!({"message_id": "mid.ok"}))
}

#[tokio::test]
async fn whatsapp_handles_media_fallback_stickers_locations_list_replies_and_registers_secrets() {
    let definitions = Definitions::default();
    WhatsApp::register_secrets(&definitions);
    for key in [
        "CHANNEL_WHATSAPP_ACCESS_TOKEN",
        "CHANNEL_WHATSAPP_PHONE_NUMBER_ID",
        "CHANNEL_WHATSAPP_APP_SECRET",
    ] {
        assert!(definitions.get(key).is_some(), "missing {key}");
    }

    let (endpoint, mut requests, server) = server().await;
    let provider =
        WhatsApp::new(Some(TOKEN), Some(WHATSAPP_SENDER), Some(SECRET), endpoint).unwrap();
    assert_eq!(provider.name(), "whatsapp");

    // Media attachment with no URL falls back to a text body.
    let no_url_media = OutboundMessage {
        content: Content::Media {
            text: Some("no url fallback".to_owned()),
        },
        attachments: vec![Attachment {
            filename: None,
            content_type: Some("image/png".to_owned()),
            source: None,
            caption: None,
        }],
        thread_id: None,
    };
    provider.send("15551234567", &no_url_media).await.unwrap();
    let (_, req) = requests.recv().await.unwrap();
    assert_eq!(req["type"], "text");
    assert_eq!(req["text"]["body"], "no url fallback");

    // image/webp maps to sticker without caption; audio omits caption.
    let sticker = OutboundMessage {
        content: Content::Media {
            text: Some("ignored caption".to_owned()),
        },
        attachments: vec![Attachment {
            filename: None,
            content_type: Some("image/webp".to_owned()),
            source: Some(AttachmentSource::Url {
                url: "https://example.test/s.webp".to_owned(),
            }),
            caption: Some("ignored".to_owned()),
        }],
        thread_id: None,
    };
    provider.send("15551234567", &sticker).await.unwrap();
    let (_, req) = requests.recv().await.unwrap();
    assert_eq!(req["type"], "sticker");
    assert_eq!(
        req["sticker"],
        json!({"link": "https://example.test/s.webp"})
    );

    // Empty interactive text omits `body`.
    let empty_text_buttons = OutboundMessage {
        content: Content::Rich {
            text: String::new(),
            buttons: vec![Button {
                label: "Go".to_owned(),
                value: "go".to_owned(),
            }],
        },
        attachments: Vec::new(),
        thread_id: None,
    };
    provider
        .send("15551234567", &empty_text_buttons)
        .await
        .unwrap();
    let (_, req) = requests.recv().await.unwrap();
    assert_eq!(req["type"], "interactive");
    assert!(req["interactive"].get("body").is_none());

    // Template without body_parameters omits components.
    provider
        .send_template(
            "15551234567",
            Template {
                name: "hello_world",
                language: "en_US",
                body_parameters: &[],
            },
        )
        .await
        .unwrap();
    let (_, req) = requests.recv().await.unwrap();
    assert_eq!(req["type"], "template");
    assert!(req["template"].get("components").is_none());

    // Missing phone-number id returns Unavailable without sending.
    let no_sender =
        WhatsApp::new(Some(TOKEN), None, Some(SECRET), GraphOptions::default()).unwrap();
    assert!(matches!(
        no_sender.send("15551234567", &text()).await,
        Err(ChannelError::Unavailable)
    ));

    // Inbound variants: location, template button, list_reply, image/document/audio/sticker.
    let loc = provider
        .parse_inbound(json!({"entry":[{"changes":[{"value":{"messages":[{
            "from":"15551234567","timestamp":"1700000000","type":"location",
            "location":{"latitude":37.7,"longitude":-122.4,"name":"SF","address":"1 Market St"}
        }]}}]}]}))
        .unwrap();
    assert_eq!(loc.text.as_deref(), Some("37.7,-122.4 SF 1 Market St"));

    let btn = provider
        .parse_inbound(json!({"entry":[{"changes":[{"value":{"messages":[{
            "from":"15551234567","type":"button","button":{"payload":"YES_PAYLOAD","text":"Yes"}
        }]}}]}]}))
        .unwrap();
    assert_eq!(btn.text.as_deref(), Some("YES_PAYLOAD"));

    let list = provider
        .parse_inbound(json!({"entry":[{"changes":[{"value":{"messages":[{
            "from":"15551234567","type":"interactive","interactive":{"list_reply":{"id":"opt-2","title":"Two"}}
        }]}}]}]}))
        .unwrap();
    assert_eq!(list.text.as_deref(), Some("opt-2"));

    let img = provider
        .parse_inbound(json!({"entry":[{"changes":[{"value":{"messages":[{
            "from":"15551234567","type":"image","image":{"mime_type":"image/jpeg","caption":"look"}
        }]}}]}]}))
        .unwrap();
    assert_eq!(img.text.as_deref(), Some("look"));
    assert_eq!(img.attachments.len(), 1);
    assert_eq!(
        img.attachments[0].content_type.as_deref(),
        Some("image/jpeg")
    );

    let doc = provider
        .parse_inbound(json!({"entry":[{"changes":[{"value":{"messages":[{
            "from":"15551234567","type":"document","document":{"filename":"report.pdf","mime_type":"application/pdf"}
        }]}}]}]}))
        .unwrap();
    assert_eq!(doc.attachments[0].filename.as_deref(), Some("report.pdf"));

    server.abort();
}
