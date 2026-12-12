//! Periodic task registration, status and optional cross-instance coordination.

use std::{fmt, future::Future, pin::Pin, sync::Arc, time::Duration};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::bond::Category;

pub const SCHEDULER: Category<dyn SchedulerProvider> = Category::new("scheduler");

pub type TaskResult = Result<(), String>;
pub type TaskFuture = Pin<Box<dyn Future<Output = TaskResult> + Send + 'static>>;

/// A periodic task with a name stable across server instances.
#[derive(Clone)]
pub struct ScheduledTask {
    name: String,
    interval: Duration,
    enabled: bool,
    handler: Arc<dyn Fn() -> TaskFuture + Send + Sync>,
}

impl ScheduledTask {
    pub fn new<F>(
        name: impl Into<String>,
        interval: Duration,
        handler: impl Fn() -> F + Send + Sync + 'static,
    ) -> Result<Self, InvalidTask>
    where
        F: Future<Output = TaskResult> + Send + 'static,
    {
        let name = name.into();
        if name.trim().is_empty() {
            return Err(InvalidTask::Name);
        }
        if !(Duration::from_millis(1)..=Duration::from_millis(i32::MAX as u64)).contains(&interval)
        {
            return Err(InvalidTask::Interval);
        }
        Ok(Self {
            name,
            interval,
            enabled: true,
            handler: Arc::new(move || Box::pin(handler())),
        })
    }

    pub fn enabled(mut self, enabled: bool) -> Self {
        self.enabled = enabled;
        self
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub const fn interval(&self) -> Duration {
        self.interval
    }

    pub const fn is_enabled(&self) -> bool {
        self.enabled
    }

    /// Create a lazy future so obtaining a lock never invokes a skipped task.
    pub fn run(&self) -> TaskFuture {
        let handler = Arc::clone(&self.handler);
        Box::pin(async move { handler().await })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum InvalidTask {
    Name,
    Interval,
}

impl fmt::Display for InvalidTask {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Name => "scheduler tasks need a nonempty name",
            Self::Interval => "scheduler intervals must be between 1 and 2147483647 milliseconds",
        })
    }
}

impl std::error::Error for InvalidTask {}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskStatus {
    pub name: String,
    #[serde(serialize_with = "crate::timestamp::serialize_optional_iso_millis")]
    pub last_run_at: Option<DateTime<Utc>>,
    #[serde(serialize_with = "crate::timestamp::serialize_optional_iso_millis")]
    pub next_run_at: Option<DateTime<Utc>>,
    pub is_running: bool,
    pub last_error: Option<String>,
    pub duration_ms: Option<u64>,
    pub total_runs: u64,
    pub total_failures: u64,
    #[serde(serialize_with = "crate::timestamp::serialize_optional_iso_millis")]
    pub last_success_at: Option<DateTime<Utc>>,
    pub enabled: bool,
}

impl TaskStatus {
    pub fn new(task: &ScheduledTask) -> Self {
        Self {
            name: task.name().to_owned(),
            last_run_at: None,
            next_run_at: None,
            is_running: false,
            last_error: None,
            duration_ms: None,
            total_runs: 0,
            total_failures: 0,
            last_success_at: None,
            enabled: task.is_enabled(),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RunOutcome {
    Skipped,
    Ran(TaskResult),
}

/// Holds coordination through the run and optionally after success. A cancellation
/// signal releases an idle hold and declines pending work; active handlers can finish.
#[async_trait]
pub trait RunLock: Send + Sync {
    async fn run_exclusive(
        &self,
        name: &str,
        run: TaskFuture,
        hold: Duration,
        cancelled: CancellationToken,
    ) -> RunOutcome;
}

pub trait SchedulerProvider: Send + Sync {
    fn schedule(&self, task: ScheduledTask);
    fn unschedule(&self, name: &str) -> bool;
    fn get_status(&self, name: &str) -> Option<TaskStatus>;
    fn get_all_statuses(&self) -> Vec<TaskStatus>;
    fn start(&self);
    fn stop(&self);
}
