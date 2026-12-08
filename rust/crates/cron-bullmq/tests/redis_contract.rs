use std::{
    num::NonZeroU64,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bullmq_rs::{QueueBuilder, RedisConnection};
use molecule_api::{
    cron::{CronError, CronProvider, Handler, Options, Status},
    secrets::SecretValue,
};
use molecule_api_cron_bullmq::BullCron;
use serde_json::Value;
use tokio::time::{sleep, timeout};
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
    assert_eq!(first.list().await[0].status, Status::Paused);
    sleep(Duration::from_millis(450)).await;
    let before = runs.load(Ordering::SeqCst);
    sleep(Duration::from_millis(2200)).await;
    assert_eq!(runs.load(Ordering::SeqCst), before);
    first.run_now(a).await.unwrap();
    assert_eq!(runs.load(Ordering::SeqCst), before + 1);
    second.resume(b).await.unwrap();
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
