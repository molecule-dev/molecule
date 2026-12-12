use std::{
    future::pending,
    path::Path,
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use molecule_api::{
    bond::Registry,
    logger::{Entry, Level, Logger},
    scheduler::{SCHEDULER, ScheduledTask, SchedulerProvider, TaskResult, TaskStatus},
};
use molecule_api_scheduler_default::{CloudflareScheduler, TriggerOptions};
use serde_json::{Value, json};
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
    assert_eq!(statuses[0].last_error.as_deref(), Some("Error"));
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

#[tokio::test]
#[ignore = "requires installing the exact published Cloudflare scheduler"]
async fn cloudflare_scheduler_matches_published_trigger_gating_and_status() {
    let module = std::env::var_os("MOLECULE_TEST_CLOUDFLARE_SCHEDULER_JS_MODULE")
        .expect("set MOLECULE_TEST_CLOUDFLARE_SCHEDULER_JS_MODULE to the pinned package");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/cloudflare-reference.mjs");
    let output = Command::new("node")
        .arg(fixture)
        .arg(module)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published Cloudflare scheduler failed"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();

    let scheduler = Arc::new(CloudflareScheduler::new(TriggerOptions::default()));
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let attempts = Arc::new(AtomicUsize::new(0));
    for name in ["rust-blocking", "rust-following", "rust-disabled"] {
        let (entered, release) = (entered.clone(), release.clone());
        let attempts = attempts.clone();
        scheduler.schedule(
            ScheduledTask::new(name, Duration::from_secs(3600), move || {
                let (entered, release) = (entered.clone(), release.clone());
                let attempts = attempts.clone();
                async move {
                    if name == "rust-blocking" && attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                        entered.notify_one();
                        release.notified().await;
                        return Err("rust-private-error".into());
                    }
                    Ok(())
                }
            })
            .unwrap()
            .enabled(name != "rust-disabled"),
        );
    }
    let report = |statuses: Vec<TaskStatus>| {
        statuses
            .into_iter()
            .map(|status| {
                json!({
                    "name": status.name,
                    "isRunning": status.is_running,
                    "enabled": status.enabled,
                    "nextRunAt": status.next_run_at,
                    "lastError": status.last_error,
                    "totalRuns": status.total_runs,
                    "totalFailures": status.total_failures,
                    "hasLastRun": status.last_run_at.is_some(),
                    "hasDuration": status.duration_ms.is_some(),
                    "hasLastSuccess": status.last_success_at.is_some(),
                })
            })
            .collect::<Vec<_>>()
    };
    let inactive = report(scheduler.run_due_tasks().await);
    scheduler.start();
    let active = tokio::spawn({
        let scheduler = scheduler.clone();
        async move { scheduler.run_due_tasks().await }
    });
    tokio::time::timeout(Duration::from_secs(3), entered.notified())
        .await
        .unwrap();
    let overlapping = report(scheduler.run_due_tasks().await);
    scheduler.stop();
    let stopped = report(scheduler.run_due_tasks().await);
    release.notify_one();
    let completed = report(active.await.unwrap());
    scheduler.start();
    let resumed = report(scheduler.run_due_tasks().await);
    assert!(scheduler.unschedule("rust-blocking"));
    assert!(!scheduler.unschedule("rust-blocking"));
    assert!(scheduler.get_status("rust-blocking").is_none());
    scheduler.stop();
    assert_eq!(
        json!({
            "inactive": inactive,
            "overlapping": overlapping,
            "stopped": stopped,
            "completed": completed,
            "resumed": resumed,
        }),
        reference
    );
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
