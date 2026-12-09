use std::{fs, path::PathBuf, process::Command};

use molecule_api::paracrine::{AgentId, Message, Query, Store};
use molecule_api_paracrine_file::{FileStore, cli};
use serde_json::{Value, json};
use uuid::Uuid;

#[tokio::test]
async fn cli_and_provider_share_the_same_mailbox_and_receipts() {
    let temp = TestRoot::new();
    let run = |arguments: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_paracrine"))
            .env("PARACRINE_DIR", &temp.0)
            .args(arguments)
            .output()
            .unwrap()
    };
    let receive = ["recv", "--for", "rust-cli-target", "--unread"];
    assert_eq!(run(&receive).stdout, b"[]\n");
    let sent = run(&[
        "send",
        "--from",
        "rust-cli-sender",
        "--to",
        "rust-cli-target",
        "--subject",
        "Rust status",
        "--thread",
        "rust-thread",
        "Rust",
        "test",
    ]);
    assert!(sent.status.success());
    assert!(sent.stderr.is_empty());
    let message: Message = serde_json::from_slice(&sent.stdout).unwrap();
    assert_eq!(message.content.body, "Rust test");
    let encoded: Value = serde_json::from_slice(&sent.stdout).unwrap();
    let timestamp = encoded["sentAt"].as_str().unwrap();
    assert!(timestamp.ends_with('Z'));
    assert_eq!(timestamp.len(), "2026-12-09T00:00:00.000Z".len());

    let store = FileStore::open(&temp.0).await.unwrap();
    let receiver = AgentId::try_from("rust-cli-target".to_owned()).unwrap();
    let notes = store
        .receive(Query {
            recipient: receiver.clone(),
            since: None,
            unread_only: true,
            subject_prefix: Some("Rust stat".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(notes[0].id, message.id);
    let text = run(&[
        "recv",
        "--for",
        "rust-cli-target",
        "--since",
        "2025-01-01",
        "--text",
    ]);
    assert!(text.status.success());
    assert!(
        String::from_utf8(text.stdout)
            .unwrap()
            .contains(" — Rust status\nRust test")
    );
    assert_eq!(
        run(&["recv", "--for", "rust-cli-target", "--since", "2999-01-01"]).stdout,
        b"[]\n"
    );

    let ack = run(&["ack", "--for", "rust-cli-target", message.id.as_str()]);
    assert!(ack.status.success());
    assert_eq!(ack.stdout, b"acked 1 message(s) for rust-cli-target\n");
    assert_eq!(run(&receive).stdout, b"[]\n");
    let receipt = run(&["reads", message.id.as_str()]);
    assert!(receipt.status.success());
    let received: Value = serde_json::from_slice(&receipt.stdout).unwrap();
    let stored = store.reads(&message.id).await.unwrap();
    assert_eq!(received, serde_json::to_value(&stored[0]).unwrap());
    assert_eq!(received["by"], "rust-cli-target");

    let status = run(&["status"]);
    assert!(status.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&status.stdout).unwrap(),
        json!({"unreadableLegacyFiles": []})
    );
    assert_eq!(
        run(&["status", "--text"]).stdout,
        b"(no unreadable legacy files)\n"
    );
    assert_eq!(run(&["unknown"]).status.code(), Some(2));
    assert_eq!(
        run(&[
            "send",
            "--from",
            "rust-cli-sender",
            "--to",
            "rust-cli-target"
        ])
        .status
        .code(),
        Some(1)
    );
    store.close().await;
}

#[tokio::test]
async fn explicit_cli_root_shares_broadcast_and_filters_independently() {
    let temp = TestRoot::new();
    let args = |values: &[&str]| {
        values
            .iter()
            .map(|value| (*value).to_owned())
            .collect::<Vec<_>>()
    };
    let broadcast = cli::run(
        &args(&[
            "send",
            "Rust notice",
            "--from",
            "rust-cli-peer",
            "--to",
            "*",
            "--subject",
            "Rust notice",
        ]),
        Some(&temp.0),
    )
    .await
    .unwrap();
    let received = cli::run(
        &args(&["recv", "--for", "rust-cli-reader", "--prefix", "Rust no"]),
        Some(&temp.0),
    )
    .await
    .unwrap();
    assert_eq!(broadcast, received);
    assert_eq!(
        serde_json::from_str::<Value>(&broadcast[0]).unwrap()["to"],
        "*"
    );
    assert_eq!(
        cli::run(
            &args(&["recv", "--for", "rust-cli-reader", "--prefix", "unrelated"]),
            Some(&temp.0)
        )
        .await
        .unwrap(),
        ["[]"]
    );
}

struct TestRoot(PathBuf);

impl TestRoot {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!("rust-paracrine-cli-{}", Uuid::new_v4())))
    }
}

impl Drop for TestRoot {
    fn drop(&mut self) {
        if self.0.exists() {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }
}
