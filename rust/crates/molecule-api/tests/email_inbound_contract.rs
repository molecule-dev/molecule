use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use chrono::Utc;
use http::HeaderMap;
use molecule_api::{
    bond::Registry,
    email::{Address, EMAILS, EmailTransport, Message, SendFuture, SendResult},
    email_inbound::{InboundEmail, InboundError, Reply, dispatch_bonded_reply},
};

#[derive(Default)]
struct RecordingTransport {
    sent: Mutex<Vec<(Message, HeaderMap)>>,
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
                message_id: Some("msg-reply-1".to_owned()),
                response: None,
            })
        })
    }
}

fn inbound(from: &str, to: Vec<&str>) -> InboundEmail {
    InboundEmail {
        id: "in-1".to_owned(),
        from: from.to_owned(),
        to: to.into_iter().map(str::to_owned).collect(),
        cc: None,
        subject: "Support Question".to_owned(),
        text_body: Some("Help please".to_owned()),
        html_body: None,
        attachments: None,
        headers: BTreeMap::new(),
        received_at: Utc::now(),
        message_id: Some("orig-msg@example.test".to_owned()),
        in_reply_to: None,
        references: Some(vec!["root-msg@example.test".to_owned()]),
    }
}

#[tokio::test]
async fn dispatch_bonded_reply_parses_rfc5322_display_names_and_rejects_empty_or_malformed_from() {
    let registry = Registry::default();
    let transport = Arc::new(RecordingTransport::default());
    registry.bond(EMAILS, transport.clone());

    // Empty / whitespace / malformed original.from is rejected before delivery
    for bad_from in [
        "",
        "   ",
        "Alice <not-closed@example.test",
        "Alice <>",
        "Alice <bad space@example.test>",
        "trailing>",
        "line1\r\nline2@example.test",
    ] {
        let email = inbound(bad_from, vec!["support@example.test"]);
        let err = dispatch_bonded_reply(&registry, &email, Reply::default())
            .await
            .unwrap_err();
        assert_eq!(
            err,
            InboundError::InvalidReply,
            "expected error for {bad_from:?}"
        );
    }
    assert!(transport.sent.lock().unwrap().is_empty());

    // Display Name <addr@host> parses into Address::Named for both `to` and `from`
    let email = inbound(
        r#""Alice, \"Support\"" <alice@example.test>"#,
        vec!["Help Desk <help@example.test>"],
    );
    let reply_result = dispatch_bonded_reply(
        &registry,
        &email,
        Reply {
            text_body: Some("On it!".to_owned()),
            ..Reply::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(reply_result.id, "msg-reply-1");

    {
        let sent = transport.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        let (message, headers) = &sent[0];
        match &message.to.as_slice()[0] {
            Address::Named { name, address } => {
                assert_eq!(name.as_deref(), Some(r#"Alice, "Support""#));
                assert_eq!(address, "alice@example.test");
            }
            Address::Plain(_) => panic!("expected Address::Named for display-named recipient"),
        }
        match &message.from {
            Address::Named { name, address } => {
                assert_eq!(name.as_deref(), Some("Help Desk"));
                assert_eq!(address, "help@example.test");
            }
            Address::Plain(_) => panic!("expected Address::Named for display-named sender"),
        }
        assert_eq!(headers["in-reply-to"], "<orig-msg@example.test>");
        assert_eq!(
            headers["references"],
            "<root-msg@example.test> <orig-msg@example.test>"
        );
    }

    // Angle-bracket address without display name normalizes to Address::Plain
    let bare_angle = inbound("<bob@example.test>", vec!["support@example.test"]);
    dispatch_bonded_reply(&registry, &bare_angle, Reply::default())
        .await
        .unwrap();
    let sent = transport.sent.lock().unwrap();
    match &sent[1].0.to.as_slice()[0] {
        Address::Plain(addr) => assert_eq!(addr, "bob@example.test"),
        Address::Named { .. } => panic!("expected Address::Plain for <addr> with no display name"),
    }
}
