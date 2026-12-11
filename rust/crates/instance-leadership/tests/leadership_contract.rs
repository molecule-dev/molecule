use std::{
    future::pending,
    path::Path,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::{
    bond::Registry,
    instance_leadership::{
        INSTANCE_LEADERSHIP, InstanceLeadershipProvider, LeaderLockFactory, LeaderLockSession,
        LeadershipHooks, LeadershipState, LockError, is_leader, release, state,
    },
};
use molecule_api_instance_leadership_postgresql::{
    DEFAULT_LOCK_ID, Leadership, Options, PostgresLockFactory, PostgresSession,
};
use sqlx::{Connection, PgConnection, postgres::PgConnectOptions};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    runtime::Handle,
    sync::Notify,
    time::{Instant, sleep, timeout},
};

#[tokio::test]
async fn missing_bond_is_follower_and_release_cancels_an_inflight_factory() {
    let registry = Registry::default();
    assert_eq!(state(&registry), LeadershipState::Follower);
    assert!(!is_leader(&registry));
    release(&registry).await;

    let started = Arc::new(Notify::new());
    let factory = Arc::new(PendingFactory {
        started: Arc::clone(&started),
    });
    let leader = Arc::new(Leadership::new(
        Handle::current(),
        factory,
        Options::default(),
    ));
    registry.bond(INSTANCE_LEADERSHIP, leader);
    let provider = registry.require(INSTANCE_LEADERSHIP).unwrap();
    let unused_hooks = || {
        LeadershipHooks::new(
            || async { panic!("unavailable lock should never start singleton work") },
            || async { panic!("unavailable lock should never stop singleton work") },
        )
    };
    provider.acquire(unused_hooks());
    timeout(Duration::from_secs(2), started.notified())
        .await
        .unwrap();
    provider.acquire(unused_hooks());
    timeout(Duration::from_secs(2), release(&registry))
        .await
        .unwrap();
    provider.acquire(unused_hooks());
    assert_eq!(state(&registry), LeadershipState::Stopped);
}

#[tokio::test]
async fn failed_startup_stops_work_and_retries_on_a_fresh_lock() {
    let starts = Arc::new(AtomicUsize::new(0));
    let stops = Arc::new(AtomicUsize::new(0));
    let delay_reads = Arc::new(AtomicUsize::new(0));
    let leadership = Leadership::new(
        Handle::current(),
        Arc::new(ImmediateFactory),
        Options::default(),
    )
    .with_retry_resolver({
        let delay_reads = delay_reads.clone();
        move || {
            delay_reads.fetch_add(1, Ordering::SeqCst);
            Duration::ZERO
        }
    });
    let callbacks = {
        let (starts, stops) = (Arc::clone(&starts), Arc::clone(&stops));
        LeadershipHooks::new(
            move || {
                let starts = Arc::clone(&starts);
                async move {
                    let previous = starts.fetch_add(1, Ordering::SeqCst);
                    if previous == 0 {
                        Err(LockError)
                    } else {
                        Ok(())
                    }
                }
            },
            move || {
                let stops = Arc::clone(&stops);
                async move {
                    stops.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                }
            },
        )
    };
    let started = Instant::now();
    leadership.acquire(callbacks);
    wait_until(|| starts.load(Ordering::SeqCst) == 2).await;
    assert_eq!(delay_reads.load(Ordering::SeqCst), 1);
    assert!(started.elapsed() >= Duration::from_millis(50));
    assert_eq!(stops.load(Ordering::SeqCst), 1);
    assert!(leadership.is_leader());
    leadership.release().await;
    assert_eq!(stops.load(Ordering::SeqCst), 2);
    assert_eq!(leadership.state(), LeadershipState::Stopped);
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed test database"]
async fn postgres_leadership_fails_over_after_only_the_isolated_owner_session_ends() {
    let base = live_options();
    let tag = format!("rust-leadership-{}", std::process::id());
    let lock_id = (i64::from(std::process::id()) << 32) + 8_675_310;
    let first_name = format!("{tag}-first");
    let second_name = format!("{tag}-second");
    let mut observer = PgConnection::connect_with(&base)
        .await
        .expect("connect to leadership fixture database");
    let first = Leadership::new(
        Handle::current(),
        Arc::new(PostgresLockFactory::new(
            base.clone().application_name(&first_name),
            lock_id,
        )),
        Options {
            retry_interval: Duration::from_millis(50),
            ..Options::default()
        },
    );
    let second = Leadership::new(
        Handle::current(),
        Arc::new(PostgresLockFactory::new(
            base.application_name(&second_name),
            lock_id,
        )),
        Options {
            retry_interval: Duration::from_millis(50),
            ..Options::default()
        },
    );
    let (first_starts, first_stops) =
        (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let (second_starts, second_stops) =
        (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));

    first.acquire(counting_hooks(&first_starts, &first_stops));
    wait_until(|| first_starts.load(Ordering::SeqCst) == 1).await;
    second.acquire(counting_hooks(&second_starts, &second_stops));
    sleep(Duration::from_millis(180)).await;
    assert!(first.is_leader());
    assert_eq!(second.state(), LeadershipState::Follower);
    assert_eq!(second_starts.load(Ordering::SeqCst), 0);

    assert!(terminate_fixture_owner(&mut observer, &first_name, lock_id).await);
    wait_until(|| second_starts.load(Ordering::SeqCst) == 1).await;
    wait_until(|| first_stops.load(Ordering::SeqCst) == 1).await;
    assert!(!first.is_leader());
    assert!(second.is_leader());
    assert_eq!(first_starts.load(Ordering::SeqCst), 1);
    first.release().await;
    second.release().await;
    assert_eq!(second_stops.load(Ordering::SeqCst), 1);
    assert_eq!(second.state(), LeadershipState::Stopped);

    let available: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock($1)")
        .bind(lock_id)
        .fetch_one(&mut observer)
        .await
        .expect("check released advisory lock");
    assert!(available);
    observer.close().await.expect("release observer lock");
}

#[tokio::test]
#[ignore = "requires the isolated PostgreSQL fixture in DATABASE_URL and MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_environment_factory_contends_with_a_host_owned_session() {
    let fixture_url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure leadership fixture database");
    let configured = std::env::var("DATABASE_URL").expect("bind the fixture to DATABASE_URL");
    assert!(
        configured == fixture_url,
        "DATABASE_URL must point to the isolated leadership fixture"
    );
    let base = live_options();
    let name = format!("rust-leadership-adopted-{}", std::process::id());
    let lock_id = (i64::from(std::process::id()) << 32) + 8_675_311;
    let factory = PostgresLockFactory::from_environment(lock_id);
    let connection = PgConnection::connect_with(&base.application_name(&name))
        .await
        .unwrap_or_else(|_| panic!("open the isolated host PostgreSQL session"));
    let mut target = PostgresSession::from_connected(connection, lock_id)
        .await
        .unwrap();
    assert!(target.try_lock().await.unwrap());
    assert!(target.try_lock().await.unwrap());
    let mut follower = factory.open().await.unwrap();
    assert!(!follower.try_lock().await.unwrap());
    Box::new(target).release().await;
    assert!(follower.try_lock().await.unwrap());
    follower.release().await;
    let mut probe = factory.open().await.unwrap();
    assert!(probe.try_lock().await.unwrap());
    probe.release().await;

    let default_lock = PostgresLockFactory::new(live_options(), DEFAULT_LOCK_ID);
    let mut owner = default_lock.open().await.unwrap();
    assert!(owner.try_lock().await.unwrap());
    let default = Leadership::postgres_from_environment(
        Handle::current(),
        Options {
            retry_interval: Duration::from_millis(50),
            ..Options::default()
        },
    );
    let starts = Arc::new(AtomicUsize::new(0));
    let stops = Arc::new(AtomicUsize::new(0));
    assert_eq!(default.state(), LeadershipState::Follower);
    default.acquire(counting_hooks(&starts, &stops));
    sleep(Duration::from_millis(100)).await;
    assert_eq!(starts.load(Ordering::SeqCst), 0);
    owner.release().await;
    wait_until(|| starts.load(Ordering::SeqCst) == 1).await;
    default.release().await;
    assert_eq!(default.state(), LeadershipState::Stopped);
    assert_eq!(stops.load(Ordering::SeqCst), 1);
}

#[tokio::test]
#[ignore = "requires an isolated rust-prefixed PostgreSQL database and the published Node provider"]
async fn postgres_leadership_hands_off_to_and_from_the_published_node_provider() {
    let module = std::env::var_os("MOLECULE_TEST_POSTGRES_LEADERSHIP_JS_MODULE")
        .expect("configure the published PostgreSQL leadership package");
    let url = std::env::var_os("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated PostgreSQL database");
    let lock_id = i64::from(std::process::id()) * 1_000_000 + 81_991;
    let node_name = format!("rust-published-leadership-{}", std::process::id());
    let connects = Arc::new(AtomicUsize::new(0));
    let factory = Arc::new(
        PostgresLockFactory::new(live_options(), lock_id).with_connector({
            let connects = Arc::clone(&connects);
            move |options| {
                assert!(
                    options
                        .get_database()
                        .is_some_and(|name| name.starts_with("rust-"))
                );
                connects.fetch_add(1, Ordering::SeqCst);
                async move {
                    PgConnection::connect_with(&options.application_name("rust-host-leadership"))
                        .await
                        .map_err(|_| LockError)
                }
            }
        }),
    );
    let rust = Leadership::new(Handle::current(), factory.clone(), Options::default());
    let starts = Arc::new(AtomicUsize::new(0));
    let stops = Arc::new(AtomicUsize::new(0));
    assert_eq!(connects.load(Ordering::SeqCst), 0);
    rust.acquire(counting_hooks(&starts, &stops));
    wait_until(|| starts.load(Ordering::SeqCst) == 1).await;
    assert!(rust.is_leader());

    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/leadership-reference.mjs");
    let mut node = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("DATABASE_URL", url)
        .arg(fixture)
        .arg(module)
        .arg(lock_id.to_string())
        .arg(&node_name)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("start the published Node leadership provider");
    let mut commands = node.stdin.take().unwrap();
    let mut replies = BufReader::new(node.stdout.take().unwrap()).lines();

    timeout(Duration::from_secs(18), async {
        assert_eq!(
            replies.next_line().await.unwrap().as_deref(),
            Some("follower")
        );
        assert!(rust.is_leader());
        assert_eq!(connects.load(Ordering::SeqCst), 1);
        rust.release().await;
        assert_eq!(stops.load(Ordering::SeqCst), 1);
        assert_eq!(
            replies.next_line().await.unwrap().as_deref(),
            Some("leader")
        );

        let mut contender = factory.open().await.unwrap();
        assert_eq!(connects.load(Ordering::SeqCst), 2);
        assert!(!contender.try_lock().await.unwrap());
        let mut observer = PgConnection::connect_with(&live_options()).await.unwrap();
        assert!(terminate_fixture_owner(&mut observer, &node_name, lock_id).await);
        assert_eq!(replies.next_line().await.unwrap().as_deref(), Some("lost"));
        assert_eq!(
            replies.next_line().await.unwrap().as_deref(),
            Some("leader")
        );
        assert!(!contender.try_lock().await.unwrap());
        commands.write_all(b"release\n").await.unwrap();
        assert_eq!(
            replies.next_line().await.unwrap().as_deref(),
            Some("stopped")
        );
        assert!(node.wait().await.unwrap().success());
        assert!(contender.try_lock().await.unwrap());
        contender.release().await;
    })
    .await
    .expect("complete the cross-runtime leadership handoff");
}

async fn terminate_fixture_owner(observer: &mut PgConnection, name: &str, lock_id: i64) -> bool {
    assert!(name.starts_with("rust-"));
    sqlx::query_scalar(
        "SELECT pg_terminate_backend(activity.pid)
           FROM pg_stat_activity AS activity
           JOIN pg_locks AS held ON held.pid = activity.pid
          WHERE activity.datname = current_database() AND activity.application_name = $1
            AND held.locktype = 'advisory' AND held.granted AND held.objsubid = 1
            AND held.classid::bigint = ($2::bigint >> 32)
            AND held.objid::bigint = ($2::bigint & 4294967295)",
    )
    .bind(name)
    .bind(lock_id)
    .fetch_one(observer)
    .await
    .expect("terminate isolated lock holder")
}

fn counting_hooks(starts: &Arc<AtomicUsize>, stops: &Arc<AtomicUsize>) -> LeadershipHooks {
    let (starts, stops) = (Arc::clone(starts), Arc::clone(stops));
    LeadershipHooks::new(
        move || {
            let count = Arc::clone(&starts);
            async move {
                count.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }
        },
        move || {
            let count = Arc::clone(&stops);
            async move {
                count.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }
        },
    )
}

fn live_options() -> PgConnectOptions {
    let value =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("configure leadership test database");
    let config: PgConnectOptions = value.parse().expect("valid PostgreSQL settings");
    assert!(
        config
            .get_database()
            .is_some_and(|db| db.starts_with("rust-"))
    );
    config
}

async fn wait_until(predicate: impl Fn() -> bool) {
    timeout(Duration::from_secs(9), async {
        while !predicate() {
            sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("leadership fixture did not reach the expected state");
}

struct PendingFactory {
    started: Arc<Notify>,
}

#[async_trait]
impl LeaderLockFactory for PendingFactory {
    async fn open(&self) -> Result<Box<dyn LeaderLockSession>, LockError> {
        self.started.notify_one();
        pending().await
    }
}

struct ImmediateFactory;
struct ImmediateSession;

#[async_trait]
impl LeaderLockFactory for ImmediateFactory {
    async fn open(&self) -> Result<Box<dyn LeaderLockSession>, LockError> {
        Ok(Box::new(ImmediateSession))
    }
}

#[async_trait]
impl LeaderLockSession for ImmediateSession {
    async fn try_lock(&mut self) -> Result<bool, LockError> {
        Ok(true)
    }

    async fn wait_for_loss(&mut self) {
        pending().await
    }

    async fn release(self: Box<Self>) {}
}
