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
        (
            "reads/rust-legacy-broadcast/rust-other.delivered.json",
            json!({"at":"original recorded timestamp"}),
        ),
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
    assert_eq!(direct_reads[0].at.to_string(), "2025-04-05T14:00:00.000Z");
    let purged = MessageId::try_from("rust-purged".to_owned()).unwrap();
    assert_eq!(
        second.reads(&purged).await.unwrap()[0].at.to_string(),
        "1970-01-01T00:00:00.000Z"
    );
    let broadcast = MessageId::try_from("rust-legacy-broadcast".to_owned()).unwrap();
    let original_read = first.reads(&broadcast).await.unwrap();
    assert_eq!(original_read[0].by, "rust-other.delivered");
    assert_eq!(
        original_read[0].at.to_string(),
        "original recorded timestamp"
    );
    assert!(
        first
            .pending(&agent("rust-other.delivered"))
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        first.pending(&agent("rust-other")).await.unwrap(),
        ["rust-legacy-broadcast.json"]
    );
    let outstanding = second
        .claim_pending(&target, ClaimOptions::default())
        .await
        .unwrap();
    assert_eq!(outstanding.claims.len(), 1);
    assert_eq!(
        outstanding.claims[0].message.id.as_str(),
        "rust-legacy-broadcast"
    );
    let preserved = temp.0.join(format!("legacy-unreadable/{malformed}"));
    assert_eq!(
        first
            .status()
            .await
            .unwrap()
            .unreadable_legacy_files
            .as_slice(),
        [preserved.to_string_lossy().as_ref()]
    );
    assert_eq!(fs::read(preserved).unwrap(), unreadable);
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

#[tokio::test]
async fn file_claims_bound_each_index_probe_and_keep_the_claim_recipient_for_receipts() {
    let temp = TestRoot::new();
    let store = FileStore::open(&temp.0).await.unwrap();
    let sender = agent("rust-origin");
    let recipient = agent("rust-inbox");
    for target in [Recipient::Agent(recipient.clone()), Recipient::Broadcast] {
        for subject in ["Rust first", "Rust second"] {
            store
                .send(note(&sender, target.clone(), subject))
                .await
                .unwrap();
        }
    }
    let initial = store
        .claim_pending(&recipient, ClaimOptions::default())
        .await
        .unwrap();
    assert_eq!(initial.claims.len(), 4);
    assert_eq!(initial.hidden, 0);
    assert_eq!(
        initial.claims[0].message.content.to,
        Recipient::Agent(recipient.clone())
    );

    for target in [Recipient::Agent(recipient.clone()), Recipient::Broadcast] {
        for _ in 0..5 {
            store
                .send(note(&sender, target.clone(), "Rust pending"))
                .await
                .unwrap();
        }
    }
    let lease = ClaimOptions {
        limit: 1,
        lease_ms: 0,
        since: None,
    };
    let future = ClaimOptions {
        since: Some(Utc::now() + TimeDelta::days(1)),
        ..lease
    };
    assert!(
        store
            .claim_pending(&recipient, future)
            .await
            .unwrap()
            .claims
            .is_empty()
    );
    let zero = ClaimOptions { limit: 0, ..lease };
    assert_eq!(
        store.claim_pending(&recipient, zero).await.unwrap().hidden,
        0
    );

    let next = store.claim_pending(&recipient, lease).await.unwrap();
    assert_eq!(next.claims.len(), 1);
    // Two candidates from each of four probes, with one returned as a claim.
    assert_eq!(next.hidden, 7);
    let active = &next.claims[0];
    let original = &initial.claims[0];
    assert_eq!(active.message.id, original.message.id);
    assert_ne!(active.reference.claim_token, original.reference.claim_token);
    let actor = agent("rust-delivery-worker");
    store
        .acknowledge_claims(std::slice::from_ref(&original.reference), &actor)
        .await
        .unwrap();
    assert!(store.reads(&active.message.id).await.unwrap().is_empty());
    store
        .acknowledge_claims(std::slice::from_ref(&active.reference), &actor)
        .await
        .unwrap();
    let reads = store.reads(&active.message.id).await.unwrap();
    assert_eq!(reads[0].by, "rust-inbox.delivered");
    store.close().await;
}

#[tokio::test]
async fn file_reads_the_existing_backlog_and_matches_unicode_and_nul_subject_prefixes() {
    let temp = TestRoot::new();
    let store = FileStore::open(&temp.0).await.unwrap();
    let recipient = agent("rust-backlog");
    let sender = agent("rust-origin");
    let mut input = note(
        &sender,
        Recipient::Agent(recipient.clone()),
        "Rust 📨\0prefix",
    );
    input.body = "x".repeat(1024 * 1024 + 1);
    let sent = store.send(input).await.unwrap();
    let filtered = store
        .receive(Query {
            subject_prefix: Some("Rust 📨\0pre".into()),
            ..query(&recipient)
        })
        .await
        .unwrap();
    assert_eq!(filtered[0].id, sent.id);
    assert_eq!(filtered[0].content.body.len(), 1024 * 1024 + 1);
    let empty_prefix = store
        .receive(Query {
            subject_prefix: Some(String::new()),
            ..query(&recipient)
        })
        .await
        .unwrap();
    assert_eq!(empty_prefix.len(), 1);

    let options = SqliteConnectOptions::new().filename(temp.0.join("paracrine.sqlite"));
    let mut database = SqliteConnection::connect_with(&options).await.unwrap();
    sqlx::raw_sql("WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 10000)
        INSERT INTO messages(id,sender,recipient,body,sent_at,sent_ms)
        SELECT printf('rust-message-%05d',n),'rust-origin','rust-backlog','Rust note','1970-01-01T00:00:00.000Z',0 FROM sequence;
        INSERT INTO deliveries(message_id,recipient,state,sent_ms,selection_group)
        SELECT id,recipient,'pending',sent_ms,0 FROM messages WHERE sent_ms = 0;")
        .execute(&mut database).await.unwrap();
    database.close().await.unwrap();
    let messages = store.receive(query(&recipient)).await.unwrap();
    assert_eq!(messages.len(), 10_001);
    assert_eq!(messages[0].id.as_str(), "rust-message-00001");
    assert_eq!(messages.last().unwrap().id, sent.id);
    assert_eq!(store.pending(&recipient).await.unwrap().len(), 10_001);
    store.close().await;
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
