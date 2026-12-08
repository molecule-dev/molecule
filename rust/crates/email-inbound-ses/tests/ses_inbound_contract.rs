use std::{sync::Arc, time::Duration};

use axum::{Json, Router, http::header, routing::post};
use base64::{Engine, engine::general_purpose::STANDARD};
use http::HeaderMap;
use molecule_api::{
    bond::Registry,
    email::EMAILS,
    email_inbound::{Header, InboundEmailProvider, InboundError, Payload, Reply},
    secrets::SecretValue,
};
use molecule_api_aws_services::{AwsCredentials, Config, Ses};
use molecule_api_email_inbound_ses::{
    MimeOverrides, Notification, PublisherPin, SesInbound, canonical_fields, parse_raw_mime,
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
    assert_eq!(result.id, "<rust-reply-fixture@us-east-1.amazonses.com>");
    task.abort();
}
