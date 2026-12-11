use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{Json, Router, http::header, routing::post};
use base64::{Engine, engine::general_purpose::STANDARD};
use http::HeaderMap;
use molecule_api::{
    bond::Registry,
    email::{Address, EMAILS, EmailTransport, Message, Recipients, SendFuture, SendResult},
    email_inbound::{
        Attachment, Header, InboundEmailProvider, InboundError, Payload, Reply,
        dispatch_bonded_reply,
    },
    secrets::{Definitions, SecretValue},
};
use molecule_api_aws_services::{AwsCredentials, Config, Ses};
use molecule_api_email_inbound_ses::{
    MimeOverrides, Notification, PublisherPin, SesInbound, canonical_fields, parse_raw_mime,
    register_secrets, split_references, unwrap_message_id,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;

const MIME: &str = concat!(
    "From: Rust Sender <rust-sender@example.invalid>\r\n",
    "To: Rust Recipient <rust-recipient@example.invalid>\r\n",
    "Cc: Rust Observer <rust-cc@example.invalid>\r\n",
    "Date: Fri, 03 Apr 2026 02:00:00 +0000\r\n",
    "Subject: =?UTF-8?B?UnVzdCB0aHJlYWQ=?=\r\n",
    "Message-ID: <rust-mail@example.invalid>\r\n",
    "In-Reply-To: <rust-prior@example.invalid>\r\n",
    "References: <rust-original@example.invalid> <rust-prior@example.invalid>\r\n",
    "X-Rust-Fixture: rust-one\r\n",
    "X-Rust-Fixture: rust-two\r\n",
    "MIME-Version: 1.0\r\n",
    "Content-Type: multipart/mixed; boundary=rust-mixed\r\n\r\n",
    "--rust-mixed\r\nContent-Type: multipart/alternative; boundary=rust-alt\r\n\r\n",
    "--rust-alt\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nRust plain\r\n",
    "--rust-alt\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n<p>Rust HTML</p>\r\n",
    "--rust-alt--\r\n",
    "--rust-mixed\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=rust-test.bin\r\n",
    "Content-ID: <rust-inline@example.invalid>\r\nContent-Transfer-Encoding: base64\r\n\r\nAAECAw==\r\n",
    "--rust-mixed--\r\n",
);
const TOPIC: &str = "arn:aws:sns:us-east-1:123456789012:rust-fixture";

fn notification(kind: &str, contents: String) -> Value {
    json!({"Type":kind,"MessageId":"rust-sns-envelope","Message":contents,"Timestamp":"2026-04-03T02:02:00Z",
    "Signature":"rust-synthetic-without-a-network-signature","SignatureVersion":"2","SigningCertURL":"https://sns.us-east-1.amazonaws.com/rust-synthetic.pem","TopicArn":TOPIC})
}

fn envelope(content: Option<String>) -> Value {
    notification("Notification", json!({"mail":{
        "messageId":"rust-ses-envelope","timestamp":"2026-04-03T02:01:00Z","source":"rust-sender@example.invalid","destination":["rust-recipient@example.invalid"],
        "headers":[null,{"name":"X-Rust-Fixture","value":"rust-one"},{"name":"x-rust-fixture","value":"rust-two"}],
        "commonHeaders":{"subject":"Rust metadata","messageId":"<rust-mail@example.invalid>","inReplyTo":"<rust-prior@example.invalid>","references":"<rust-original@example.invalid> <rust-prior@example.invalid>"}
    },"content":content}).to_string())
}

#[tokio::test]
async fn ses_parses_mime_and_metadata_and_preserves_signed_subscription_fields() {
    let raw = parse_raw_mime(MIME.as_bytes(), MimeOverrides::default()).unwrap();
    assert_eq!(raw.id, "rust-mail@example.invalid");
    assert_eq!(raw.received_at.to_rfc3339(), "2026-04-03T02:00:00+00:00");
    let provider = SesInbound::new(PublisherPin::default(), Arc::new(Registry::default())).unwrap();
    let content = envelope(Some(STANDARD.encode(MIME)));
    let bytes = serde_json::to_vec(&content).unwrap();
    assert_eq!(
        provider
            .receive(&HeaderMap::new(), &bytes)
            .await
            .unwrap_err(),
        InboundError::NotConfigured
    );
    let email = provider
        .parse_webhook(&HeaderMap::new(), Payload::Raw(&bytes))
        .await
        .unwrap();
    assert_eq!(email.id, "rust-ses-envelope");
    assert_eq!(email.received_at.to_rfc3339(), "2026-04-03T02:01:00+00:00");
    assert_eq!(email.from, "Rust Sender <rust-sender@example.invalid>");
    assert_eq!(email.to, ["rust-recipient@example.invalid"]);
    assert_eq!(email.cc.unwrap(), ["rust-cc@example.invalid"]);
    assert_eq!(email.subject, "Rust thread");
    assert_eq!(
        email.text_body.as_deref().map(str::trim),
        Some("Rust plain")
    );
    assert_eq!(
        email.html_body.as_deref().map(str::trim),
        Some("<p>Rust HTML</p>")
    );
    assert_eq!(
        email.message_id.as_deref(),
        Some("rust-mail@example.invalid")
    );
    assert_eq!(
        email.in_reply_to.as_deref(),
        Some("rust-prior@example.invalid")
    );
    assert_eq!(
        email.references.unwrap(),
        [
            "rust-original@example.invalid",
            "rust-prior@example.invalid"
        ]
    );
    assert!(
        matches!(&email.headers["x-rust-fixture"], Header::Multiple(values) if values == &["rust-one", "rust-two"])
    );
    let attached = &email.attachments.unwrap()[0];
    assert_eq!(attached.name, "rust-test.bin");
    assert_eq!(attached.content_base64, "AAECAw==");
    assert_eq!(
        attached.content_id.as_deref(),
        Some("rust-inline@example.invalid")
    );
    let metadata = envelope(None);
    let header_only = provider
        .parse_webhook(
            &HeaderMap::new(),
            Payload::Fields(metadata.as_object().unwrap()),
        )
        .await
        .unwrap();
    assert_eq!(header_only.subject, "Rust metadata");
    assert_eq!(
        header_only.message_id.as_deref(),
        Some("rust-mail@example.invalid")
    );
    assert_eq!(header_only.to, ["rust-recipient@example.invalid"]);
    assert!(header_only.text_body.is_none());
    assert!(
        matches!(&header_only.headers["subject"], Header::Single(value) if value == "Rust metadata")
    );
    let url = "https://sns.us-east-1.amazonaws.com/?fixture=rust-synthetic";
    let mut confirmation = notification(
        "SubscriptionConfirmation",
        "rust synthetic confirmation".to_owned(),
    );
    confirmation["SubscribeURL"] = json!(url);
    confirmation["Token"] = json!("rust-fixture-confirmation-token");
    let payload: Notification = serde_json::from_value(confirmation.clone()).unwrap();
    assert_eq!(
        canonical_fields(&payload),
        format!(
            "Message\nrust synthetic confirmation\nMessageId\nrust-sns-envelope\nSubscribeURL\n{url}\nTimestamp\n2026-04-03T02:02:00Z\nToken\nrust-fixture-confirmation-token\nTopicArn\n{TOPIC}\nType\nSubscriptionConfirmation\n"
        )
    );
    let result = provider
        .parse_webhook(
            &HeaderMap::new(),
            Payload::Fields(confirmation.as_object().unwrap()),
        )
        .await
        .unwrap();
    assert_eq!(result.subject, "__sns:SubscriptionConfirmation");
    assert_eq!(result.headers["x-sns-subscribe-url"].first(), Some(url));
}

#[tokio::test]
async fn ses_inbound_reply_retains_threading_in_signed_outbound_ses_request() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let reply = post(
            |headers: HeaderMap, Json(request): Json<Value>| async move {
                assert!(
                    headers[header::AUTHORIZATION]
                        .to_str()
                        .unwrap()
                        .contains("/ses/aws4_request")
                );
                assert_eq!(
                    request["Destination"]["ToAddresses"],
                    json!(["rust-sender@example.invalid"])
                );
                assert_eq!(
                    request["FromEmailAddress"],
                    "rust-recipient@example.invalid"
                );
                let data = STANDARD
                    .decode(request["Content"]["Raw"]["Data"].as_str().unwrap())
                    .unwrap();
                let mime = String::from_utf8(data).unwrap().to_ascii_lowercase();
                assert!(mime.contains("in-reply-to: <rust-mail@example.invalid>"));
                for id in [
                    "<rust-original@example.invalid>",
                    "<rust-prior@example.invalid>",
                ] {
                    assert!(mime.contains(id));
                }
                assert!(mime.contains("subject: re: rust thread"));
                assert!(mime.contains("rust reply content"));
                Json(json!({"MessageId":"rust-reply-fixture"}))
            },
        );
        axum::serve(
            listener,
            Router::new().route("/v2/email/outbound-emails", reply),
        )
        .await
        .unwrap();
    });
    let outbound = Ses::new(
        AwsCredentials {
            access_key_id: SecretValue::new("rust-ses-synthetic-id"),
            secret_access_key: SecretValue::new("rust-ses-synthetic-signing"),
            session_token: None,
        },
        Config {
            region: "us-east-1".to_owned(),
            endpoint: Some(format!("http://{address}")),
            timeout: Duration::from_secs(3),
        },
    )
    .unwrap();
    let bonds = Arc::new(Registry::default());
    bonds.bond(EMAILS, Arc::new(outbound));
    let inbound = SesInbound::new(PublisherPin::default(), bonds).unwrap();
    let email = parse_raw_mime(MIME.as_bytes(), MimeOverrides::default()).unwrap();
    let result = inbound
        .reply_to(
            &email,
            Reply {
                text_body: Some("Rust reply content".to_owned()),
                ..Reply::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(result.id, "<rust-reply-fixture@email.amazonses.com>");
    task.abort();
}

#[tokio::test]
async fn ses_inbound_registers_secrets_validates_payloads_and_dispatches_reply_overrides() {
    let definitions = Definitions::default();
    register_secrets(&definitions);
    for (key, required) in [
        ("AWS_ACCESS_KEY_ID", true),
        ("AWS_SECRET_ACCESS_KEY", true),
        ("AWS_SES_REGION", true),
        ("AWS_SES_INBOUND_TOPIC_ARN", false),
        ("AWS_SES_INBOUND_ACCOUNT_ID", false),
    ] {
        let def = definitions
            .get(key)
            .unwrap_or_else(|| panic!("missing {key}"));
        assert_eq!(def.required, required);
    }

    assert_eq!(
        unwrap_message_id(Some(" <msg-1@example.test> ")).as_deref(),
        Some("msg-1@example.test")
    );
    assert_eq!(unwrap_message_id(Some("<>")), None);
    assert_eq!(unwrap_message_id(None), None);
    assert_eq!(
        split_references(Some("<a@x>   <b@x>")),
        vec!["<a@x>".to_owned(), "<b@x>".to_owned()]
    );
    assert!(split_references(None).is_empty());

    // Invalid pin configuration fails closed at construction time.
    assert!(matches!(
        SesInbound::new(
            PublisherPin {
                topic_arn: Some("not-an-arn".to_owned()),
                account_id: None,
            },
            Arc::new(Registry::default()),
        ),
        Err(InboundError::NotConfigured)
    ));
    assert!(matches!(
        SesInbound::new(
            PublisherPin {
                topic_arn: None,
                account_id: Some("123".to_owned()),
            },
            Arc::new(Registry::default()),
        ),
        Err(InboundError::NotConfigured)
    ));

    // UnsubscribeConfirmation + malformed payloads + invalid signature bodies.
    let provider = SesInbound::new(
        PublisherPin {
            topic_arn: Some(TOPIC.to_owned()),
            account_id: None,
        },
        Arc::new(Registry::default()),
    )
    .unwrap();
    assert!(
        !provider
            .verify_signature(&HeaderMap::new(), b"not-json")
            .await
            .unwrap()
    );
    assert!(provider.supports_reply());

    let mut unsub = notification("UnsubscribeConfirmation", "unsubscribed".to_owned());
    unsub["SubscribeURL"] = json!("https://sns.us-east-1.amazonaws.com/?Action=Confirm");
    unsub["Token"] = json!("tok-unsub");
    let unsub_email = provider
        .parse_webhook(
            &HeaderMap::new(),
            Payload::Fields(unsub.as_object().unwrap()),
        )
        .await
        .unwrap();
    assert_eq!(unsub_email.subject, "__sns:UnsubscribeConfirmation");
    assert_eq!(
        unsub_email.headers["x-sns-subscribe-url"].first(),
        Some("https://sns.us-east-1.amazonaws.com/?Action=Confirm")
    );

    for bad in [
        b"not json".as_slice(),
        br#"{"foo":"bar"}"#.as_slice(),
        serde_json::to_vec(&notification("Notification", "not-json".to_owned()))
            .unwrap()
            .as_slice(),
        serde_json::to_vec(&envelope(Some("!!!not-base64!!!".to_owned())))
            .unwrap()
            .as_slice(),
    ] {
        assert_eq!(
            provider
                .parse_webhook(&HeaderMap::new(), Payload::Raw(bad))
                .await
                .unwrap_err(),
            InboundError::InvalidPayload
        );
    }

    // reply_to without a bonded outbound email transport fails with NotConfigured.
    let mut no_recipient = parse_raw_mime(MIME.as_bytes(), MimeOverrides::default()).unwrap();
    no_recipient.to.clear();
    assert_eq!(
        provider
            .reply_to(
                &no_recipient,
                Reply {
                    text_body: Some("hi".to_owned()),
                    ..Reply::default()
                },
            )
            .await
            .unwrap_err(),
        InboundError::NotConfigured
    );

    // Explicit null mail fields and line-wrapped base64 SES content parse cleanly.
    let wrapped_mime = STANDARD.encode(MIME.as_bytes());
    let wrapped_mime = wrapped_mime
        .as_bytes()
        .chunks(64)
        .map(|chunk| std::str::from_utf8(chunk).unwrap())
        .collect::<Vec<_>>()
        .join("\r\n");
    let wrapped_sns = serde_json::to_vec(&json!({
        "Type": "Notification",
        "MessageId": "sns-wrapped",
        "TopicArn": "arn:aws:sns:us-east-1:123456789012:inbound",
        "Message": serde_json::to_string(&json!({
            "mail": {
                "messageId": "ses-wrapped",
                "timestamp": "2026-04-03T02:01:00.000Z",
                "source": null,
                "destination": null,
                "headers": null,
                "commonHeaders": null
            },
            "content": wrapped_mime
        })).unwrap(),
        "Timestamp": "2026-04-03T02:01:00.000Z",
        "SignatureVersion": "1",
        "Signature": "AAAA",
        "SigningCertURL": "https://sns.us-east-1.amazonaws.com/SimpleNotificationService.pem"
    }))
    .unwrap();
    let parsed_wrapped = provider
        .parse_webhook(&HeaderMap::new(), Payload::Raw(&wrapped_sns))
        .await
        .unwrap();
    assert_eq!(parsed_wrapped.id, "ses-wrapped");
    assert_eq!(parsed_wrapped.subject, "Rust thread");

    // Whitespace-only PublisherPin normalizes to empty/unconfigured cleanly, and cache clear works.
    let blank_pin = SesInbound::new(
        PublisherPin {
            topic_arn: Some("   ".to_owned()),
            account_id: Some(String::new()),
        },
        Arc::new(Registry::default()),
    )
    .unwrap();
    blank_pin.clear_certificate_cache();
    assert_eq!(
        blank_pin
            .verify_signature(&HeaderMap::new(), &wrapped_sns)
            .await
            .unwrap_err(),
        InboundError::NotConfigured
    );

    // reply_to with explicit from override and attachment dispatches cleanly.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let handler = post(|Json(request): Json<Value>| async move {
            assert_eq!(request["FromEmailAddress"], "override@desk.example");
            let raw = STANDARD
                .decode(request["Content"]["Raw"]["Data"].as_str().unwrap())
                .unwrap();
            let text = String::from_utf8_lossy(&raw);
            assert!(text.contains("note.txt"));
            Json(json!({"MessageId": "override-id"}))
        });
        axum::serve(
            listener,
            Router::new().route("/v2/email/outbound-emails", handler),
        )
        .await
        .unwrap();
    });
    let outbound = Ses::new(
        AwsCredentials {
            access_key_id: SecretValue::new("rust-ses-synthetic-id"),
            secret_access_key: SecretValue::new("rust-ses-synthetic-signing"),
            session_token: None,
        },
        Config {
            region: "eu-west-1".to_owned(),
            endpoint: Some(format!("http://{address}")),
            timeout: Duration::from_secs(3),
        },
    )
    .unwrap();
    let bonds = Arc::new(Registry::default());
    bonds.bond(EMAILS, Arc::new(outbound));
    let inbound = SesInbound::new(PublisherPin::default(), bonds).unwrap();
    // With an outbound transport bonded, missing reply `from` and empty `original.to` returns InvalidReply.
    assert_eq!(
        inbound
            .reply_to(
                &no_recipient,
                Reply {
                    text_body: Some("hi".to_owned()),
                    ..Reply::default()
                },
            )
            .await
            .unwrap_err(),
        InboundError::InvalidReply
    );
    let original = parse_raw_mime(MIME.as_bytes(), MimeOverrides::default()).unwrap();
    let sent = inbound
        .reply_to(
            &original,
            Reply {
                from: Some("override@desk.example".to_owned()),
                subject: Some("Custom subject".to_owned()),
                text_body: Some("Attached".to_owned()),
                attachments: Some(vec![Attachment {
                    name: "note.txt".to_owned(),
                    content_type: "text/plain".to_owned(),
                    content_base64: STANDARD.encode("hello attachment"),
                    size_bytes: Some(16),
                    content_id: Some("cid-1".to_owned()),
                }]),
                ..Reply::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(sent.id, "<override-id@eu-west-1.amazonses.com>");
    server.abort();
}

struct RecordingTransport {
    sent: Mutex<Vec<(Message, HeaderMap)>>,
}

impl RecordingTransport {
    fn new() -> Self {
        Self {
            sent: Mutex::new(Vec::new()),
        }
    }
}

impl EmailTransport for RecordingTransport {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        self.send_mail_with_headers(message, HeaderMap::new())
    }

    fn send_mail_with_headers(&self, message: Message, headers: HeaderMap) -> SendFuture<'_> {
        self.sent.lock().unwrap().push((message, headers));
        Box::pin(async {
            Ok(SendResult {
                accepted: vec!["ok".to_owned()],
                rejected: Vec::new(),
                message_id: Some("<recorded-reply@example.invalid>".to_owned()),
                response: None,
            })
        })
    }
}

#[tokio::test]
async fn ses_inbound_reply_parses_rfc5322_addresses_and_guards_empty_from() {
    let transport = Arc::new(RecordingTransport::new());
    let bonds = Arc::new(Registry::default());
    bonds.bond(EMAILS, transport.clone() as Arc<dyn EmailTransport>);
    let inbound = SesInbound::new(PublisherPin::default(), bonds.clone()).unwrap();

    // 1) Unquoted RFC 5322 'Display Name <addr@host>' on both original.from and reply.from.
    let mut original = parse_raw_mime(MIME.as_bytes(), MimeOverrides::default()).unwrap();
    assert_eq!(original.from, "Rust Sender <rust-sender@example.invalid>");
    let result = inbound
        .reply_to(
            &original,
            Reply {
                from: Some("Support Desk <support@desk.example>".to_owned()),
                text_body: Some("Handling it.".to_owned()),
                ..Reply::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(result.id, "<recorded-reply@example.invalid>");

    // 2) Quoted RFC 5322 display names with commas/escaped quotes + angle-only address.
    original.from = "\"Alice, \\\"Jr.\\\"\" <alice@example.invalid>".to_owned();
    original.to = vec!["<desk@example.invalid>".to_owned()];
    let direct = dispatch_bonded_reply(
        &bonds,
        &original,
        Reply {
            text_body: Some("Quoted reply.".to_owned()),
            ..Reply::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(direct.id, "<recorded-reply@example.invalid>");

    {
        let recorded = transport.sent.lock().unwrap();
        assert_eq!(recorded.len(), 2);

        let (ref first_msg, ref first_headers) = recorded[0];
        assert!(matches!(
            &first_msg.from,
            Address::Named { name: Some(name), address }
                if name == "Support Desk" && address == "support@desk.example"
        ));
        assert!(matches!(
            &first_msg.to,
            Recipients::One(Address::Named { name: Some(name), address })
                if name == "Rust Sender" && address == "rust-sender@example.invalid"
        ));
        assert_eq!(
            first_headers
                .get("in-reply-to")
                .and_then(|v| v.to_str().ok()),
            Some("<rust-mail@example.invalid>")
        );

        let (ref second_msg, _) = recorded[1];
        assert!(matches!(
            &second_msg.from,
            Address::Plain(address) if address == "desk@example.invalid"
        ));
        assert!(matches!(
            &second_msg.to,
            Recipients::One(Address::Named { name: Some(name), address })
                if name == "Alice, \"Jr.\"" && address == "alice@example.invalid"
        ));
    }

    // 3) Empty/blank/malformed original.from (including synthetic SNS confirmations) and malformed reply.from
    //    must fail closed with InvalidReply before invoking the bonded transport.
    let confirmation = notification("SubscriptionConfirmation", "confirm".to_owned());
    let synthetic = inbound
        .parse_webhook(
            &HeaderMap::new(),
            Payload::Fields(confirmation.as_object().unwrap()),
        )
        .await
        .unwrap();
    assert!(synthetic.from.is_empty());
    assert_eq!(
        inbound
            .reply_to(
                &synthetic,
                Reply {
                    from: Some("support@desk.example".to_owned()),
                    text_body: Some("should fail".to_owned()),
                    ..Reply::default()
                },
            )
            .await
            .unwrap_err(),
        InboundError::InvalidReply
    );

    for bad_from in [
        "",
        "   ",
        "alice@example.invalid\r\nBcc: evil@example.invalid",
        "Alice <alice@example.invalid",
        "Alice alice@example.invalid>",
        "Alice <>",
        "Alice <has space@example.invalid>",
    ] {
        let mut invalid = original.clone();
        invalid.from = bad_from.to_owned();
        assert_eq!(
            inbound
                .reply_to(
                    &invalid,
                    Reply {
                        from: Some("support@desk.example".to_owned()),
                        text_body: Some("nope".to_owned()),
                        ..Reply::default()
                    },
                )
                .await
                .unwrap_err(),
            InboundError::InvalidReply,
            "expected InvalidReply for original.from={bad_from:?}"
        );
    }

    assert_eq!(
        inbound
            .reply_to(
                &original,
                Reply {
                    from: Some("   ".to_owned()),
                    text_body: Some("nope".to_owned()),
                    ..Reply::default()
                },
            )
            .await
            .unwrap_err(),
        InboundError::InvalidReply
    );

    // None of the invalid attempts may invoke the bonded transport.
    assert_eq!(transport.sent.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn ses_inbound_reply_dispatches_named_rfc5322_addresses_over_ses() {
    let hits = Arc::new(Mutex::new(0usize));
    let server_hits = hits.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let handler = post(move |Json(request): Json<Value>| {
            let server_hits = server_hits.clone();
            async move {
                *server_hits.lock().unwrap() += 1;
                assert_eq!(
                    request["FromEmailAddress"],
                    "Support Desk <support@desk.example>"
                );
                assert_eq!(
                    request["Destination"]["ToAddresses"],
                    json!(["rust-sender@example.invalid"])
                );
                let raw = STANDARD
                    .decode(request["Content"]["Raw"]["Data"].as_str().unwrap())
                    .unwrap();
                let round_tripped = parse_raw_mime(&raw, MimeOverrides::default()).unwrap();
                assert_eq!(round_tripped.from, "Support Desk <support@desk.example>");
                assert_eq!(round_tripped.to, ["rust-sender@example.invalid"]);
                assert_eq!(
                    round_tripped.in_reply_to.as_deref(),
                    Some("rust-mail@example.invalid")
                );
                let mime = String::from_utf8(raw).unwrap();
                assert!(
                    mime.contains("Support Desk") && mime.contains("<support@desk.example>"),
                    "unexpected MIME: {mime}"
                );
                assert!(
                    mime.contains("Rust Sender") && mime.contains("<rust-sender@example.invalid>"),
                    "unexpected MIME: {mime}"
                );
                Json(json!({"MessageId": "named-reply-id"}))
            }
        });
        axum::serve(
            listener,
            Router::new().route("/v2/email/outbound-emails", handler),
        )
        .await
        .unwrap();
    });

    let outbound = Ses::new(
        AwsCredentials {
            access_key_id: SecretValue::new("rust-ses-synthetic-id"),
            secret_access_key: SecretValue::new("rust-ses-synthetic-signing"),
            session_token: None,
        },
        Config {
            region: "us-east-1".to_owned(),
            endpoint: Some(format!("http://{address}")),
            timeout: Duration::from_secs(3),
        },
    )
    .unwrap();
    let bonds = Arc::new(Registry::default());
    bonds.bond(EMAILS, Arc::new(outbound));
    let inbound = SesInbound::new(PublisherPin::default(), bonds).unwrap();

    let mut empty_from = parse_raw_mime(MIME.as_bytes(), MimeOverrides::default()).unwrap();
    empty_from.from.clear();
    assert_eq!(
        inbound
            .reply_to(
                &empty_from,
                Reply {
                    from: Some("Support Desk <support@desk.example>".to_owned()),
                    text_body: Some("blocked".to_owned()),
                    ..Reply::default()
                },
            )
            .await
            .unwrap_err(),
        InboundError::InvalidReply
    );
    assert_eq!(*hits.lock().unwrap(), 0);

    let original = parse_raw_mime(MIME.as_bytes(), MimeOverrides::default()).unwrap();
    let sent = inbound
        .reply_to(
            &original,
            Reply {
                from: Some("Support Desk <support@desk.example>".to_owned()),
                text_body: Some("Named RFC 5322 reply".to_owned()),
                ..Reply::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(sent.id, "<named-reply-id@email.amazonses.com>");
    assert_eq!(*hits.lock().unwrap(), 1);
    server.abort();
}
