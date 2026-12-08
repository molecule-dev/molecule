//! Cron schedules and controls supplied by an application-scoped provider.

use std::{fmt, num::NonZeroU64, sync::Arc};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    bond::{Category, MissingBond, Registry},
    scheduler::TaskFuture,
};

pub const CRON: Category<dyn CronProvider> = Category::new("cron");
pub type Handler = Arc<dyn Fn() -> TaskFuture + Send + Sync>;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Active,
    Paused,
    Completed,
    Failed,
}

#[derive(Clone, Debug, Default)]
pub struct Options {
    pub timezone: Option<String>,
    pub run_on_init: bool,
    pub max_runs: Option<NonZeroU64>,
    pub start_date: Option<DateTime<Utc>>,
    pub end_date: Option<DateTime<Utc>>,
    pub no_overlap: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: Uuid,
    pub name: String,
    pub cron: String,
    pub status: Status,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::timestamp::serialize_optional_iso_millis"
    )]
    pub last_run: Option<DateTime<Utc>>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::timestamp::serialize_optional_iso_millis"
    )]
    pub next_run: Option<DateTime<Utc>>,
    pub run_count: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CronError {
    InvalidExpression,
    InvalidName,
    InvalidTimezone,
    InvalidWindow,
    JobNotFound(Uuid),
    ExecutionLimit,
    HandlerFailed,
    Cancelled,
    Unavailable,
}

impl fmt::Display for CronError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidExpression => {
                f.write_str("Invalid cron expression. Expected 5 or 6 space-separated fields.")
            }
            Self::InvalidName => f.write_str("Cron job name must be nonempty."),
            Self::InvalidTimezone => f.write_str("Cron timezone must be a valid IANA timezone."),
            Self::InvalidWindow => {
                f.write_str("Cron start date and end date do not define a valid window.")
            }
            Self::JobNotFound(id) => write!(f, "Cron job not found: {id}"),
            Self::ExecutionLimit => f.write_str("Cron job reached its maximum number of runs."),
            Self::HandlerFailed => f.write_str("Cron job handler failed."),
            Self::Cancelled => f.write_str("Cron job was cancelled."),
            Self::Unavailable => f.write_str("Cron scheduler is unavailable."),
        }
    }
}

impl std::error::Error for CronError {}

#[async_trait]
pub trait CronProvider: Send + Sync {
    async fn schedule(
        &self,
        name: &str,
        cron: &str,
        handler: Handler,
        options: Options,
    ) -> Result<Uuid, CronError>;
    async fn cancel(&self, id: Uuid) -> Result<(), CronError>;
    async fn list(&self) -> Vec<Job>;
    async fn pause(&self, id: Uuid) -> Result<(), CronError>;
    async fn resume(&self, id: Uuid) -> Result<(), CronError>;
    async fn run_now(&self, id: Uuid) -> Result<(), CronError>;
    async fn close(&self);
}

pub fn require(registry: &Registry) -> Result<Arc<dyn CronProvider>, MissingBond> {
    registry.require(CRON)
}
