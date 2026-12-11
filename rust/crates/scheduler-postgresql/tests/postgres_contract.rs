use std::{
    net::TcpListener, num::NonZeroU16, path::Path, process::Stdio, sync::Arc, time::Duration,
};

use molecule_api::scheduler::{RunLock, RunOutcome, ScheduledTask, SchedulerProvider, TaskFuture};
use molecule_api_scheduler_default::Options as TimerOptions;
use molecule_api_scheduler_postgresql::{
    DEFAULT_LOCK_CLASS, LockErrorPolicy, Options, PostgresRunLock, advisory_key, provider,
};
use sqlx::{Connection, PgConnection, postgres::PgConnectOptions};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::Notify,
    time::timeout,
};
use tokio_util::sync::CancellationToken;

#[test]
fn scheduler_lock_keys_match_typescript_utf16_fixtures() {
    assert_eq!(advisory_key("rust-contract"), 1_723_827_854);
    assert_eq!(advisory_key("rust-💊"), 1_430_032_772);
    assert_eq!(advisory_key("rust-月"), 1_736_150_561);
    assert_eq!(advisory_key(""), 1_083_068_130);
}

#[tokio::test]
async fn unreachable_postgresql_lock_store_skips_handlers_by_default() {
    let temporary_listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = temporary_listener.local_addr().unwrap().port();
    drop(temporary_listener);
    let unavailable = PgConnectOptions::new()
        .host("127.0.0.1")
        .port(port)
        .database("rust-scheduler-unreachable");
    let options = Options {
        acquire_timeout: Duration::from_millis(150),
        ..Options::default()
    };
    let lock = PostgresRunLock::new(unavailable.clone(), options);
    assert_eq!(
        lock.run_exclusive(
            "rust-unreachable",
            never_run(),
            Duration::from_secs(1),
            CancellationToken::new(),
        )
        .await,
        RunOutcome::Skipped,
    );
    let fallback = PostgresRunLock::new(
        unavailable,
        Options {
            on_lock_error: LockErrorPolicy::RunUncoordinated,
            ..options
        },
    );
    assert_eq!(
        fallback
            .run_exclusive(
                "rust-uncoordinated",
                succeeds(),
                Duration::ZERO,
                CancellationToken::new()
            )
            .await,
        RunOutcome::Ran(Ok(())),
    );
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert_eq!(
        fallback
            .run_exclusive("rust-cancelled", never_run(), Duration::ZERO, cancelled)
            .await,
        RunOutcome::Skipped,
    );
    fallback.close().await;
    assert_eq!(
        fallback
            .run_exclusive(
                "rust-closed",
                never_run(),
                Duration::ZERO,
                CancellationToken::new()
            )
            .await,
        RunOutcome::Skipped,
    );
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed test database"]
async fn postgres_live_lock_blocks_typescript_sessions_and_other_runners_until_release() {
    let config = live_options();
    let name = "rust-scheduler-lock-window";
    let (first, second) = (
        Arc::new(PostgresRunLock::new(config.clone(), Options::default())),
        PostgresRunLock::new(config.clone(), Options::default()),
    );
    let mut external = PgConnection::connect_with(&config)
        .await
        .expect("connect to scheduler test database");
    let cancellation = CancellationToken::new();
    let (entered, finish) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let run = {
        let (first, entered, finish, cancellation) = (
            Arc::clone(&first),
            Arc::clone(&entered),
            Arc::clone(&finish),
            cancellation.clone(),
        );
        tokio::spawn(async move {
            first
                .run_exclusive(
                    name,
                    Box::pin(async move {
                        entered.notify_one();
                        finish.notified().await;
                        Ok(())
                    }),
                    Duration::from_secs(60),
                    cancellation,
                )
                .await
        })
    };
    timeout(Duration::from_secs(5), entered.notified())
        .await
        .unwrap();
    assert!(!session_can_claim(&mut external, name).await);
    assert_eq!(
        second
            .run_exclusive(name, never_run(), Duration::ZERO, CancellationToken::new())
            .await,
        RunOutcome::Skipped,
    );
    let independent = PostgresRunLock::new(
        config,
        Options {
            class_id: DEFAULT_LOCK_CLASS + 1,
            ..Options::default()
        },
    );
    assert_eq!(
        independent
            .run_exclusive(name, succeeds(), Duration::ZERO, CancellationToken::new())
            .await,
        RunOutcome::Ran(Ok(()))
    );

    finish.notify_one();
    assert_eq!(run.await.unwrap(), RunOutcome::Ran(Ok(())));
    assert!(!session_can_claim(&mut external, name).await);
    assert_eq!(
        first
            .run_exclusive(name, never_run(), Duration::ZERO, CancellationToken::new())
            .await,
        RunOutcome::Skipped,
    );

    cancellation.cancel();
    timeout(Duration::from_secs(5), async {
        while !session_can_claim(&mut external, name).await {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    sqlx::query("SELECT pg_advisory_lock($1, $2)")
        .bind(DEFAULT_LOCK_CLASS)
        .bind(advisory_key(name))
        .execute(&mut external)
        .await
        .expect("take an advisory lock using the TypeScript query");
    assert_eq!(
        second
            .run_exclusive(name, never_run(), Duration::ZERO, CancellationToken::new())
            .await,
        RunOutcome::Skipped,
    );
    external
        .close()
        .await
        .expect("close external scheduler session");
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed test database"]
async fn postgres_live_lock_releases_failed_runs_and_drops_held_windows_on_close() {
    let config = live_options();
    let lock = PostgresRunLock::new(
        config.clone(),
        Options {
            max_connections: NonZeroU16::new(1).unwrap(),
            on_lock_error: LockErrorPolicy::RunUncoordinated,
            ..Options::default()
        },
    );
    let mut external = PgConnection::connect_with(&config)
        .await
        .expect("connect to scheduler test database");
    let name = "rust-scheduler-lock-close";
    assert_eq!(
        lock.run_exclusive(
            name,
            Box::pin(async { Err("failed fixture".to_owned()) }),
            Duration::from_secs(60),
            CancellationToken::new(),
        )
        .await,
        RunOutcome::Ran(Err("failed fixture".to_owned())),
    );
    assert!(session_can_claim(&mut external, name).await);
    assert_eq!(
        lock.run_exclusive(
            name,
            succeeds(),
            Duration::from_secs(60),
            CancellationToken::new(),
        )
        .await,
        RunOutcome::Ran(Ok(())),
    );
    assert!(!session_can_claim(&mut external, name).await);
    assert_eq!(
        lock.run_exclusive(
            "rust-scheduler-saturated",
            never_run(),
            Duration::ZERO,
            CancellationToken::new(),
        )
        .await,
        RunOutcome::Skipped,
    );
    timeout(Duration::from_secs(5), lock.close()).await.unwrap();
    assert!(session_can_claim(&mut external, name).await);
    assert_eq!(
        lock.run_exclusive(name, never_run(), Duration::ZERO, CancellationToken::new())
            .await,
        RunOutcome::Skipped,
    );
}

#[tokio::test]
#[ignore = "requires a rust-prefixed live PostgreSQL database and the published Node scheduler"]
async fn postgres_live_lock_interoperates_with_the_published_node_scheduler() {
    let module = std::env::var_os("MOLECULE_TEST_POSTGRES_SCHEDULER_JS_MODULE")
        .expect("set MOLECULE_TEST_POSTGRES_SCHEDULER_JS_MODULE to the published scheduler entry");
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/postgres-scheduler-reference.mjs");
    let class_id = DEFAULT_LOCK_CLASS + 197;
    let lock = PostgresRunLock::new(
        live_options(),
        Options {
            class_id,
            ..Options::default()
        },
    );
    let name = "rust-published-scheduler-coordination";
    let mut node = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env(
            "MOLECULE_TEST_POSTGRESQL_URL",
            std::env::var_os("MOLECULE_TEST_POSTGRESQL_URL").unwrap(),
        )
        .arg(fixture)
        .arg(module)
        .arg(name)
        .arg(class_id.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut commands = node.stdin.take().unwrap();
    let mut replies = BufReader::new(node.stdout.take().unwrap()).lines();

    timeout(Duration::from_secs(15), async {
        commands.write_all(b"hold\n").await.unwrap();
        assert_eq!(replies.next_line().await.unwrap().as_deref(), Some("held"));
        assert_eq!(
            lock.run_exclusive(name, never_run(), Duration::ZERO, CancellationToken::new())
                .await,
            RunOutcome::Skipped,
        );
        commands.write_all(b"release\n").await.unwrap();
        assert_eq!(
            replies.next_line().await.unwrap().as_deref(),
            Some("released")
        );

        let cancellation = CancellationToken::new();
        let hold = Duration::from_secs(60);
        assert_eq!(
            lock.run_exclusive(name, succeeds(), hold, cancellation.clone())
                .await,
            RunOutcome::Ran(Ok(())),
        );
        commands.write_all(b"attempt\n").await.unwrap();
        assert_eq!(
            replies.next_line().await.unwrap().as_deref(),
            Some("skipped")
        );

        cancellation.cancel();
        lock.close().await;
        commands.write_all(b"attempt\n").await.unwrap();
        assert_eq!(replies.next_line().await.unwrap().as_deref(), Some("ran"));
        commands.write_all(b"failure-policies\n").await.unwrap();
        assert_eq!(
            replies.next_line().await.unwrap().as_deref(),
            Some("skipped,ran,closed")
        );
        commands.write_all(b"scheduler-lifecycle\n").await.unwrap();
        assert_eq!(
            replies.next_line().await.unwrap().as_deref(),
            Some("restarted")
        );

        let scheduler = provider(
            tokio::runtime::Handle::current(),
            TimerOptions { stagger_ms: 0 },
            live_options(),
            Options {
                class_id,
                ..Options::default()
            },
        );
        let name = format!("{name}-timer");
        scheduler.schedule(
            ScheduledTask::new(&name, Duration::from_millis(500), || async { Ok(()) }).unwrap(),
        );
        for total in [1, 2] {
            scheduler.start();
            let mut status = scheduler.get_status(&name).unwrap();
            while status.total_runs < total {
                tokio::time::sleep(Duration::from_millis(5)).await;
                status = scheduler.get_status(&name).unwrap();
            }
            assert_eq!(status.total_runs, total);
            assert_eq!(status.total_failures, 0);
            assert!(
                status.last_error.is_none()
                    && status.last_success_at.is_some()
                    && status.next_run_at.is_some()
            );
            scheduler.stop();
            assert!(scheduler.get_status(&name).unwrap().next_run_at.is_none());
        }
        assert!(scheduler.unschedule(&name));
        assert!(scheduler.get_all_statuses().is_empty());
        drop(commands);
        assert!(node.wait().await.unwrap().success());
    })
    .await
    .expect("published scheduler completed the isolated lock exchange");
}

fn live_options() -> PgConnectOptions {
    let value =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("configure scheduler test database");
    let config: PgConnectOptions = value.parse().expect("valid PostgreSQL settings");
    assert!(
        config
            .get_database()
            .is_some_and(|db| db.starts_with("rust-"))
    );
    config
}

fn succeeds() -> TaskFuture {
    Box::pin(async { Ok(()) })
}

fn never_run() -> TaskFuture {
    Box::pin(async { panic!("a skipped scheduler handler ran") })
}

async fn session_can_claim(connection: &mut PgConnection, name: &str) -> bool {
    let key = advisory_key(name);
    let acquired: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock($1, $2)")
        .bind(DEFAULT_LOCK_CLASS)
        .bind(key)
        .fetch_one(&mut *connection)
        .await
        .expect("check advisory lock");
    if acquired {
        let released: bool = sqlx::query_scalar("SELECT pg_advisory_unlock($1, $2)")
            .bind(DEFAULT_LOCK_CLASS)
            .bind(key)
            .fetch_one(connection)
            .await
            .expect("release fixture advisory lock");
        assert!(released);
    }
    acquired
}
