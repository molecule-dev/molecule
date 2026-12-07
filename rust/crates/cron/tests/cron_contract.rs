use std::{
    num::NonZeroU64,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use chrono::{TimeDelta, Utc};
use molecule_api::{
    bond::Registry,
    cron::{self, CRON, CronError, CronProvider, Handler, Options, Status},
    logger::{Entry, Logger},
};
use molecule_api_cron_tokio::TokioCron;
use tokio::{
    sync::Notify,
    time::{sleep, timeout},
};
use uuid::Uuid;

const DEADLINE: Duration = Duration::from_secs(5);

#[derive(Default)]
struct TestLogger(Mutex<Vec<String>>);

impl Logger for TestLogger {
    fn emit(&self, entry: Entry<'_>) {
        self.0.lock().expect("logs").push(entry.message.to_owned());
    }
}

fn noop() -> Handler {
    Arc::new(|| Box::pin(async { Ok(()) }))
}

#[tokio::test]
async fn live_cron_tick_recovers_and_honors_pause_resume_and_cancel() {
    let calls = Arc::new(AtomicUsize::new(0));
    let tick = Arc::new(Notify::new());
    let logger = Arc::new(TestLogger::default());
    let provider = TokioCron::new("UTC", logger.clone()).expect("UTC cron");
    let handler: Handler = Arc::new({
        let calls = calls.clone();
        let tick = tick.clone();
        move || {
            let previous = calls.fetch_add(1, Ordering::SeqCst);
            tick.notify_one();
            Box::pin(async move {
                if previous == 0 {
                    return Err("rust-credential-like-fixture".to_owned());
                }
                Ok(())
            })
        }
    });
    let id = provider
        .schedule(
            "rust-every-second",
            "* * * * * *",
            handler,
            Options::default(),
        )
        .await
        .expect("scheduled");
    assert!(provider.list().await[0].next_run.is_some());
    timeout(DEADLINE, async {
        while calls.load(Ordering::SeqCst) < 2 {
            tick.notified().await;
        }
    })
    .await
    .expect("a later live tick followed the failure");
    let job = provider.list().await.remove(0);
    assert_eq!(job.status, Status::Active);
    assert!(job.last_run.is_some());
    assert_eq!(
        logger.0.lock().expect("logs").as_slice(),
        ["Cron job handler failed. The job stays scheduled for its next tick."]
    );
    provider.pause(id).await.expect("pause");
    let job = provider.list().await.remove(0);
    assert_eq!(job.status, Status::Paused);
    assert!(job.next_run.is_none());
    provider.resume(id).await.expect("resume");
    assert!(provider.list().await[0].next_run.is_some());
    provider.cancel(id).await.expect("cancel");
    assert!(provider.list().await.is_empty());
    assert_eq!(provider.pause(id).await, Err(CronError::JobNotFound(id)));
}

#[tokio::test]
async fn manual_cron_run_and_init_share_a_concurrent_execution_cap() {
    let registry = Registry::default();
    assert!(cron::require(&registry).is_err());
    registry.bond(CRON, Arc::new(TokioCron::default()));
    let provider = cron::require(&registry).expect("bonded cron");
    let calls = Arc::new(AtomicUsize::new(0));
    let handler: Handler = Arc::new({
        let calls = calls.clone();
        move || {
            calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }
    });
    let id = provider
        .schedule(
            "rust-capped",
            "0 0 29 FEB *",
            handler,
            Options {
                run_on_init: true,
                max_runs: NonZeroU64::new(3),
                ..Options::default()
            },
        )
        .await
        .expect("capped schedule");
    assert_eq!(provider.list().await[0].run_count, 1);
    provider.pause(id).await.expect("pause");
    let results = futures_util::future::join_all((0..8).map(|_| provider.run_now(id))).await;
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 2);
    assert!(
        results
            .iter()
            .all(|result| matches!(result, Ok(()) | Err(CronError::ExecutionLimit)))
    );
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert_eq!(provider.list().await[0].status, Status::Completed);
    assert!(provider.list().await[0].next_run.is_none());
    provider.resume(id).await.expect("resume completed job");
    assert_eq!(provider.list().await[0].status, Status::Completed);
    provider.close().await;
    assert!(provider.list().await.is_empty());
}

#[tokio::test]
async fn overlapping_natural_ticks_are_skipped_when_requested() {
    let provider = TokioCron::default();
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let handler: Handler = Arc::new({
        let started = started.clone();
        let release = release.clone();
        move || {
            started.notify_one();
            let release = release.clone();
            Box::pin(async move {
                release.notified().await;
                Ok(())
            })
        }
    });
    provider
        .schedule(
            "rust-no-overlap",
            "* * * * * *",
            handler,
            Options {
                no_overlap: true,
                ..Options::default()
            },
        )
        .await
        .expect("schedule");
    timeout(DEADLINE, started.notified())
        .await
        .expect("first natural run");
    sleep(Duration::from_millis(1200)).await;
    assert_eq!(provider.list().await[0].run_count, 1);
    release.notify_one();
    timeout(DEADLINE, started.notified())
        .await
        .expect("natural run after release");
    assert_eq!(provider.list().await[0].run_count, 2);
    provider.close().await;
}

#[tokio::test]
async fn cron_validates_expressions_timezones_and_date_windows() {
    let provider = TokioCron::default();
    assert_eq!(
        provider
            .schedule("rust-typo", "every day at 3am", noop(), Options::default())
            .await,
        Err(CronError::InvalidExpression)
    );
    assert_eq!(
        provider.run_now(Uuid::nil()).await,
        Err(CronError::JobNotFound(Uuid::nil()))
    );
    assert_eq!(
        provider
            .schedule(
                "rust-zone",
                "0 3 * * *",
                noop(),
                Options {
                    timezone: Some("rust/invalid".into()),
                    ..Options::default()
                }
            )
            .await,
        Err(CronError::InvalidTimezone)
    );
    let now = Utc::now();
    assert_eq!(
        provider
            .schedule(
                "rust-window",
                "0 3 * * *",
                noop(),
                Options {
                    start_date: Some(now),
                    end_date: Some(now - TimeDelta::days(1)),
                    ..Options::default()
                }
            )
            .await,
        Err(CronError::InvalidWindow)
    );
    let start = "2030-03-12T00:00:00.500Z".parse().expect("fixture start");
    provider
        .schedule(
            "rust-ny",
            "0 8 * * *",
            noop(),
            Options {
                timezone: Some("America/New_York".into()),
                start_date: Some(start),
                ..Options::default()
            },
        )
        .await
        .expect("valid timezone");
    assert_eq!(
        provider.list().await[0].next_run,
        Some("2030-03-12T12:00:00Z".parse().expect("DST fixture"))
    );
    provider
        .schedule(
            "rust-window-seconds",
            "* * * * * *",
            noop(),
            Options {
                start_date: Some(start),
                ..Options::default()
            },
        )
        .await
        .expect("fractional start");
    assert_eq!(
        provider.list().await[1].next_run,
        Some("2030-03-12T00:00:01Z".parse().expect("first full second"))
    );
    provider.close().await;
}
