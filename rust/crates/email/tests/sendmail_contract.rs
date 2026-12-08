#![cfg(unix)]

use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    time::Duration,
};

use http::{HeaderMap, HeaderValue};
use molecule_api::email::{
    Address, Attachment, Content, EmailError, EmailTransport, Message, Recipients,
};
use molecule_api_email::{Sendmail, SendmailConfig};
use uuid::Uuid;

#[tokio::test]
async fn sendmail_passes_a_private_mime_message_and_full_envelope() {
    let work = Scratch::new();
    let args = work.0.join("argv");
    let mime = work.0.join("mime");
    let stub = work.script(
        "fixture-sendmail",
        &format!(
            "printf '%s\\n' \"$@\" > '{}'\ncat > '{}'\n",
            args.display(),
            mime.display()
        ),
    );
    let provider = Sendmail::new(SendmailConfig {
        path: stub,
        ..SendmailConfig::default()
    })
    .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("x-rust-fixture", HeaderValue::from_static("rust-sendmail"));
    let result = provider
        .send_mail_with_headers(message(), headers)
        .await
        .unwrap();
    assert_eq!(
        result.accepted,
        [
            "rust-recipient@example.test",
            "rust-copy@example.test",
            "rust-hidden@example.test"
        ]
    );
    assert!(result.rejected.is_empty());
    assert_eq!(
        result.response.as_deref(),
        Some("Messages queued for delivery")
    );
    let argv = fs::read_to_string(args).unwrap();
    assert_eq!(
        argv.lines().collect::<Vec<_>>(),
        [
            "-i",
            "-f",
            "rust-sender@example.test",
            "--",
            "rust-recipient@example.test",
            "rust-copy@example.test",
            "rust-hidden@example.test",
        ]
    );
    let raw = fs::read_to_string(mime).unwrap();
    assert!(raw.contains("Subject: Rust fixture"));
    assert!(raw.contains("Rust plain body"));
    assert!(raw.contains("<p>Rust HTML body</p>"));
    assert!(
        raw.contains("filename=\"rust-attachment.txt\"")
            || raw.contains("filename=rust-attachment.txt")
    );
    assert!(!raw.contains("rust-hidden@example.test"));
    assert!(!raw.contains("\r\n"));
    assert!(
        raw.to_ascii_lowercase()
            .contains("x-rust-fixture: rust-sendmail")
    );
    assert!(raw.contains(result.message_id.as_deref().unwrap()));
}

#[tokio::test]
async fn sendmail_classifies_exit_timeout_and_missing_binary_without_stderr() {
    let work = Scratch::new();
    let failing = work.script(
        "fixture-failure",
        "cat >/dev/null\nprintf 'rust-fixture-private' >&2\nexit 1\n",
    );
    let slow = work.script("fixture-timeout", "exec sleep 4\n");
    for (path, timeout, expected) in [
        (failing, Duration::from_secs(2), EmailError::SendFailed),
        (slow, Duration::from_millis(50), EmailError::Timeout),
        (
            work.0.join("absent"),
            Duration::from_secs(2),
            EmailError::ConnectionFailed,
        ),
    ] {
        let provider = Sendmail::new(SendmailConfig { path, timeout }).unwrap();
        let failure = provider.send_mail(message()).await.err().unwrap();
        assert_eq!(failure, expected);
        assert!(!failure.to_string().contains("rust-fixture-private"));
    }
    let stub = work.script("fixture-no-invalid", "exit 0\n");
    let provider = Sendmail::new(SendmailConfig {
        path: stub,
        ..SendmailConfig::default()
    })
    .unwrap();
    let mut invalid = message();
    invalid.attachments[0].content = Content::Text("rust-fixture-local-path".to_owned());
    invalid.attachments[0].encoding = Some("file".to_owned());
    assert_eq!(
        provider.send_mail(invalid).await.err(),
        Some(EmailError::InvalidMessage)
    );
}

fn message() -> Message {
    Message {
        from: Address::Named {
            name: Some("Rust Sender".to_owned()),
            address: "rust-sender@example.test".to_owned(),
        },
        to: Recipients::One(Address::Plain("rust-recipient@example.test".to_owned())),
        cc: Some(Recipients::One(Address::Plain(
            "rust-copy@example.test".to_owned(),
        ))),
        bcc: Some(Recipients::One(Address::Plain(
            "rust-hidden@example.test".to_owned(),
        ))),
        reply_to: None,
        subject: "Rust fixture".to_owned(),
        text: Some("Rust plain body".to_owned()),
        html: Some("<p>Rust HTML body</p>".to_owned()),
        attachments: vec![Attachment {
            filename: "rust-attachment.txt".to_owned(),
            content: Content::Bytes(b"Rust attachment".to_vec()),
            content_type: Some("text/plain".to_owned()),
            encoding: None,
            cid: None,
        }],
        subject_key: None,
        text_key: None,
        html_key: None,
    }
}

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("rust-sendmail-{}", Uuid::new_v4().simple()));
        fs::create_dir(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        Self(path)
    }

    fn script(&self, name: &str, contents: &str) -> PathBuf {
        let path = self.0.join(Path::new(name));
        fs::write(&path, format!("#!/bin/sh\n{contents}")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        path
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _result = fs::remove_dir_all(&self.0);
    }
}

#[tokio::test]
#[ignore = "requires the isolated Mailpit sendmail shim and dashboard port"]
async fn sendmail_submits_real_mime_to_isolated_mailpit() {
    let path =
        std::env::var_os("MOLECULE_TEST_SENDMAIL_PATH").expect("configure Mailpit sendmail shim");
    let dashboard = std::env::var("MOLECULE_TEST_MAILPIT_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let provider = Sendmail::new(SendmailConfig {
        path: PathBuf::from(path),
        timeout: Duration::from_secs(10),
    })
    .unwrap();
    let subject = format!("rust-sendmail-{}", Uuid::new_v4());
    let mut email = message();
    email.subject.clone_from(&subject);
    let result = provider.send_mail(email).await.unwrap();
    assert_eq!(result.accepted.len(), 3);
    let origin = format!("http://127.0.0.1:{dashboard}");
    let search: serde_json::Value =
        reqwest::get(format!("{origin}/api/v1/search?query=subject:{subject}"))
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
    let delivered = search["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["Subject"] == subject)
        .expect("find this sendmail delivery");
    assert_eq!(delivered["Attachments"], 1);
    let id = delivered["ID"].as_str().unwrap();
    let raw = reqwest::get(format!("{origin}/api/v1/message/{id}/raw"))
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(raw.contains(&subject));
    assert!(raw.contains(result.message_id.as_deref().unwrap()));
}
