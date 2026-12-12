//! In-process scheduling on an explicitly supplied Tokio runtime.

mod cloudflare;

pub use cloudflare::{CloudflareScheduler, TriggerOptions};

use std::{
    collections::HashMap,
    panic::AssertUnwindSafe,
    sync::{Arc, Mutex, MutexGuard, PoisonError, Weak},
    time::Duration,
};

use chrono::{TimeDelta, Utc};
use futures_util::FutureExt;
use indexmap::IndexMap;
use molecule_api::{
    logger::{Console, Entry as LogEntry, Level, Logger},
    scheduler::{RunLock, RunOutcome, ScheduledTask, SchedulerProvider, TaskStatus},
};
use serde_json::Map;
use tokio::{
    runtime::Handle,
    sync::Mutex as AsyncMutex,
    time::{Instant, MissedTickBehavior, interval_at},
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, Debug)]
pub struct Options {
    /// Delay between the first executions of consecutive enabled tasks.
    pub stagger_ms: u32,
}

impl Default for Options {
    fn default() -> Self {
        Self { stagger_ms: 2000 }
    }
}

pub struct Scheduler {
    runtime: Handle,
    options: Options,
    run_lock: Option<Arc<dyn RunLock>>,
    state: Mutex<State>,
    logger: Arc<dyn Logger>,
}

#[derive(Default)]
struct State {
    entries: IndexMap<String, Registration>,
    // Keep overlap prevention when a task is removed and immediately registered again.
    gates: HashMap<String, Weak<AsyncMutex<()>>>,
    started: bool,
    next_index: usize,
}

struct Registration {
    task: Arc<Entry>,
    timer: Option<CancellationToken>,
}

struct Entry {
    definition: ScheduledTask,
    gate: Arc<AsyncMutex<()>>,
    status: Mutex<TaskStatus>,
}

impl Scheduler {
    pub fn new(runtime: Handle, options: Options) -> Self {
        Self::build(runtime, options, None)
    }

    pub fn coordinated(runtime: Handle, options: Options, run_lock: Arc<dyn RunLock>) -> Self {
        Self::build(runtime, options, Some(run_lock))
    }

    fn build(runtime: Handle, options: Options, run_lock: Option<Arc<dyn RunLock>>) -> Self {
        Self {
            runtime,
            options,
            run_lock,
            state: Mutex::default(),
            logger: Arc::new(Console),
        }
    }

    pub fn with_logger(mut self, logger: Arc<dyn Logger>) -> Self {
        self.logger = logger;
        self
    }

    fn start_timer(&self, entry: &mut Registration, stagger_index: usize) {
        let delay_ms = (stagger_index as u64)
            .saturating_mul(u64::from(self.options.stagger_ms))
            .min(i32::MAX as u64);
        let delay = Duration::from_millis(delay_ms);
        let first = Instant::now() + delay;
        let cancellation = CancellationToken::new();
        lock(&entry.task.status).next_run_at = Some(Utc::now() + chrono_delta(delay));
        entry.timer = Some(cancellation.clone());
        self.runtime.spawn(run_timer(
            Arc::clone(&entry.task),
            first,
            cancellation,
            self.run_lock.clone(),
            Arc::clone(&self.logger),
        ));
    }
}

impl SchedulerProvider for Scheduler {
    fn schedule(&self, definition: ScheduledTask) {
        let mut state = lock(&self.state);
        let name = definition.name().to_owned();
        if let Some(previous) = state.entries.get_mut(&name) {
            previous.stop_timer();
        }
        state.gates.retain(|_, gate| gate.strong_count() > 0);
        let gate = state
            .gates
            .get(&name)
            .and_then(Weak::upgrade)
            .unwrap_or_default();
        state.gates.insert(name.clone(), Arc::downgrade(&gate));

        let enabled = definition.is_enabled();
        let mut entry = Registration {
            task: Arc::new(Entry {
                status: Mutex::new(TaskStatus::new(&definition)),
                definition,
                gate,
            }),
            timer: None,
        };
        if state.started && enabled {
            let count = state
                .entries
                .iter()
                .filter(|(key, current)| **key != name && current.task.definition.is_enabled())
                .count()
                + 1;
            self.start_timer(&mut entry, state.next_index % count);
            state.next_index = state.next_index.wrapping_add(1);
        }
        state.entries.insert(name, entry);
    }

    fn unschedule(&self, name: &str) -> bool {
        let mut state = lock(&self.state);
        let Some(mut entry) = state.entries.shift_remove(name) else {
            return false;
        };
        entry.stop_timer();
        true
    }

    fn get_status(&self, name: &str) -> Option<TaskStatus> {
        let state = lock(&self.state);
        Some(lock(&state.entries.get(name)?.task.status).clone())
    }

    fn get_all_statuses(&self) -> Vec<TaskStatus> {
        lock(&self.state)
            .entries
            .values()
            .map(|entry| lock(&entry.task.status).clone())
            .collect()
    }

    fn start(&self) {
        let mut state = lock(&self.state);
        if state.started {
            return;
        }
        state.started = true;
        let mut index = 0;
        for entry in state.entries.values_mut() {
            if entry.task.definition.is_enabled() {
                self.start_timer(entry, index);
                index += 1;
            }
        }
        state.next_index = index;
        drop(state);
        log(
            &*self.logger,
            Level::Debug,
            &format!("Scheduler started with {index} enabled task(s)"),
        );
    }

    fn stop(&self) {
        let mut state = lock(&self.state);
        state.started = false;
        for entry in state.entries.values_mut() {
            entry.stop_timer();
        }
        drop(state);
        log(&*self.logger, Level::Debug, "Scheduler stopped");
    }
}

impl Drop for Scheduler {
    fn drop(&mut self) {
        let state = self.state.get_mut().unwrap_or_else(PoisonError::into_inner);
        for entry in state.entries.values_mut() {
            entry.stop_timer();
        }
    }
}

impl Registration {
    fn stop_timer(&mut self) {
        if let Some(cancellation) = self.timer.take() {
            cancellation.cancel();
        }
        lock(&self.task.status).next_run_at = None;
    }
}

async fn run_timer(
    entry: Arc<Entry>,
    first: Instant,
    cancellation: CancellationToken,
    run_lock: Option<Arc<dyn RunLock>>,
    logger: Arc<dyn Logger>,
) {
    let period = entry.definition.interval();
    let mut ticks = interval_at(first, period);
    ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            biased;
            () = cancellation.cancelled() => break,
            _ = ticks.tick() => {}
        }
        {
            let mut status = lock(&entry.status);
            if cancellation.is_cancelled() {
                break;
            }
            status.next_run_at = Some(Utc::now() + chrono_delta(period));
        }

        if let Ok(guard) = Arc::clone(&entry.gate).try_lock_owned() {
            let current = Arc::clone(&entry);
            let run_lock = run_lock.clone();
            let cancellation = cancellation.clone();
            let logger = Arc::clone(&logger);
            tokio::spawn(async move {
                let _guard = guard;
                if !cancellation.is_cancelled() {
                    run_task(
                        current,
                        run_lock,
                        cancellation,
                        logger,
                        FailureDetail::Message,
                    )
                    .await;
                }
            });
        } else {
            log(
                &*logger,
                Level::Warn,
                &format!(
                    "Scheduler task '{}' skipped: previous execution still running",
                    entry.definition.name(),
                ),
            );
        }
    }
}

enum FailureDetail {
    Message,
    Kind,
}

async fn run_task(
    entry: Arc<Entry>,
    run_lock: Option<Arc<dyn RunLock>>,
    cancellation: CancellationToken,
    logger: Arc<dyn Logger>,
    failure_detail: FailureDetail,
) {
    lock(&entry.status).is_running = true;
    let running = Running(&entry.status);
    let started = Instant::now();
    let future = entry.definition.run();
    let outcome = AssertUnwindSafe(async {
        match run_lock {
            Some(run_lock) => {
                run_lock
                    .run_exclusive(
                        entry.definition.name(),
                        future,
                        hold_window(entry.definition.interval()),
                        cancellation,
                    )
                    .await
            }
            None => RunOutcome::Ran(future.await),
        }
    })
    .catch_unwind()
    .await
    .unwrap_or_else(|_| RunOutcome::Ran(Err("Scheduler task panicked".to_owned())));

    let failed = matches!(outcome, RunOutcome::Ran(Err(_)));
    let mut status = lock(&entry.status);
    status.is_running = false;
    if let RunOutcome::Ran(result) = outcome {
        let finished = Utc::now();
        status.last_run_at = Some(finished);
        status.duration_ms = Some(started.elapsed().as_millis().try_into().unwrap_or(u64::MAX));
        status.total_runs = status.total_runs.saturating_add(1);
        status.last_error = result.err().map(|error| match failure_detail {
            FailureDetail::Message => error,
            FailureDetail::Kind => "Error".to_owned(),
        });
        if status.last_error.is_some() {
            status.total_failures = status.total_failures.saturating_add(1);
        } else {
            status.last_success_at = Some(finished);
        }
    }
    drop(status);
    drop(running);
    if failed {
        log(
            &*logger,
            Level::Error,
            &format!("Scheduler task '{}' failed", entry.definition.name()),
        );
    }
}

struct Running<'a>(&'a Mutex<TaskStatus>);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        lock(self.0).is_running = false;
    }
}

fn log(logger: &dyn Logger, level: Level, message: &str) {
    logger.emit(LogEntry {
        level,
        message,
        fields: &Map::new(),
    });
}

fn chrono_delta(duration: Duration) -> TimeDelta {
    TimeDelta::from_std(duration).expect("scheduler duration is bounded")
}

fn hold_window(interval: Duration) -> Duration {
    let margin = (interval / 10)
        .max(Duration::from_millis(1))
        .min(Duration::from_millis(250));
    interval.saturating_sub(margin)
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
