use std::{
    future::pending,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use molecule_api::{
    bond::Registry,
    logger::{Entry, Level, Logger},
    scheduler::{SCHEDULER, ScheduledTask, SchedulerProvider, TaskResult},
};
use molecule_api_scheduler_default::{CloudflareScheduler, TriggerOptions};
use tokio::sync::Notify;

#[tokio::test]
async fn cloudflare_scheduler_only_runs_on_triggers_and_records_sequential_task_status() {
    let logs = Arc::new(Log::default());
    let scheduler =
        Arc::new(CloudflareScheduler::new(TriggerOptions::default()).with_logger(logs.clone()));
    let registry = Registry::default();
    registry.bond(SCHEDULER, scheduler.clone());
    let operator = registry.require(SCHEDULER).unwrap();
    let execution = Arc::new(Mutex::new(Vec::new()));
    for (name, fail, enabled) in [
        ("rust-first", true, true),
        ("rust-second", false, true),
        ("rust-disabled", false, false),
    ] {
        let execution = execution.clone();
        let task = ScheduledTask::new(name, Duration::from_secs(3600), move || {
            let execution = execution.clone();
            async move {
                execution.lock().unwrap().push(name);
                if fail {
                    Err("rust fixture failure".into())
                } else {
                    Ok(())
                }
            }
        })
        .unwrap()
        .enabled(enabled);
        operator.schedule(task);
    }
    assert!(scheduler.run_due_tasks().await.is_empty());
    operator.start();
    tokio::task::yield_now().await;
    assert!(execution.lock().unwrap().is_empty());
    let statuses = scheduler.run_due_tasks().await;
    assert_eq!(*execution.lock().unwrap(), ["rust-first", "rust-second"]);
    assert_eq!(statuses.len(), 3);
    assert_eq!(statuses[0].total_runs, 1);
    assert_eq!(statuses[0].total_failures, 1);
    assert_eq!(
        statuses[0].last_error.as_deref(),
        Some("rust fixture failure")
    );
    assert!(statuses[0].last_success_at.is_none());
    assert!(statuses[1].last_success_at.is_some());
    assert!(statuses[0].last_run_at.is_some() && statuses[0].duration_ms.is_some());
    assert!(!statuses[2].enabled && statuses[2].total_runs == 0);
    assert!(
        statuses
            .iter()
            .all(|status| status.next_run_at.is_none() && !status.is_running)
    );

    let rerun = scheduler.run_due_tasks().await;
    assert_eq!(rerun[1].total_runs, 2);
    assert!(operator.unschedule("rust-first"));
    assert!(!operator.unschedule("rust-first"));
    operator.stop();
    assert!(scheduler.run_due_tasks().await.is_empty());
    let logs = logs.0.lock().unwrap();
    assert!(
        logs.iter()
            .any(|(level, text)| *level == Level::Warn && text.contains("before start"))
    );
    assert!(
        !logs
            .iter()
            .any(|(_, text)| text.contains("rust fixture failure"))
    );
}

#[tokio::test]
async fn cloudflare_scheduler_enforces_optional_interval_without_guessing_the_next_trigger() {
    let scheduler = CloudflareScheduler::new(TriggerOptions {
        respect_interval_within_isolate: true,
    });
    scheduler.schedule(
        ScheduledTask::new("rust-hours", Duration::from_secs(3600), || async { Ok(()) }).unwrap(),
    );
    scheduler.start();
    assert_eq!(scheduler.run_due_tasks().await[0].total_runs, 1);
    let next = scheduler.run_due_tasks().await;
    assert_eq!(next[0].total_runs, 1);
    assert!(next[0].next_run_at.is_none());
    scheduler.schedule(
        ScheduledTask::new("rust-hours", Duration::from_secs(3600), || async { Ok(()) }).unwrap(),
    );
    assert_eq!(scheduler.get_status("rust-hours").unwrap().total_runs, 0);
    assert_eq!(scheduler.run_due_tasks().await[0].total_runs, 1);
}

#[tokio::test]
async fn cloudflare_scheduler_skips_overlapping_sweeps_and_releases_dropped_runs() {
    let scheduler = Arc::new(CloudflareScheduler::new(TriggerOptions::default()));
    let running = Arc::new(Notify::new());
    let executions = Arc::new(AtomicUsize::new(0));
    scheduler.schedule(
        ScheduledTask::new("rust-blocking", Duration::from_millis(100), {
            let running = running.clone();
            let executions = executions.clone();
            move || {
                let running = running.clone();
                let executions = executions.clone();
                async move {
                    if executions.fetch_add(1, Ordering::SeqCst) == 0 {
                        running.notify_one();
                        return pending::<TaskResult>().await;
                    }
                    Ok(())
                }
            }
        })
        .unwrap(),
    );
    scheduler.start();
    let first = tokio::spawn({
        let scheduler = scheduler.clone();
        async move { scheduler.run_due_tasks().await }
    });
    running.notified().await;
    assert!(scheduler.run_due_tasks().await[0].is_running);
    assert_eq!(executions.load(Ordering::SeqCst), 1);
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    assert!(!scheduler.get_status("rust-blocking").unwrap().is_running);
    assert_eq!(scheduler.run_due_tasks().await[0].total_runs, 1);
    assert_eq!(executions.load(Ordering::SeqCst), 2);
}

#[derive(Default)]
struct Log(Mutex<Vec<(Level, String)>>);

impl Logger for Log {
    fn emit(&self, entry: Entry<'_>) {
        self.0
            .lock()
            .unwrap()
            .push((entry.level, entry.message.into()));
    }
}
