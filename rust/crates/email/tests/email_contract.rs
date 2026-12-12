use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use molecule_api::activity::{
    ACTIVITY, ActivityEvent, ActivityFuture, ActivityStatus, ActivityUnavailable,
};
use molecule_api::bond::Registry;
use molecule_api::email::{
    Content, EmailError, EmailTransport, Message, SendError, SendFuture, SendResult, has_transport,
    send_mail, set_transport, transport,
};
use molecule_api_email::{Authentication, Capture, Security, Smtp, SmtpConfig};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};
use uuid::Uuid;

fn message(subject: &str) -> Message {
    serde_json::from_value(json!({
        "from": "rust-sender@example.test",
        "to": { "name": "Rust recipient", "address": "rust-recipient@example.test" },
        "cc": ["rust-cc@example.test"],
        "bcc": "rust-bcc@example.test",
        "subject": subject,
        "text": "Rust email delivery test",
        "html": "<p>Rust email delivery test</p>",
        "attachments": [{ "filename": "rust.txt", "content": "fixture", "contentType": "text/plain" }]
    })).unwrap()
}

#[derive(Default)]
struct Sink {
    events: Mutex<Vec<ActivityEvent>>,
    fail: bool,
}

impl molecule_api::activity::ActivitySink for Sink {
    fn record(&self, event: ActivityEvent) -> ActivityFuture<'_> {
        Box::pin(async move {
            self.events.lock().unwrap().push(event);
            if self.fail {
                Err(ActivityUnavailable)
            } else {
                Ok(())
            }
        })
    }
}

#[derive(Default)]
struct Delivery {
    sends: AtomicUsize,
    fail: bool,
}

impl EmailTransport for Delivery {
    fn send_mail(&self, _message: Message) -> SendFuture<'_> {
        Box::pin(async move {
            self.sends.fetch_add(1, Ordering::Relaxed);
            if self.fail {
                return Err(EmailError::SendFailed);
            }
            Ok(SendResult {
                accepted: vec!["rust-recipient@example.test".into()],
                rejected: vec![],
                message_id: Some("rust-delivered".into()),
                response: None,
            })
        })
    }
}

#[tokio::test]
async fn email_core_resolves_the_application_transport_and_bounds_streamed_attachments() {
    let registry = Registry::default();
    let other = Registry::default();
    assert!(!has_transport(&registry));
    assert!(matches!(
        send_mail(&registry, message("rust-missing")).await,
        Err(SendError::MissingTransport(_))
    ));
    let first = Arc::new(Delivery::default());
    set_transport(&registry, first.clone());
    assert!(has_transport(&registry));
    assert!(transport(&other).is_err());
    let limit = NonZeroUsize::new(3).unwrap();
    let mut outgoing = message("rust-stream");
    outgoing.attachments[0].content = Content::from_reader(&b"abc"[..], limit).await.unwrap();
    assert!(matches!(&outgoing.attachments[0].content, Content::Bytes(bytes) if bytes == b"abc"));
    let rejected = Content::from_reader(&b"abcd"[..], limit).await;
    assert!(matches!(rejected, Err(EmailError::InvalidMessage)));
    assert_eq!(
        send_mail(&registry, outgoing)
            .await
            .unwrap()
            .message_id
            .as_deref(),
        Some("rust-delivered")
    );
    let replacement = Arc::new(Delivery {
        fail: true,
        ..Delivery::default()
    });
    set_transport(&registry, replacement.clone());
    assert!(matches!(
        send_mail(&registry, message("rust-replaced")).await,
        Err(SendError::Delivery(EmailError::SendFailed))
    ));
    assert_eq!(first.sends.load(Ordering::Relaxed), 1);
    assert_eq!(replacement.sends.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn capture_preserves_delivery_outcomes_when_the_sink_fails() {
    let registry = Arc::new(Registry::default());
    let sink = Arc::new(Sink {
        fail: true,
        ..Sink::default()
    });
    registry.bond(ACTIVITY, sink.clone());
    let intercept = Capture::new(registry.clone(), None);
    let result = intercept
        .send_mail(message("rust-intercept"))
        .await
        .unwrap();
    assert!(result.message_id.unwrap().starts_with("captured-"));
    assert_eq!(intercept.failed_capture_count(), 1);
    assert!(matches!(
        sink.events.lock().unwrap()[0].status,
        ActivityStatus::Captured
    ));

    let delivery = Arc::new(Delivery::default());
    let tee = Capture::new(registry.clone(), Some(delivery.clone()));
    let result = tee.send_mail(message("rust-delivery")).await.unwrap();
    assert_eq!(result.message_id.as_deref(), Some("rust-delivered"));
    assert_eq!(delivery.sends.load(Ordering::Relaxed), 1);
    assert!(matches!(
        sink.events.lock().unwrap()[1].status,
        ActivityStatus::Sent
    ));

    let failure = Arc::new(Delivery {
        fail: true,
        ..Delivery::default()
    });
    let tee = Capture::new(registry, Some(failure));
    assert!(matches!(
        tee.send_mail(message("rust-failure")).await,
        Err(EmailError::SendFailed)
    ));
    let events = sink.events.lock().unwrap();
    assert!(matches!(events[2].status, ActivityStatus::Failed));
    assert_eq!(
        events[2].result.as_ref().unwrap()["error"],
        "Email delivery failed"
    );
}

#[tokio::test]
async fn smtp_preserves_numeric_refusals_without_exposing_reply_text() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (mut verification, _) = listener.accept().await.unwrap();
        verification
            .write_all(b"530 rust-private-response-fixture\r\n")
            .await
            .unwrap();
        verification.shutdown().await.unwrap();

        let (delivery, _) = listener.accept().await.unwrap();
        let (input, mut output) = delivery.into_split();
        let mut input = BufReader::new(input);
        output.write_all(b"220 rust-smtp ready\r\n").await.unwrap();
        for (expected, reply) in [
            ("EHLO ", "250 rust-smtp\r\n"),
            ("MAIL FROM:", "250 sender accepted\r\n"),
            ("RCPT TO:", "550 rust-private-response-fixture\r\n"),
        ] {
            let mut command = String::new();
            input.read_line(&mut command).await.unwrap();
            assert!(command.starts_with(expected));
            output.write_all(reply.as_bytes()).await.unwrap();
        }
    });
    let client = Smtp::new(SmtpConfig {
        host: "127.0.0.1".to_owned(),
        port,
        security: Security::PlaintextLoopback,
        auth: None,
        timeout: Duration::from_secs(5),
    })
    .unwrap();
    let verification = client.verify_detailed().await.unwrap_err();
    assert_eq!(verification.code, EmailError::AuthFailed);
    assert_eq!(verification.response_code, Some(530));
    let mut mail = message("rust-recipient-refusal");
    mail.cc = None;
    mail.bcc = None;
    let delivery = client
        .send_detailed(mail, &http::HeaderMap::new())
        .await
        .err()
        .expect("SMTP fixture must refuse the recipient");
    assert_eq!(delivery.code, EmailError::SendFailed);
    assert_eq!(delivery.response_code, Some(550));
    assert_eq!(delivery.to_string(), "send-failed (SMTP 550)");
    server.await.unwrap();
}

#[tokio::test]
async fn smtp_delivers_once_to_accepted_recipients_and_preserves_refusals() {
    let published = std::env::var_os("MOLECULE_TEST_SMTP_JS_MODULE");
    let published_runs = usize::from(published.is_some());
    let sessions = 2 + 2 * published_runs;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let mut messages = Vec::new();
        for _ in 0..sessions {
            let (socket, _) = listener.accept().await.unwrap();
            let (input, mut output) = socket.into_split();
            let mut input = BufReader::new(input);
            let mut recipients = Vec::new();
            output.write_all(b"220 rust-smtp ready\r\n").await.unwrap();
            let mut command = String::new();
            while input.read_line(&mut command).await.unwrap() > 0 {
                let reply = if command.starts_with("EHLO ") || command.starts_with("MAIL FROM:") {
                    "250 rust-smtp\r\n"
                } else if command.starts_with("RCPT TO:") {
                    if command.contains("rust-denied") {
                        "550 rust-private-response-fixture\r\n"
                    } else if command.contains("rust-temporary") {
                        "450 rust-private-response-fixture\r\n"
                    } else {
                        recipients.push(command.trim().to_owned());
                        "250 accepted\r\n"
                    }
                } else if command == "DATA\r\n" {
                    assert!(!recipients.is_empty());
                    output.write_all(b"354 send data\r\n").await.unwrap();
                    let mut body = String::new();
                    loop {
                        command.clear();
                        assert_ne!(input.read_line(&mut command).await.unwrap(), 0);
                        if command == ".\r\n" {
                            break;
                        }
                        body.push_str(&command);
                    }
                    assert!(body.contains("Subject: rust-mixed-recipients"));
                    messages.push(std::mem::take(&mut recipients));
                    "250 rust accepted delivery\r\n"
                } else if command == "QUIT\r\n" {
                    output.write_all(b"221 bye\r\n").await.unwrap();
                    break;
                } else {
                    panic!("unexpected SMTP command from fixture client");
                };
                output.write_all(reply.as_bytes()).await.unwrap();
                command.clear();
            }
        }
        messages
    });
    let smtp = Smtp::new(SmtpConfig {
        host: "127.0.0.1".into(),
        port,
        security: Security::PlaintextLoopback,
        auth: None,
        timeout: Duration::from_secs(5),
    })
    .unwrap();
    let build = |to: Value| {
        json!({
            "from": "rust-sender@example.test", "to": to,
            "subject": "rust-mixed-recipients", "text": "rust fixture"
        })
    };
    let mixed = build(json!([
        "rust-denied@example.test",
        "rust-first@example.test",
        "rust-temporary@example.test",
        "rust-second@example.test",
    ]));
    let accepted = ["rust-first@example.test", "rust-second@example.test"];
    let rejected = ["rust-denied@example.test", "rust-temporary@example.test"];
    let outcome = smtp
        .send_detailed(
            serde_json::from_value(mixed.clone()).unwrap(),
            &http::HeaderMap::new(),
        )
        .await
        .unwrap();
    assert_eq!(outcome.accepted, accepted);
    assert_eq!(outcome.rejected, rejected);
    assert_eq!(
        outcome.response.as_deref(),
        Some("250 rust accepted delivery")
    );
    let refused = smtp
        .send_detailed(
            serde_json::from_value(build(json!(rejected))).unwrap(),
            &http::HeaderMap::new(),
        )
        .await
        .err()
        .unwrap();
    assert_eq!(refused.code, EmailError::SendFailed);
    assert_eq!(refused.response_code, Some(450));
    if let Some(module) = published {
        let report = tokio::process::Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/smtp-reference.mjs"))
            .arg(module)
            .arg(port.to_string())
            .arg(json!([mixed]).to_string())
            .output()
            .await
            .unwrap();
        assert!(report.status.success(), "published SMTP fixture failed");
        assert_eq!(
            serde_json::from_slice::<Value>(&report.stdout).unwrap(),
            json!({
                "reports": [{"accepted":accepted,"rejected":rejected,"status":"250","hasMessageId":true}],
                "afterDisconnect":"disconnected"
            })
        );
    }
    let deliveries = tokio::time::timeout(Duration::from_secs(5), server)
        .await
        .unwrap()
        .unwrap();
    let expected = accepted.map(|address| format!("RCPT TO:<{address}>"));
    assert_eq!(deliveries, vec![expected; 1 + published_runs]);
}

#[tokio::test]
#[ignore = "requires isolated Mailpit SMTP and HTTP ports"]
async fn mailpit_captures_smtp_delivery_with_mime_and_recipients() {
    let port = std::env::var("MOLECULE_TEST_SMTP_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let dashboard = std::env::var("MOLECULE_TEST_MAILPIT_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let client = Smtp::new(SmtpConfig {
        host: "127.0.0.1".to_owned(),
        port,
        security: Security::PlaintextLoopback,
        auth: None,
        timeout: Duration::from_secs(5),
    })
    .unwrap();
    client.verify().await.unwrap();
    let subject = format!("rust-{}", Uuid::new_v4());
    let mut threading_headers = http::HeaderMap::new();
    threading_headers.insert(
        "in-reply-to",
        "<rust-original@example.test>".parse().unwrap(),
    );
    threading_headers.insert(
        "references",
        "<rust-initial@example.test> <rust-original@example.test>"
            .parse()
            .unwrap(),
    );
    let sent = client
        .send_mail_with_headers(message(&subject), threading_headers)
        .await
        .unwrap();
    assert_eq!(sent.accepted.len(), 3);
    assert!(
        sent.response
            .as_deref()
            .is_some_and(|response| response.starts_with("250"))
    );
    let url = format!("http://127.0.0.1:{dashboard}/api/v1/search?query=subject:{subject}");
    let output = std::process::Command::new("curl")
        .args(["--fail", "--silent", "--max-time", "10", &url])
        .output()
        .unwrap();
    assert!(output.status.success());
    let inbox: Value = serde_json::from_slice(&output.stdout).unwrap();
    let captured = inbox["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["Subject"] == subject)
        .unwrap();
    assert_eq!(captured["Attachments"], 1);
    let id = captured["ID"].as_str().unwrap();
    let url = format!("http://127.0.0.1:{dashboard}/api/v1/message/{id}/raw");
    let raw = reqwest::get(url)
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .text()
        .await
        .unwrap()
        .to_ascii_lowercase();
    assert!(raw.contains("in-reply-to: <rust-original@example.test>"));
    assert!(raw.contains("references: <rust-initial@example.test> <rust-original@example.test>"));
    client.disconnect().await;
    assert_eq!(client.verify().await, Err(EmailError::Disconnected));
}

#[tokio::test]
#[ignore = "requires the published SMTP package and isolated Mailpit ports"]
async fn live_smtp_delivery_matches_published_mailbox_and_mime_shapes() {
    let port = std::env::var("MOLECULE_TEST_SMTP_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let dashboard = std::env::var("MOLECULE_TEST_MAILPIT_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let module = std::env::var_os("MOLECULE_TEST_SMTP_JS_MODULE").unwrap();
    let client = Smtp::new(SmtpConfig {
        host: "127.0.0.1".to_owned(),
        port,
        security: Security::PlaintextLoopback,
        auth: None,
        timeout: Duration::from_secs(5),
    })
    .unwrap();
    client.verify().await.unwrap();
    let batch = format!("rust-smtp-{}", Uuid::new_v4());
    let attachment =
        json!({"filename": "rust.txt", "content": "rust document", "contentType": "text/plain"});
    let text = "Rust plain body";
    let html = "<p>Rust HTML body</p>";
    let cases = [
        (Some(text), None, vec![], "text/plain"),
        (None, Some(html), vec![], "text/html"),
        (Some(text), Some(html), vec![], "multipart/alternative"),
        (
            Some(text),
            Some(html),
            vec![attachment.clone()],
            "multipart/mixed",
        ),
        (None, None, vec![attachment], "text/plain"),
    ];
    let mut rust_reports = Vec::new();
    let mut reference_messages = Vec::new();
    for (index, (text, html, attachments, _)) in cases.iter().enumerate() {
        let mut outgoing = json!({
            "from": {"name": "Rust Sender", "address": "rust-sender@example.test"},
            "to": [{"name": "Rust Reader", "address": "rust-recipient@example.test"}],
            "cc": "rust-cc@example.test",
            "bcc": "rust-bcc@example.test",
            "replyTo": "rust-reply@example.test",
            "subject": format!("{batch}-native-{index}"),
            "attachments": attachments,
        });
        if let Some(text) = text {
            outgoing["text"] = json!(text);
        }
        if let Some(html) = html {
            outgoing["html"] = json!(html);
        }
        let mut headers = http::HeaderMap::new();
        headers.insert("x-rust-differential", "mime-fixture".parse().unwrap());
        let sent = client
            .send_detailed(serde_json::from_value(outgoing.clone()).unwrap(), &headers)
            .await
            .unwrap();
        rust_reports.push(json!({
            "accepted": sent.accepted,
            "rejected": sent.rejected,
            "status": sent.response.as_deref().unwrap().split_whitespace().next().unwrap(),
            "hasMessageId": sent.message_id.is_some(),
        }));
        outgoing["subject"] = json!(format!("{batch}-reference-{index}"));
        outgoing["headers"] = json!({"X-Rust-Differential": "mime-fixture"});
        reference_messages.push(outgoing);
    }
    client.disconnect().await;
    client.disconnect().await;
    let after_disconnect = client.verify().await.unwrap_err().to_string();

    let node = tokio::process::Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/smtp-reference.mjs"
        ))
        .arg(module)
        .arg(port.to_string())
        .arg(serde_json::to_string(&reference_messages).unwrap())
        .output()
        .await
        .unwrap();
    assert!(
        node.status.success(),
        "published SMTP reference exited with {}",
        node.status
    );
    let reference: Value = serde_json::from_slice(&node.stdout).unwrap();
    assert_eq!(
        reference,
        json!({"reports": rust_reports, "afterDisconnect": after_disconnect})
    );

    let mailbox = reqwest::Client::new();
    let origin = format!("http://127.0.0.1:{dashboard}/api/v1");
    for (index, (text, html, attachments, content_type)) in cases.iter().enumerate() {
        let native = mailpit_mime(&mailbox, &origin, &format!("{batch}-native-{index}")).await;
        let reference =
            mailpit_mime(&mailbox, &origin, &format!("{batch}-reference-{index}")).await;
        assert_eq!(
            native, reference,
            "Mailpit MIME for {content_type} at case {index}"
        );
        assert_eq!(native["contentType"], *content_type);
        assert_eq!(native["count"], attachments.len());
        if let Some(text) = text {
            assert_eq!(native["text"], *text);
        }
        if let Some(html) = html {
            assert_eq!(native["html"], *html);
        }
    }
}

async fn mailpit_mime(mailbox: &reqwest::Client, origin: &str, subject: &str) -> Value {
    let search: Value = mailbox
        .get(format!("{origin}/search"))
        .query(&[("query", format!("subject:{subject}"))])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let entry = search["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["Subject"] == subject)
        .unwrap();
    let path = format!("{origin}/message/{}", entry["ID"].as_str().unwrap());
    let detail: Value = mailbox
        .get(&path)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let raw = mailbox
        .get(format!("{path}/raw"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .text()
        .await
        .unwrap();
    let top = raw
        .lines()
        .take_while(|line| !line.is_empty())
        .map(str::to_ascii_lowercase)
        .collect::<Vec<_>>();
    assert!(
        top.iter()
            .any(|line| line == "x-rust-differential: mime-fixture")
    );
    let mime = top
        .iter()
        .find_map(|line| line.strip_prefix("content-type: "))
        .unwrap();
    json!({
        "contentType": mime.split(';').next().unwrap(),
        "count": entry["Attachments"],
        "from": detail["From"],
        "to": detail["To"],
        "cc": detail["Cc"],
        "bcc": detail["Bcc"],
        "replyTo": detail["ReplyTo"],
        "text": detail["Text"].as_str().unwrap().trim(),
        "html": detail["HTML"].as_str().unwrap().trim(),
    })
}

#[tokio::test]
async fn smtp_validates_config_verifies_disconnects_and_guards_headers() {
    // Config validation: empty/whitespace host, port 0, zero timeout.
    for bad in [
        SmtpConfig {
            host: String::new(),
            port: 587,
            security: Security::StartTls,
            auth: None,
            timeout: Duration::from_secs(5),
        },
        SmtpConfig {
            host: "smtp.example.test bad".to_owned(),
            port: 587,
            security: Security::StartTls,
            auth: None,
            timeout: Duration::from_secs(5),
        },
        SmtpConfig {
            host: "127.0.0.1".to_owned(),
            port: 0,
            security: Security::PlaintextLoopback,
            auth: None,
            timeout: Duration::from_secs(5),
        },
        SmtpConfig {
            host: "127.0.0.1".to_owned(),
            port: 2525,
            security: Security::PlaintextLoopback,
            auth: None,
            timeout: Duration::ZERO,
        },
    ] {
        assert!(matches!(Smtp::new(bad), Err(EmailError::InvalidConfig)));
    }

    // PlaintextLoopback refuses remote hosts and refuses credentials.
    assert!(matches!(
        Smtp::new(SmtpConfig {
            host: "smtp.example.test".to_owned(),
            port: 25,
            security: Security::PlaintextLoopback,
            auth: None,
            timeout: Duration::from_secs(5),
        }),
        Err(EmailError::TlsRequired)
    ));
    assert!(matches!(
        Smtp::new(SmtpConfig {
            host: "127.0.0.1".to_owned(),
            port: 2525,
            security: Security::PlaintextLoopback,
            auth: Some(Authentication::Password {
                user: "u".to_owned(),
                password: "p".to_owned(),
            }),
            timeout: Duration::from_secs(5),
        }),
        Err(EmailError::TlsRequired)
    ));

    // Loopback stub server verifies handshake, accepts custom headers, and honors disconnect().
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (body_tx, mut body_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let server = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let body_tx = body_tx.clone();
            tokio::spawn(async move {
                let (input, mut output) = socket.into_split();
                let mut input = BufReader::new(input);
                if output.write_all(b"220 rust-smtp ready\r\n").await.is_err() {
                    return;
                }
                let mut line = String::new();
                while matches!(input.read_line(&mut line).await, Ok(n) if n > 0) {
                    let reply = if line.starts_with("EHLO ")
                        || line.starts_with("NOOP")
                        || line.starts_with("MAIL FROM:")
                        || line.starts_with("RCPT TO:")
                    {
                        "250 ok\r\n"
                    } else if line == "DATA\r\n" {
                        if output.write_all(b"354 go\r\n").await.is_err() {
                            return;
                        }
                        let mut received_body = String::new();
                        loop {
                            line.clear();
                            if !matches!(input.read_line(&mut line).await, Ok(n) if n > 0) {
                                return;
                            }
                            if line == ".\r\n" {
                                break;
                            }
                            received_body.push_str(&line);
                        }
                        let _ = body_tx.send(received_body);
                        "250 queued\r\n"
                    } else if line == "QUIT\r\n" {
                        let _ = output.write_all(b"221 bye\r\n").await;
                        break;
                    } else {
                        "250 ok\r\n"
                    };
                    if output.write_all(reply.as_bytes()).await.is_err() {
                        return;
                    }
                    line.clear();
                }
            });
        }
    });

    // STARTTLS required against a plaintext server maps to TlsRequired on both verify and send.
    let starttls = Smtp::new(SmtpConfig {
        host: "127.0.0.1".to_owned(),
        port,
        security: Security::StartTls,
        auth: None,
        timeout: Duration::from_secs(5),
    })
    .unwrap();
    assert_eq!(starttls.verify().await, Err(EmailError::TlsRequired));
    let mut single_tls = message("tls-needed");
    single_tls.cc = None;
    single_tls.bcc = None;
    assert_eq!(
        starttls.send_mail(single_tls).await.err(),
        Some(EmailError::TlsRequired)
    );

    // Closed port maps 1-recipient send to ConnectionFailed (not SendFailed).
    let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = closed_listener.local_addr().unwrap().port();
    drop(closed_listener);
    let closed_client = Smtp::new(SmtpConfig {
        host: "127.0.0.1".to_owned(),
        port: closed_port,
        security: Security::PlaintextLoopback,
        auth: None,
        timeout: Duration::from_secs(2),
    })
    .unwrap();
    let mut single_closed = message("unreachable");
    single_closed.cc = None;
    single_closed.bcc = None;
    assert_eq!(
        closed_client.send_mail(single_closed).await.err(),
        Some(EmailError::ConnectionFailed)
    );

    let client = Smtp::new(SmtpConfig {
        host: "127.0.0.1".to_owned(),
        port,
        security: Security::PlaintextLoopback,
        auth: None,
        timeout: Duration::from_secs(5),
    })
    .unwrap();
    client.verify().await.unwrap();

    // Subject newline, display-name newline, and forbidden headers are rejected before sending.
    let mut single = message("bad\nsubject");
    single.cc = None;
    single.bcc = None;
    assert_eq!(
        client.send_mail(single).await.err(),
        Some(EmailError::InvalidMessage)
    );
    let mut bad_name = message("clean");
    bad_name.cc = None;
    bad_name.bcc = None;
    bad_name.from = molecule_api::email::Address::Named {
        name: Some("Alice\r\nBcc: evil@example.test".to_owned()),
        address: "rust-sender@example.test".to_owned(),
    };
    assert_eq!(
        client.send_mail(bad_name).await.err(),
        Some(EmailError::InvalidMessage)
    );
    let mut single_ok = message("clean-headers");
    single_ok.cc = None;
    single_ok.bcc = None;
    single_ok.attachments.push(molecule_api::email::Attachment {
        filename: "inline.txt".to_owned(),
        content: Content::Text("68656c6c6f".to_owned()),
        content_type: Some("text/plain".to_owned()),
        encoding: Some("hex".to_owned()),
        cid: Some("<inline-id@example.test>".to_owned()),
    });
    let mut forbidden = http::HeaderMap::new();
    forbidden.insert("content-type", "text/evil".parse().unwrap());
    assert_eq!(
        client
            .send_mail_with_headers(single_ok.clone(), forbidden)
            .await
            .err(),
        Some(EmailError::InvalidMessage)
    );

    let mut custom = http::HeaderMap::new();
    custom.insert("in-reply-to", "<orig@example.test>".parse().unwrap());
    custom.append("x-trace", "one".parse().unwrap());
    custom.append("x-trace", "two".parse().unwrap());
    let result = client
        .send_mail_with_headers(single_ok.clone(), custom)
        .await
        .unwrap();
    assert_eq!(result.accepted, vec!["rust-recipient@example.test"]);
    assert!(result.message_id.is_some());

    // disconnect() is idempotent and prevents further verify/send calls.
    client.disconnect().await;
    client.disconnect().await;
    assert_eq!(client.verify().await, Err(EmailError::Disconnected));
    assert_eq!(
        client.send_mail(single_ok).await.err(),
        Some(EmailError::Disconnected)
    );

    let raw = tokio::time::timeout(Duration::from_secs(5), body_rx.recv())
        .await
        .unwrap()
        .unwrap()
        .to_ascii_lowercase();
    assert!(raw.contains("in-reply-to: <orig@example.test>"));
    assert!(raw.contains("x-trace: one"));
    assert!(raw.contains("x-trace: two"));
    assert!(raw.contains("content-id: <inline-id@example.test>"));
    assert!(!raw.contains("<<inline-id@example.test>>"));
    server.abort();
}
