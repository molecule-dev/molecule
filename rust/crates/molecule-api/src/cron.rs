//! Cron schedules and controls supplied by an application-scoped provider.

use std::{fmt, num::NonZeroU64, sync::Arc};

use async_trait::async_trait;
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Deserializer, Serialize, de::Error as _};
use uuid::Uuid;

use crate::{
    bond::{AlreadyBonded, Category, MissingBond, Registry},
    i18n::{TranslateOptions, translate},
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

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Options {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub run_on_init: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_runs: Option<NonZeroU64>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::timestamp::serialize_optional_iso_millis",
        deserialize_with = "read_optional_date"
    )]
    pub start_date: Option<DateTime<Utc>>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::timestamp::serialize_optional_iso_millis",
        deserialize_with = "read_optional_date"
    )]
    pub end_date: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub no_overlap: bool,
}

fn read_optional_date<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<DateTime<Utc>>, D::Error> {
    Option::<String>::deserialize(deserializer)?
        .map(|value| {
            value
                .parse::<DateTime<Utc>>()
                .or_else(|_| {
                    NaiveDate::parse_from_str(&value, "%Y-%m-%d").map(|date| {
                        date.and_hms_opt(0, 0, 0)
                            .expect("midnight is a valid time")
                            .and_utc()
                    })
                })
                .map_err(|_| D::Error::custom("Expected an ISO date or timestamp"))
        })
        .transpose()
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
    async fn close(&self) {}
}

pub fn require(registry: &Registry) -> Result<Arc<dyn CronProvider>, MissingBond> {
    registry.require(CRON)
}
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct Config {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
}

#[derive(Debug)]
pub enum CronClientError {
    MissingProvider {
        message: String,
        source: MissingBond,
    },
    Provider(CronError),
}

impl fmt::Display for CronClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider { message, .. } => formatter.write_str(message),
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for CronClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MissingProvider { source, .. } => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}

/// Scheduling operations use the active cron provider from one application.
pub struct CronClient<'a>(&'a Registry);

impl<'a> CronClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(CRON);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn CronProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(CRON, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(CRON)
    }

    pub fn provider(&self) -> Result<Arc<dyn CronProvider>, CronClientError> {
        require(self.0).map_err(|source| CronClientError::MissingProvider {
            message: translate(self.0, "cron.error.noProvider", None, TranslateOptions {
                default_value: Some("Cron provider not configured. Bond one first using bond('cron', provider)."),
                ..TranslateOptions::default()
            }),
            source,
        })
    }

    pub async fn schedule(
        &self,
        name: &str,
        cron: &str,
        handler: Handler,
        options: Options,
    ) -> Result<Uuid, CronClientError> {
        self.provider()?
            .schedule(name, cron, handler, options)
            .await
            .map_err(CronClientError::Provider)
    }

    pub async fn cancel(&self, id: Uuid) -> Result<(), CronClientError> {
        self.provider()?
            .cancel(id)
            .await
            .map_err(CronClientError::Provider)
    }

    pub async fn list(&self) -> Result<Vec<Job>, CronClientError> {
        Ok(self.provider()?.list().await)
    }

    pub async fn pause(&self, id: Uuid) -> Result<(), CronClientError> {
        self.provider()?
            .pause(id)
            .await
            .map_err(CronClientError::Provider)
    }

    pub async fn resume(&self, id: Uuid) -> Result<(), CronClientError> {
        self.provider()?
            .resume(id)
            .await
            .map_err(CronClientError::Provider)
    }

    pub async fn run_now(&self, id: Uuid) -> Result<(), CronClientError> {
        self.provider()?
            .run_now(id)
            .await
            .map_err(CronClientError::Provider)
    }

    pub async fn close(&self) -> Result<(), CronClientError> {
        self.provider()?.close().await;
        Ok(())
    }
}
