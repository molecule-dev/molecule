use std::{path::PathBuf, sync::Arc, time::Duration};

#[cfg(unix)]
use std::{fs, time::SystemTime};

use chrono::{TimeDelta, Utc};
#[cfg(unix)]
use molecule_api::paracrine::{Error, MessageId};
use molecule_api::{
    bond::Registry,
    paracrine::{AgentId, PARACRINE, Purge, Query, Recipient, SendInput, Store, provider},
};
use molecule_api_paracrine_file::{ClaimOptions, FileStore};
use serde_json::json;
use sqlx::{Connection, SqliteConnection, sqlite::SqliteConnectOptions};
use uuid::Uuid;

#[tokio::test]
async fn file_mailboxes_keep_explicit_non_destructive_receipts_and_retention() {
    let temp = TestRoot::new();
    let store = Arc::new(FileStore::open(&temp.0).await.unwrap());
    let bonds = Registry::default();
    assert!(provider(&bonds).is_err());
    bonds.bond(PARACRINE, store.clone());
    let provider = provider(&bonds).unwrap();
    assert_eq!(provider.name(), "file");
    assert!(serde_json::from_value::<AgentId>(json!("rust/invalid")).is_err());
    let sender = agent("rust-sender");
    let target = agent("rust-target");
    let peer = agent("rust-peer");
    let direct = provider
        .send(note(
            &sender,
            Recipient::Agent(target.clone()),
            "Rust direct",
        ))
        .await
        .unwrap();
    let broadcast = provider
        .send(note(&sender, Recipient::Broadcast, "Rust broadcast"))
        .await
        .unwrap();
    let wire = serde_json::to_value(&direct).unwrap();
    assert_eq!(wire["from"], "rust-sender");
    assert_eq!(wire["to"], "rust-target");
    assert!(wire.get("content").is_none());
    let inbox = provider.receive(query(&target)).await.unwrap();
    assert_eq!(inbox.len(), 2);
    assert_eq!(inbox[0].id, direct.id);
    assert_eq!(inbox[1].id, broadcast.id);
    assert_eq!(
        provider.receive(query(&peer)).await.unwrap()[0].id,
        broadcast.id
    );
    let filtered = Query {
        subject_prefix: Some("Rust dir".into()),
        ..query(&target)
    };
    assert_eq!(provider.receive(filtered).await.unwrap().len(), 1);
    provider.ack(&direct.id, &target).await.unwrap();
    let first = provider.reads(&direct.id).await.unwrap();
    provider.ack(&direct.id, &target).await.unwrap();
    let receipts = provider.reads(&direct.id).await.unwrap();
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0].by, target.as_str());
    assert_eq!(receipts[0].at, first[0].at);
    let unread = Query {
        unread_only: true,
        ..query(&target)
    };
    assert_eq!(provider.receive(unread).await.unwrap()[0].id, broadcast.id);
    assert_eq!(provider.receive(query(&target)).await.unwrap().len(), 2);

    let before = Utc::now() + TimeDelta::seconds(1);
    assert_eq!(
        provider
            .purge(Purge {
                before,
                include_receipts: false
            })
            .await
            .unwrap(),
        2
    );
    assert!(provider.receive(query(&target)).await.unwrap().is_empty());
    assert_eq!(provider.reads(&direct.id).await.unwrap().len(), 1);
    let removable = provider
        .send(note(
            &sender,
            Recipient::Agent(target.clone()),
            "Rust remove",
        ))
        .await
        .unwrap();
    provider.ack(&removable.id, &target).await.unwrap();
    let before = Utc::now() + TimeDelta::seconds(1);
    assert_eq!(
        provider
            .purge(Purge {
                before,
                include_receipts: true
            })
            .await
            .unwrap(),
        1
    );
    assert!(provider.reads(&removable.id).await.unwrap().is_empty());
    store.close().await;
    let reopened = FileStore::open(&temp.0).await.unwrap();
    assert_eq!(reopened.reads(&direct.id).await.unwrap().len(), 1);
}

#[tokio::test]
async fn file_waits_for_a_fresh_sqlite_write_lock_before_enabling_wal() {
    let temp = TestRoot::new();
    std::fs::create_dir(&temp.0).unwrap();
    let options = SqliteConnectOptions::new()
        .filename(temp.0.join("paracrine.sqlite"))
        .create_if_missing(true);
    let mut existing = SqliteConnection::connect_with(&options).await.unwrap();
    let initial: String = sqlx::query_scalar("PRAGMA journal_mode")
        .fetch_one(&mut existing)
        .await
        .unwrap();
    assert_eq!(initial, "delete");
    let blocker = existing.begin_with("BEGIN IMMEDIATE").await.unwrap();
    let open = FileStore::open(&temp.0);
    tokio::pin!(open);
    assert!(
        tokio::time::timeout(Duration::from_millis(150), &mut open)
            .await
            .is_err()
    );
    blocker.commit().await.unwrap();
    let store = open.await.unwrap();
    existing.close().await.unwrap();
    let mut reopened = SqliteConnection::connect_with(&options).await.unwrap();
    let current: String = sqlx::query_scalar("PRAGMA journal_mode")
        .fetch_one(&mut reopened)
        .await
        .unwrap();
    assert_eq!(current, "wal");
    store.close().await;
}

#[cfg(unix)]
#[tokio::test]
async fn file_imports_legacy_mailboxes_once_and_preserves_receipts_and_unreadable_bytes() {
    let temp = TestRoot::new();
    let target = agent("rust-reader");
    let message = |id, recipient| {
        json!({"id":id,"from":"rust-origin","to":recipient,"body":"rust-legacy",
            "sentAt":"2025-04-05T14:00:00.000Z"})
    };
    let write = |relative: &str, content: &[u8]| {
        let path = temp.0.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, content).unwrap();
        path
    };
    fs::create_dir_all(temp.0.join("pending/rust-reader")).unwrap();
    for (path, value) in [
        (
            "messages/rust-reader/old-name.json",
            message("rust-legacy-direct", "rust-reader"),
        ),
        (
            "messages/*/rust-broadcast.json",
            message("rust-legacy-broadcast", "*"),
        ),
        (
            "messages/rust-reader/rust-misfiled.json",
            message("rust-misfiled", "rust-another"),
        ),
        ("reads/rust-legacy-direct/rust-reader.json", json!({})),
        ("reads/rust-purged/rust-reader.json", json!({})),
    ] {
        write(path, &serde_json::to_vec(&value).unwrap());
    }
    let malformed = "messages/rust-reader/rust-aged.json";
    let unreadable = b"rust-invalid-json{";
    let original = write(malformed, unreadable);
    assert!(matches!(
        FileStore::open(&temp.0).await,
        Err(Error::CorruptStore)
    ));
    assert_eq!(fs::read(&original).unwrap(), unreadable);
    fs::OpenOptions::new()
        .write(true)
        .open(&original)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(120))
        .unwrap();

    let (first, second) = tokio::join!(FileStore::open(&temp.0), FileStore::open(&temp.0));
    let first = first.unwrap();
    let second = second.unwrap();
    let messages = first.receive(query(&target)).await.unwrap();
    assert_eq!(messages.len(), 2);
    assert!(
        messages
            .iter()
            .all(|message| message.id.as_str() != "rust-misfiled")
    );
    let direct = MessageId::try_from("rust-legacy-direct".to_owned()).unwrap();
    let direct_reads = first.reads(&direct).await.unwrap();
    assert_eq!(direct_reads.len(), 1);
    assert_eq!(direct_reads[0].at.to_rfc3339(), "2025-04-05T14:00:00+00:00");
    let purged = MessageId::try_from("rust-purged".to_owned()).unwrap();
    assert_eq!(second.reads(&purged).await.unwrap()[0].at.timestamp(), 0);
    let outstanding = second
        .claim_pending(&target, ClaimOptions::default())
        .await
        .unwrap();
    assert_eq!(outstanding.claims.len(), 1);
    assert_eq!(
        outstanding.claims[0].message.id.as_str(),
        "rust-legacy-broadcast"
    );
    let preserved = format!("legacy-unreadable/{malformed}");
    assert_eq!(
        first.unreadable_legacy_files().await.unwrap().as_slice(),
        std::slice::from_ref(&preserved)
    );
    assert_eq!(fs::read(temp.0.join(preserved)).unwrap(), unreadable);
    assert!(!original.exists());
    first.close().await;
    second.close().await;

    write(
        "messages/rust-reader/rust-late.json",
        &serde_json::to_vec(&message("rust-late", "rust-reader")).unwrap(),
    );
    let reopened = FileStore::open(&temp.0).await.unwrap();
    assert_eq!(reopened.receive(query(&target)).await.unwrap().len(), 2);
    reopened.close().await;
}

#[tokio::test]
async fn file_claims_are_exclusive_across_connections_and_preserve_generation_ownership() {
    let temp = TestRoot::new();
    let first = FileStore::open(&temp.0).await.unwrap();
    let second = FileStore::open(&temp.0).await.unwrap();
    let sender = agent("rust-origin");
    let recipient = agent("rust-inbox");
    let broadcast = first
        .send(note(
            &sender,
            Recipient::Broadcast,
            "Rust earlier broadcast",
        ))
        .await
        .unwrap();
    let direct = first
        .send(note(
            &sender,
            Recipient::Agent(recipient.clone()),
            "Rust direct priority",
        ))
        .await
        .unwrap();
    let options = ClaimOptions {
        limit: 1,
        ..ClaimOptions::default()
    };
    let priority = first.claim_pending(&recipient, options).await.unwrap();
    assert_eq!(priority.hidden, 1);
    assert_eq!(priority.claims[0].message.id, direct.id);
    first
        .release_claims(std::slice::from_ref(&priority.claims[0].reference))
        .await
        .unwrap();
    let (left, right) = tokio::join!(
        first.claim_pending(&recipient, options),
        second.claim_pending(&recipient, options)
    );
    let first_claim = left
        .unwrap()
        .claims
        .into_iter()
        .chain(right.unwrap().claims)
        .collect::<Vec<_>>();
    assert_eq!(first_claim.len(), 2);
    assert_ne!(first_claim[0].message.id, first_claim[1].message.id);
    let original = first_claim
        .iter()
        .find(|claim| claim.message.id == direct.id)
        .unwrap();
    let broad = first_claim
        .iter()
        .find(|claim| claim.message.id == broadcast.id)
        .unwrap();
    assert!(first.pending(&recipient).await.unwrap().is_empty());
    first
        .release_claims(std::slice::from_ref(&original.reference))
        .await
        .unwrap();
    let pending = second.pending(&recipient).await.unwrap();
    assert_eq!(pending, [format!("{}.json", direct.id.as_str())]);
    let page = second.claim_pending(&recipient, options).await.unwrap();
    let active = &page.claims[0];
    assert_ne!(active.reference.claim_token, original.reference.claim_token);
    first
        .acknowledge_claims(std::slice::from_ref(&original.reference), &recipient)
        .await
        .unwrap();
    assert!(first.reads(&direct.id).await.unwrap().is_empty());
    first
        .acknowledge_claims(std::slice::from_ref(&active.reference), &recipient)
        .await
        .unwrap();
    second
        .acknowledge_claims(std::slice::from_ref(&broad.reference), &recipient)
        .await
        .unwrap();
    assert_eq!(
        second.reads(&direct.id).await.unwrap()[0].by,
        "rust-inbox.delivered"
    );
    assert_eq!(
        first.reads(&broadcast.id).await.unwrap()[0].by,
        "rust-inbox.delivered"
    );
    assert!(
        second
            .claim_pending(&recipient, options)
            .await
            .unwrap()
            .claims
            .is_empty()
    );
}

fn agent(value: &str) -> AgentId {
    value.to_owned().try_into().unwrap()
}

fn note(from: &AgentId, to: Recipient, subject: &str) -> SendInput {
    SendInput {
        from: from.clone(),
        to,
        subject: Some(subject.to_owned()),
        body: "Rust local mailbox fixture".into(),
        thread_id: None,
    }
}

fn query(recipient: &AgentId) -> Query {
    Query {
        recipient: recipient.clone(),
        since: None,
        unread_only: false,
        subject_prefix: None,
    }
}

struct TestRoot(PathBuf);

impl TestRoot {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!("rust-paracrine-{}", Uuid::new_v4())))
    }
}

impl Drop for TestRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
