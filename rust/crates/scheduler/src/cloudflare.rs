use std::sync::{Arc, Mutex};

use chrono::Utc;
use indexmap::IndexMap;
use molecule_api::{
    logger::{Console, Level, Logger},
    scheduler::{ScheduledTask, SchedulerProvider, TaskStatus},
};
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;

use crate::{Entry, FailureDetail, chrono_delta, lock, log, run_task};

#[derive(Clone, Copy, Debug, Default)]
pub struct TriggerOptions {
    /// Use isolate-local history to skip tasks whose interval has yet to elapse.
    pub respect_interval_within_isolate: bool,
}

/// A provider driven by external Cron Trigger invocations.
pub struct CloudflareScheduler {
    state: Mutex<State>,
    sweep: AsyncMutex<()>,
    options: TriggerOptions,
    logger: Arc<dyn Logger>,
}

#[derive(Default)]
struct State {
    started: bool,
    tasks: IndexMap<String, Arc<Entry>>,
}

impl CloudflareScheduler {
    pub fn new(options: TriggerOptions) -> Self {
        Self {
            state: Mutex::default(),
            sweep: AsyncMutex::default(),
            options,
            logger: Arc::new(Console),
        }
    }

    pub fn with_logger(mut self, logger: Arc<dyn Logger>) -> Self {
        self.logger = logger;
        self
    }

    /// Await this operation within the Worker scheduled handler or its wait-until scope.
    pub async fn run_due_tasks(&self) -> Vec<TaskStatus> {
        let (_sweep, tasks) = {
            let state = lock(&self.state);
            if !state.started {
                drop(state);
                log(
                    self.logger.as_ref(),
                    Level::Warn,
                    "Cloudflare scheduler trigger arrived before start",
                );
                return Vec::new();
            }
            let Ok(sweep) = self.sweep.try_lock() else {
                drop(state);
                return self.get_all_statuses();
            };
            (sweep, state.tasks.values().cloned().collect::<Vec<_>>())
        };
        let now = Utc::now();
        for task in tasks {
            if !task.definition.is_enabled() {
                continue;
            }
            let present = {
                let state = lock(&self.state);
                if !state.started {
                    break;
                }
                state
                    .tasks
                    .get(task.definition.name())
                    .is_some_and(|registered| Arc::ptr_eq(&task, registered))
            };
            if !present {
                continue;
            }
            if self.options.respect_interval_within_isolate
                && lock(&task.status).last_run_at.is_some_and(|previous| {
                    now - previous < chrono_delta(task.definition.interval())
                })
            {
                continue;
            }
            run_task(
                task,
                None,
                CancellationToken::new(),
                self.logger.clone(),
                FailureDetail::Kind,
            )
            .await;
        }
        self.get_all_statuses()
    }
}

impl SchedulerProvider for CloudflareScheduler {
    fn schedule(&self, definition: ScheduledTask) {
        let mut state = lock(&self.state);
        state.tasks.insert(
            definition.name().into(),
            Arc::new(Entry {
                status: Mutex::new(TaskStatus::new(&definition)),
                definition,
                gate: Arc::new(AsyncMutex::default()),
            }),
        );
    }

    fn unschedule(&self, name: &str) -> bool {
        lock(&self.state).tasks.shift_remove(name).is_some()
    }

    fn get_status(&self, name: &str) -> Option<TaskStatus> {
        lock(&self.state)
            .tasks
            .get(name)
            .map(|task| lock(&task.status).clone())
    }

    fn get_all_statuses(&self) -> Vec<TaskStatus> {
        lock(&self.state)
            .tasks
            .values()
            .map(|task| lock(&task.status).clone())
            .collect()
    }

    fn start(&self) {
        lock(&self.state).started = true;
    }

    fn stop(&self) {
        lock(&self.state).started = false;
    }
}
