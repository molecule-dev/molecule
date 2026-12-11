use std::{
    num::NonZeroU64,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bullmq_rs::{QueueBuilder, RedisConnection};
use molecule_api::{
    cron::{CronError, CronProvider, Handler, Options, Status},
    secrets::SecretValue,
};
use molecule_api_cron_bullmq::{
    BullCron, BullCronConfig, DEFAULT_QUEUE_NAME, RedisConnectionOptions, job_id_for, pause_key_for,
};
use serde_json::Value;
use tokio::{
    net::TcpListener,
    time::{sleep, timeout},
};
use uuid::Uuid;

fn counting(total: &Arc<AtomicUsize>) -> Handler {
    let total = total.clone();
    Arc::new(move || {
        let total = total.clone();
        Box::pin(async move {
            total.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
    })
}

async fn wait_for(total: &AtomicUsize, count: usize) {
    timeout(Duration::from_secs(10), async {
        while total.load(Ordering::SeqCst) < count {
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
#[ignore = "requires isolated live Redis"]
async fn bullmq_live_redis_schedules_pauses_across_workers_and_cancels_after_restart() {
    let redis = SecretValue::new(
        std::env::var("REDIS_URL").expect("isolated live Redis must be configured"),
    );
    let name = format!("rust-cron-{}", Uuid::new_v4().simple());
    let queue = QueueBuilder::new(&name)
        .connection(RedisConnection::new(redis.expose()))
        .build::<Value>()
        .await
        .unwrap();
    let first = BullCron::connect(&redis, &name, "UTC").await.unwrap();
    let second = BullCron::connect(&redis, &name, "UTC").await.unwrap();
    let runs = Arc::new(AtomicUsize::new(0));
    let options = Options {
        timezone: Some("Etc/UTC".into()),
        max_runs: NonZeroU64::new(40),
        no_overlap: true,
        ..Options::default()
    };
    let a = first
        .schedule("rust-tick", "* * * * * *", counting(&runs), options.clone())
        .await
        .unwrap();
    let b = second
        .schedule("rust-tick", "* * * * * *", counting(&runs), options)
        .await
        .unwrap();
    assert_eq!(a, b);
    assert_eq!(first.job_id("rust-tick"), a);
    let scheduler = queue
        .get_job_scheduler(&a.to_string())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(scheduler.name, "rust-tick");
    assert_eq!(scheduler.pattern.as_deref(), Some("* * * * * *"));
    assert_eq!(scheduler.tz.as_deref(), Some("Etc/UTC"));

    wait_for(&runs, 1).await;
    first.pause(a).await.unwrap();
    let first_list = first.list().await;
    assert_eq!(first_list[0].status, Status::Paused);
    assert!(first_list[0].next_run.is_none());
    let second_list = second.list().await;
    assert_eq!(second_list[0].status, Status::Paused);
    assert!(second_list[0].next_run.is_none());
    sleep(Duration::from_millis(450)).await;
    let before = runs.load(Ordering::SeqCst);
    sleep(Duration::from_millis(2200)).await;
    assert_eq!(runs.load(Ordering::SeqCst), before);
    first.run_now(a).await.unwrap();
    assert_eq!(runs.load(Ordering::SeqCst), before + 1);
    second.resume(b).await.unwrap();
    let resumed_list = first.list().await;
    assert_eq!(resumed_list[0].status, Status::Active);
    assert!(resumed_list[0].next_run.is_some());
    wait_for(&runs, before + 2).await;

    first.close().await;
    second.close().await;
    let restarted = BullCron::connect(&redis, &name, "UTC").await.unwrap();
    assert!(restarted.list().await.is_empty());
    restarted.cancel(a).await.unwrap();
    assert!(
        queue
            .get_job_scheduler(&a.to_string())
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(restarted.cancel(a).await, Err(CronError::JobNotFound(a)));
    restarted.close().await;
    queue.obliterate(true).await.unwrap();
}

#[tokio::test]
async fn bullmq_connection_options_tls_validation_and_error_callbacks() {
    assert_eq!(DEFAULT_QUEUE_NAME, "molecule-cron");

    // Plaintext host/port defaults.
    let default_url = RedisConnectionOptions::default().to_redis_url().unwrap();
    assert_eq!(default_url.expose(), "redis://localhost:6379");

    // Host/port/auth/db + explicit TLS.
    let tls_url = RedisConnectionOptions {
        host: Some("redis.internal".into()),
        port: Some(6380),
        username: Some("acct".into()),
        password: Some(SecretValue::new("p@ss/word")),
        db: Some(4),
        url: None,
        tls: Some(true),
    }
    .to_redis_url()
    .unwrap();
    assert_eq!(
        tls_url.expose(),
        "rediss://acct:p%40ss%2Fword@redis.internal:6380/4"
    );

    // rediss:// URL auto-enables TLS; explicit tls: Some(false) opts out; tls: Some(true) upgrades redis://.
    let rediss = RedisConnectionOptions {
        url: Some(SecretValue::new("rediss://redis.example.test:6380/2")),
        ..RedisConnectionOptions::default()
    }
    .to_redis_url()
    .unwrap();
    assert_eq!(rediss.expose(), "rediss://redis.example.test:6380/2");

    let opted_out = RedisConnectionOptions {
        url: Some(SecretValue::new("rediss://redis.example.test:6380")),
        tls: Some(false),
        ..RedisConnectionOptions::default()
    }
    .to_redis_url()
    .unwrap();
    assert_eq!(opted_out.expose(), "redis://redis.example.test:6380");

    let upgraded = RedisConnectionOptions {
        url: Some(SecretValue::new("redis://redis.example.test:6379")),
        tls: Some(true),
        ..RedisConnectionOptions::default()
    }
    .to_redis_url()
    .unwrap();
    assert_eq!(upgraded.expose(), "rediss://redis.example.test:6379");

    // Non-redis scheme is rejected without leaking embedded credentials.
    let bad_err = RedisConnectionOptions {
        url: Some(SecretValue::new("http://user:fixture-secret@example.test")),
        ..RedisConnectionOptions::default()
    }
    .to_redis_url()
    .err()
    .unwrap();
    assert_eq!(bad_err, CronError::Unavailable);
    assert!(!bad_err.to_string().contains("fixture-secret"));

    // Deterministic job IDs and cluster-wide pause keys match BullMQ conventions.
    assert_eq!(
        job_id_for("molecule-cron", "nightly"),
        job_id_for("molecule-cron", "nightly")
    );
    assert_ne!(
        job_id_for("queue-a", "nightly"),
        job_id_for("queue-b", "nightly")
    );
    assert_eq!(
        pause_key_for("molecule-cron", "nightly"),
        "molecule-cron:cron-paused:nightly"
    );

    // Invalid queue name and timezone fail fast before connecting.
    let dummy_url = SecretValue::new("redis://127.0.0.1:6379");
    assert_eq!(
        BullCron::connect(&dummy_url, "bad:name", "UTC").await.err(),
        Some(CronError::InvalidName)
    );
    assert_eq!(
        BullCron::connect(&dummy_url, "   ", "UTC").await.err(),
        Some(CronError::InvalidName)
    );
    assert_eq!(
        BullCron::connect(&dummy_url, "ok-queue", "Invalid/Zone")
            .await
            .err(),
        Some(CronError::InvalidTimezone)
    );

    // Unreachable local port fires on_error callback and returns CronError::Unavailable (never hangs).
    let closed_port = {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        listener.local_addr().unwrap().port()
    };
    let observed = Arc::new(Mutex::new(Vec::<CronError>::new()));
    let connect_err = BullCron::from_config(BullCronConfig {
        connection: RedisConnectionOptions {
            host: Some("127.0.0.1".into()),
            port: Some(closed_port),
            ..RedisConnectionOptions::default()
        },
        queue_name: "unreachable-test".into(),
        timezone: "UTC".into(),
        on_error: Some({
            let observed = observed.clone();
            Arc::new(move |err| observed.lock().unwrap().push(err.clone()))
        }),
    })
    .await
    .err()
    .unwrap();
    assert_eq!(connect_err, CronError::Unavailable);
    assert_eq!(
        observed.lock().unwrap().as_slice(),
        &[CronError::Unavailable]
    );
}
