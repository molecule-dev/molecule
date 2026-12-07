use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::{
    bond::Registry,
    scheduler::{InvalidTask, RunLock, RunOutcome, SCHEDULER, ScheduledTask, TaskFuture},
};
use molecule_api_scheduler_default::{Options, Scheduler};
use serde_json::json;
use tokio::{runtime::Handle, sync::Notify, task::yield_now, time::advance};
use tokio_util::sync::CancellationToken;

async fn drain() {
    for _ in 0..8 {
        yield_now().await;
    }
}

fn counted_task(name: &str, interval: u64, count: &Arc<AtomicUsize>) -> ScheduledTask {
    let count = Arc::clone(count);
    ScheduledTask::new(name, Duration::from_millis(interval), move || {
        let count = Arc::clone(&count);
        async move {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    })
    .unwrap()
}

#[tokio::test(start_paused = true)]
async fn scheduler_bond_preserves_registration_order_disabled_status_and_restart() {
    let registry = Registry::default();
    assert!(registry.require(SCHEDULER).is_err());
    let scheduler = Arc::new(Scheduler::new(
        Handle::current(),
        Options { stagger_ms: 25 },
    ));
    registry.bond(SCHEDULER, scheduler);
    let scheduler = registry.require(SCHEDULER).unwrap();
    let first = Arc::new(AtomicUsize::new(0));
    let second = Arc::new(AtomicUsize::new(0));
    let disabled = Arc::new(AtomicUsize::new(0));
    scheduler.schedule(counted_task("first", 100, &first));
    scheduler.schedule(counted_task("disabled", 100, &disabled).enabled(false));
    scheduler.schedule(counted_task("second", 100, &second));
    drain().await;
    assert_eq!(first.load(Ordering::SeqCst), 0);
    assert_eq!(
        serde_json::to_value(scheduler.get_status("disabled")).unwrap(),
        json!({
            "name": "disabled", "lastRunAt": null, "nextRunAt": null, "isRunning": false,
            "lastError": null, "durationMs": null, "totalRuns": 0, "totalFailures": 0,
            "lastSuccessAt": null, "enabled": false,
        }),
    );
    let names: Vec<_> = scheduler
        .get_all_statuses()
        .into_iter()
        .map(|entry| entry.name)
        .collect();
    assert_eq!(names, ["first", "disabled", "second"]);

    scheduler.start();
    scheduler.start();
    drain().await;
    advance(Duration::from_millis(1)).await;
    drain().await;
    assert_eq!(first.load(Ordering::SeqCst), 1);
    assert_eq!(second.load(Ordering::SeqCst), 0);
    advance(Duration::from_millis(25)).await;
    drain().await;
    assert_eq!(second.load(Ordering::SeqCst), 1);
    assert_eq!(disabled.load(Ordering::SeqCst), 0);

    scheduler.stop();
    scheduler.stop();
    advance(Duration::from_secs(5)).await;
    drain().await;
    assert_eq!(first.load(Ordering::SeqCst), 1);
    assert!(
        scheduler
            .get_status("second")
            .unwrap()
            .next_run_at
            .is_none()
    );
    scheduler.start();
    advance(Duration::from_millis(1)).await;
    drain().await;
    assert_eq!(first.load(Ordering::SeqCst), 2);
    assert_eq!(scheduler.get_status("first").unwrap().total_runs, 2);
}

#[tokio::test(start_paused = true)]
async fn replaced_and_unscheduled_staggers_never_create_orphan_timers() {
    let scheduler = Arc::new(Scheduler::new(
        Handle::current(),
        Options { stagger_ms: 200 },
    ));
    let scheduler: Arc<dyn molecule_api::scheduler::SchedulerProvider> = scheduler;
    let first = Arc::new(AtomicUsize::new(0));
    let stale = Arc::new(AtomicUsize::new(0));
    let replacement = Arc::new(AtomicUsize::new(0));
    scheduler.schedule(counted_task("first", 25, &first));
    scheduler.schedule(counted_task("same", 25, &stale));
    scheduler.schedule(counted_task("remove", 25, &stale));
    scheduler.start();
    assert!(scheduler.unschedule("remove"));
    assert!(!scheduler.unschedule("remove"));
    scheduler.schedule(counted_task("same", 25, &replacement));

    let reference = Arc::downgrade(&scheduler);
    let one_off_runs = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&one_off_runs);
    let one_off = ScheduledTask::new("once", Duration::from_millis(25), move || {
        let (reference, count) = (reference.clone(), Arc::clone(&count));
        async move {
            count.fetch_add(1, Ordering::SeqCst);
            assert!(reference.upgrade().unwrap().unschedule("once"));
            Ok(())
        }
    })
    .unwrap();
    scheduler.schedule(one_off);
    for _ in 0..6 {
        advance(Duration::from_millis(150)).await;
        drain().await;
    }
    assert_eq!(stale.load(Ordering::SeqCst), 0);
    assert!(replacement.load(Ordering::SeqCst) > 1);
    assert_eq!(one_off_runs.load(Ordering::SeqCst), 1);
    assert!(scheduler.get_status("once").is_none());
}

#[tokio::test(start_paused = true)]
async fn tasks_never_overlap_and_finished_failures_are_reflected_in_status() {
    let scheduler: Arc<dyn molecule_api::scheduler::SchedulerProvider> =
        Arc::new(Scheduler::new(Handle::current(), Options { stagger_ms: 0 }));
    let allow_finish = Arc::new(Notify::new());
    let runs = Arc::new(AtomicUsize::new(0));
    let (finish, count) = (Arc::clone(&allow_finish), Arc::clone(&runs));
    let task = ScheduledTask::new("slow", Duration::from_millis(10), move || {
        let (finish, count) = (Arc::clone(&finish), Arc::clone(&count));
        async move {
            count.fetch_add(1, Ordering::SeqCst);
            finish.notified().await;
            Err("fixture failure".to_owned())
        }
    })
    .unwrap();
    scheduler.schedule(task);
    scheduler.start();
    advance(Duration::from_millis(1)).await;
    drain().await;
    assert!(scheduler.get_status("slow").unwrap().is_running);
    advance(Duration::from_millis(29)).await;
    drain().await;
    assert_eq!(runs.load(Ordering::SeqCst), 1);
    allow_finish.notify_one();
    drain().await;
    let status = scheduler.get_status("slow").unwrap();
    assert!(!status.is_running);
    assert_eq!(status.total_runs, 1);
    assert_eq!(status.total_failures, 1);
    assert_eq!(status.last_error.as_deref(), Some("fixture failure"));
    assert!(status.duration_ms.unwrap() >= 29);
    assert!(status.last_run_at.is_some());
    assert!(status.last_success_at.is_none());

    advance(Duration::from_millis(10)).await;
    drain().await;
    assert_eq!(runs.load(Ordering::SeqCst), 2);
    assert!(scheduler.unschedule("slow"));
    let replacement = Arc::new(AtomicUsize::new(0));
    scheduler.schedule(counted_task("slow", 10, &replacement));
    advance(Duration::from_millis(20)).await;
    drain().await;
    assert_eq!(replacement.load(Ordering::SeqCst), 0);
    allow_finish.notify_one();
    drain().await;
    advance(Duration::from_millis(20)).await;
    drain().await;
    assert!(replacement.load(Ordering::SeqCst) >= 1);
    assert!(
        scheduler
            .get_status("slow")
            .unwrap()
            .last_success_at
            .is_some()
    );
}

struct SkipLock;

#[async_trait]
impl RunLock for SkipLock {
    async fn run_exclusive(
        &self,
        name: &str,
        _: TaskFuture,
        hold: Duration,
        _: CancellationToken,
    ) -> RunOutcome {
        assert_eq!(name, "guarded");
        assert_eq!(hold, Duration::from_millis(90));
        RunOutcome::Skipped
    }
}

#[tokio::test(start_paused = true)]
async fn skipped_lock_ticks_do_not_change_run_counts_or_invoke_handler() {
    let scheduler: Arc<dyn molecule_api::scheduler::SchedulerProvider> =
        Arc::new(Scheduler::coordinated(
            Handle::current(),
            Options { stagger_ms: 0 },
            Arc::new(SkipLock),
        ));
    let runs = Arc::new(AtomicUsize::new(0));
    scheduler.schedule(counted_task("guarded", 100, &runs));
    scheduler.start();
    advance(Duration::from_millis(1)).await;
    drain().await;
    let status = scheduler.get_status("guarded").unwrap();
    assert_eq!(runs.load(Ordering::SeqCst), 0);
    assert_eq!(status.total_runs, 0);
    assert!(status.last_run_at.is_none());
    assert!(status.next_run_at.is_some());
}

#[test]
fn tasks_reject_empty_names_and_intervals_outside_timer_bounds() {
    let handler = || async { Ok(()) };
    assert_eq!(
        ScheduledTask::new(" ", Duration::from_secs(1), handler).err(),
        Some(InvalidTask::Name)
    );
    for interval in [Duration::ZERO, Duration::from_nanos(1), Duration::MAX] {
        assert_eq!(
            ScheduledTask::new("valid", interval, handler).err(),
            Some(InvalidTask::Interval)
        );
    }
}
