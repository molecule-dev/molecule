use std::{
    collections::BTreeMap,
    panic::{AssertUnwindSafe, catch_unwind},
    path::Path,
    process::Command,
    time::Duration,
};

use chrono::Utc;
use molecule_api::{
    cache::{CACHE, Options},
    database::{Cell, Database, ErrorKind, Parameter, QueryResult},
    email::{EMAILS, EmailError, Message as Email},
    logger::{Entry, LOGGER, Level},
    queue::{Message, QUEUE, QueueError, QueueName, ReceiveOptions},
};
use molecule_api_testing::{
    DatabaseEvent, Device, MockDatabase, Session, Spy, TestBonds, User, WaitOptions, create_many,
    deferred, expect_error, random_string, random_uuid, wait, wait_for,
};
use serde_json::{Map, Value, json};
use tokio::time::{Instant, sleep};

#[test]
fn fixtures_are_independent_and_support_typed_overrides_and_indexed_batches() {
    let user = User {
        name: Some("Rust Fixture".to_owned()),
        ..User::default()
    };
    let device = Device {
        user_id: user.id,
        ..Device::default()
    };
    let session = Session {
        device_id: device.id,
        user_id: user.id,
        ..Session::default()
    };
    assert_ne!(User::default().id, user.id);
    assert_eq!(random_uuid().get_version_num(), 4);
    assert!(user.username.starts_with("rust-user-"));
    assert!(
        user.email
            .as_deref()
            .unwrap()
            .ends_with("@test.molecule.dev")
    );
    assert_eq!(user.created_at, user.updated_at);
    let precise = User {
        created_at: "2026-12-08T15:40:00.000000001Z".parse().unwrap(),
        ..user.clone()
    };
    assert_eq!(
        json!(precise)["createdAt"],
        "2026-12-08T15:40:00.000000001Z"
    );
    assert_eq!(device.platform, "web");
    assert!(session.token.starts_with("rust-test-token-"));
    let remaining = session.expires_at.signed_duration_since(Utc::now());
    assert!((6..=7).contains(&remaining.num_days()));
    assert_eq!(create_many(3, |index| index * 2), [0, 2, 4]);
    assert!(random_string(0).is_empty());
    let generated = random_string(1024);
    assert_eq!(generated.len(), 1024);
    assert!(generated.bytes().all(|byte| byte.is_ascii_alphanumeric()));
}

#[tokio::test]
#[ignore = "requires installing the published Molecule testing package"]
async fn fixtures_and_database_mocks_match_the_published_testing_contract() {
    let module = std::env::var_os("MOLECULE_TEST_FIXTURES_JS_MODULE")
        .expect("set MOLECULE_TEST_FIXTURES_JS_MODULE to the published entry");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/testing-reference.mjs");
    let output = Command::new("node")
        .arg(fixture)
        .arg(module)
        .env("TZ", "UTC")
        .output()
        .unwrap();
    assert!(output.status.success(), "published testing fixture failed");
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();

    let user = User {
        id: "c0000000-0000-4000-8000-000000000001".parse().unwrap(),
        username: "rust-user".into(),
        email: Some("rust-user@example.test".into()),
        name: Some("Rust Fixture".into()),
        created_at: "2026-12-08T15:40:00Z".parse().unwrap(),
        updated_at: "2026-12-08T15:40:01.127Z".parse().unwrap(),
    };
    let device = Device {
        id: "c0000000-0000-4000-8000-000000000002".parse().unwrap(),
        user_id: user.id,
        platform: "web".into(),
        created_at: user.created_at,
        updated_at: user.updated_at,
    };
    let session = Session {
        user_id: user.id,
        device_id: device.id,
        token: "rust-fixture-session".into(),
        expires_at: "2026-12-15T15:40:00Z".parse().unwrap(),
    };
    let default_times = [
        json!(User::default())["createdAt"].clone(),
        json!(Device::default())["updatedAt"].clone(),
        json!(Session::default())["expiresAt"].clone(),
    ];
    let milliseconds = default_times.map(|value| {
        value.as_str().is_some_and(|value| {
            value.len() == 24 && value.as_bytes()[19] == b'.' && value.ends_with('Z')
        })
    });

    let pool = MockDatabase::default();
    let result = |number| QueryResult {
        rows: vec![BTreeMap::from([("value".into(), Cell::Integer(number))])],
        row_count: Some(1),
        ..QueryResult::default()
    };
    pool.set_query_result(result(9));
    pool.set_query_result_once(result(1));
    pool.set_query_result_once(result(2));
    let mut connection = pool.connect().await.unwrap();
    let mut transaction = pool.begin().await.unwrap();
    let calls = [
        pool.query("SELECT rust_pool", &[Parameter::Text("rust-first")])
            .await
            .unwrap(),
        connection
            .query("SELECT rust_connection", &[])
            .await
            .unwrap(),
        transaction
            .query("SELECT rust_transaction", &[])
            .await
            .unwrap(),
        pool.query("SELECT rust_fallback", &[]).await.unwrap(),
    ];
    let normalize = |item: QueryResult| {
        let rows: Vec<_> = item
            .rows
            .iter()
            .map(|row| {
                let Cell::Integer(value) = row["value"] else {
                    panic!("fixture row should hold the configured integer");
                };
                json!({"value": value})
            })
            .collect();
        json!({"rows": rows, "rowCount": item.row_count})
    };
    let results = calls.map(normalize);
    let queries: Vec<_> = pool
        .queries()
        .iter()
        .map(|item| json!({"text": item.sql,"values": item.values}))
        .collect();
    pool.reset();
    let empty = pool.query("SELECT rust_empty", &[]).await.unwrap();
    let after_reset = normalize(empty);
    assert_eq!(
        json!({"user":user,"device":device,"session":session,"milliseconds":milliseconds,"batch":create_many(3, |index| index*2),"results":results,"queries":queries,"afterReset":after_reset}),
        reference
    );
}

#[tokio::test(start_paused = true)]
async fn awaitable_helpers_poll_the_deadline_and_keep_calls_that_panic() {
    let before = Instant::now();
    wait(Duration::from_millis(5)).await;
    assert_eq!(Instant::now() - before, Duration::from_millis(5));

    let deadline = Instant::now() + Duration::from_millis(50);
    wait_for(
        || async { Instant::now() >= deadline },
        WaitOptions {
            timeout: Duration::from_millis(50),
            poll_interval: Duration::from_millis(17),
        },
    )
    .await
    .unwrap();
    assert!(
        wait_for(
            || async {
                sleep(Duration::from_secs(10)).await;
                false
            },
            WaitOptions {
                timeout: Duration::from_millis(10),
                ..WaitOptions::default()
            }
        )
        .await
        .is_err()
    );
    let (resolve, pending) = deferred::<u32, &'static str>();
    resolve.send(Ok(37)).unwrap();
    assert_eq!(pending.await.unwrap(), Ok(37));
    let (reject, pending) = deferred::<u32, &str>();
    reject.send(Err("rust rejected fixture")).unwrap();
    assert_eq!(
        expect_error(async { pending.await.unwrap() }).await,
        "rust rejected fixture"
    );

    let spy = Spy::new(|argument: i32| {
        assert!(argument >= 0, "rust spy panic fixture");
        argument + 1
    });
    assert_eq!(spy.call(8), 9);
    let failed = catch_unwind(AssertUnwindSafe(|| spy.call(-1)));
    assert!(failed.is_err());
    assert_eq!(spy.call_count(), 2);
    let calls = spy.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].arguments, 8);
    assert_eq!(calls[0].returned, Some(9));
    assert_eq!(calls[1].arguments, -1);
    assert_eq!(calls[1].returned, None);
    spy.reset();
    assert!(spy.calls().is_empty());
    assert_eq!(spy.call_count(), 0);
}

#[tokio::test]
async fn resetting_one_registry_retires_queue_handles_and_clears_only_that_fixture() {
    let first = TestBonds::default();
    let second = TestBonds::default();
    let name = QueueName::new("codex-test-rust-mock-reset").unwrap();
    let first_queue = first.registry.require(QUEUE).unwrap();
    let old = first_queue.queue(name.clone()).await.unwrap();
    old.send(Message::new(json!("rust-first"))).await.unwrap();
    let other = second
        .registry
        .require(QUEUE)
        .unwrap()
        .queue(name.clone())
        .await
        .unwrap();
    other.send(Message::new(json!("rust-other"))).await.unwrap();
    let first_cache = first.registry.require(CACHE).unwrap();
    let other_cache = second.registry.require(CACHE).unwrap();
    first_cache
        .set("rust-reset", json!(1), Options::default())
        .await
        .unwrap();
    other_cache
        .set("rust-reset", json!(2), Options::default())
        .await
        .unwrap();
    first.database.query("SELECT 1", &[]).await.unwrap();

    first.reset();

    assert!(first.database.queries().is_empty());
    assert_eq!(old.size().await, Err(QueueError::Closed));
    assert!(first_queue.list_queues().await.unwrap().is_empty());
    assert_eq!(
        first_queue.queue(name).await.unwrap().size().await.unwrap(),
        0
    );
    assert_eq!(other.size().await.unwrap(), 1);
    assert_eq!(first_cache.get("rust-reset").await.unwrap(), None);
    assert_eq!(other_cache.get("rust-reset").await.unwrap(), Some(json!(2)));
}

#[tokio::test]
async fn mock_database_uses_one_fifo_for_pool_connections_and_nested_transactions() {
    let database = MockDatabase::default();
    let result = |number| QueryResult {
        rows: vec![BTreeMap::from([(
            "value".to_owned(),
            Cell::Integer(number),
        )])],
        row_count: Some(1),
        ..QueryResult::default()
    };
    database.set_query_result(result(8));
    database.set_query_result_once(result(1));
    database.set_query_result_once(result(2));
    database.fail_next(ErrorKind::UniqueViolation);

    let result = database
        .query("SELECT $1", &[Parameter::Text("rust-value")])
        .await
        .unwrap();
    assert_eq!(result.rows[0]["value"], Cell::Integer(1));
    let mut connection = database.connect().await.unwrap();
    let result = connection.query("SELECT value", &[]).await.unwrap();
    assert_eq!(result.rows[0]["value"], Cell::Integer(2));
    let mut transaction = database.begin().await.unwrap();
    let error = transaction.query("INSERT fixture", &[]).await.unwrap_err();
    assert_eq!(error.kind(), ErrorKind::UniqueViolation);
    {
        let mut nested = transaction.begin_nested().await.unwrap();
        assert_eq!(
            nested.query("SELECT fixture", &[]).await.unwrap().rows[0]["value"],
            Cell::Integer(8)
        );
    }
    transaction.commit().await.unwrap();
    assert_eq!(
        database.query("SELECT fixture", &[]).await.unwrap().rows[0]["value"],
        Cell::Integer(8)
    );

    let queries = database.queries();
    assert_eq!(queries.len(), 5);
    assert_eq!(queries[0].sql, "SELECT $1");
    assert_eq!(queries[0].values, [json!("rust-value")]);
    assert_eq!(
        database.events(),
        [
            DatabaseEvent::Connect,
            DatabaseEvent::Begin,
            DatabaseEvent::Savepoint,
            DatabaseEvent::Rollback,
            DatabaseEvent::Commit,
        ]
    );
    database.close().await;
    assert_eq!(
        database
            .query("SELECT fixture", &[])
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Connection
    );
    database.reset();
    assert!(database.queries().is_empty());
    assert!(database.events().is_empty());
    assert_eq!(
        database.query("SELECT 0", &[]).await.unwrap().row_count,
        Some(0)
    );
}

#[tokio::test]
async fn test_bonds_isolate_email_logs_queues_and_cache_between_registries() {
    let first = TestBonds::default();
    let second = TestBonds::default();
    let email = first.registry.require(EMAILS).unwrap();
    let message: Email = serde_json::from_value(json!({
        "from":"rust-sender@example.test",
        "to":["rust-recipient@example.test", {"name":"Rust Fixture","address":"rust-named@example.test"}],
        "subject":"Rust synthetic message",
    })).unwrap();
    first.email.fail_next(EmailError::SendFailed);
    assert!(matches!(
        email.send_mail(message.clone()).await,
        Err(EmailError::SendFailed)
    ));
    let delivered = email.send_mail(message).await.unwrap();
    assert_eq!(
        delivered.accepted,
        ["rust-recipient@example.test", "rust-named@example.test"]
    );
    assert!(delivered.message_id.unwrap().starts_with("rust-mock-"));
    assert_eq!(first.email.sent().len(), 1);
    assert!(second.email.sent().is_empty());

    let log = first.registry.require(LOGGER).unwrap();
    log.emit(Entry {
        level: Level::Info,
        message: "rust log",
        fields: &Map::new(),
    });
    assert_eq!(first.logger.by_level(Level::Info).len(), 1);
    assert!(second.logger.logs().is_empty());
    first.logger.reset();
    assert!(first.logger.logs().is_empty());

    let cache = first.registry.require(CACHE).unwrap();
    cache
        .set("rust-cache", json!(41), Options::default())
        .await
        .unwrap();
    assert!(
        !second
            .registry
            .require(CACHE)
            .unwrap()
            .has("rust-cache")
            .await
            .unwrap()
    );

    let queue_name = QueueName::new("codex-test-rust-testing-bonds").unwrap();
    let queue = first
        .registry
        .require(QUEUE)
        .unwrap()
        .queue(queue_name.clone())
        .await
        .unwrap();
    queue
        .send(Message::new(json!({"fixture":"rust-message"})))
        .await
        .unwrap();
    let delivery = queue
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(delivery.body, json!({"fixture":"rust-message"}));
    delivery.ack().await.unwrap();
    assert_eq!(queue.size().await.unwrap(), 0);
    assert!(
        second
            .registry
            .require(QUEUE)
            .unwrap()
            .list_queues()
            .await
            .unwrap()
            .is_empty()
    );
}
