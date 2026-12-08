//! Typed aggregate reporting, time series, exports, and scheduling.

use std::{error::Error, fmt, num::NonZeroU32, sync::Arc};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    bond::{AlreadyBonded, Category, MissingBond, Registry},
    database::DatabaseError,
    i18n::{TranslateOptions, translate},
};

pub const REPORTING: Category<dyn ReportingProvider> = Category::new("reporting");
pub type ReportRow = IndexMap<String, Value>;

/// The reporting provider and its operations in one application's registry.
pub struct ReportingClient<'a>(&'a Registry);

impl<'a> ReportingClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(REPORTING);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn ReportingProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(REPORTING, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(REPORTING)
    }

    pub fn provider(&self) -> Result<Arc<dyn ReportingProvider>, ReportError> {
        self.0
            .require(REPORTING)
            .map_err(|source| ReportError::NotConfigured {
                message: translate(
                    self.0,
                    "reporting.error.noProvider",
                    None,
                    TranslateOptions {
                        default_value: Some(
                            "Reporting provider not configured. Call setProvider() first.",
                        ),
                        ..TranslateOptions::default()
                    },
                ),
                source,
            })
    }

    pub async fn aggregate(&self, query: &AggregateQuery) -> Result<AggregateResult, ReportError> {
        self.provider()?.aggregate(query).await
    }

    pub async fn time_series(
        &self,
        query: &TimeSeriesQuery,
    ) -> Result<TimeSeriesResult, ReportError> {
        self.provider()?.time_series(query).await
    }

    pub async fn export(
        &self,
        query: &ReportQuery,
        format: ExportFormat,
    ) -> Result<Vec<u8>, ReportError> {
        self.provider()?.export(query, format).await
    }

    pub async fn schedule(&self, report: ScheduledReport) -> Result<String, ReportError> {
        self.provider()?.schedule_id(report).await
    }

    pub async fn cancel_schedule(&self, identifier: &str) -> Result<(), ReportError> {
        self.provider()?.cancel_schedule_id(identifier).await
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AggregateFunction {
    Count,
    Sum,
    Avg,
    Min,
    Max,
    CountDistinct,
}

impl AggregateFunction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Count => "count",
            Self::Sum => "sum",
            Self::Avg => "avg",
            Self::Min => "min",
            Self::Max => "max",
            Self::CountDistinct => "countDistinct",
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Measure {
    pub field: String,
    pub function: AggregateFunction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Scalar {
    Null,
    Boolean(bool),
    Integer(i64),
    Float(f64),
    Text(String),
    Uuid { uuid: Uuid },
    Timestamp { timestamp: DateTime<Utc> },
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "operator", content = "value", rename_all = "camelCase")]
pub enum Condition {
    Eq(Scalar),
    Neq(Scalar),
    Gt(Scalar),
    Gte(Scalar),
    Lt(Scalar),
    Lte(Scalar),
    In(Vec<Scalar>),
    NotIn(Vec<Scalar>),
    Between([Scalar; 2]),
    Like(String),
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Filter {
    pub field: String,
    #[serde(flatten)]
    pub condition: Condition,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SortDirection {
    Asc,
    Desc,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct OrderBy {
    pub field: String,
    pub direction: SortDirection,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregateQuery {
    pub table: String,
    pub measures: Vec<Measure>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dimensions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub filters: Vec<Filter>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub having: Vec<Filter>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub order_by: Vec<OrderBy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<NonZeroU32>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct AggregateResult {
    pub rows: Vec<ReportRow>,
    pub total: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TimeInterval {
    Hour,
    Day,
    Week,
    Month,
    Year,
}

impl TimeInterval {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Hour => "hour",
            Self::Day => "day",
            Self::Week => "week",
            Self::Month => "month",
            Self::Year => "year",
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeSeriesQuery {
    pub table: String,
    pub date_field: String,
    pub interval: TimeInterval,
    pub measures: Vec<Measure>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub filters: Vec<Filter>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::timestamp::serialize_optional_iso_millis"
    )]
    pub start_date: Option<DateTime<Utc>>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::timestamp::serialize_optional_iso_millis"
    )]
    pub end_date: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct TimeSeriesPoint {
    pub date: String,
    pub values: IndexMap<String, f64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct TimeSeriesResult {
    pub points: Vec<TimeSeriesPoint>,
    pub interval: TimeInterval,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(untagged)]
pub enum ReportQuery {
    TimeSeries(TimeSeriesQuery),
    Aggregate(AggregateQuery),
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Csv,
    Json,
    Xlsx,
}

impl ExportFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Csv => "csv",
            Self::Json => "json",
            Self::Xlsx => "xlsx",
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ScheduledReport {
    pub name: String,
    pub query: ReportQuery,
    pub format: ExportFormat,
    pub schedule: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recipients: Vec<String>,
}

#[derive(Debug)]
pub enum ReportError {
    MissingProvider,
    NotConfigured {
        message: String,
        source: MissingBond,
    },
    InvalidQuery,
    InvalidSchedule,
    Encoding,
    Delivery,
    Database(DatabaseError),
}

impl From<DatabaseError> for ReportError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

impl fmt::Display for ReportError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider => formatter.write_str("Reporting provider not configured."),
            Self::NotConfigured { message, .. } => formatter.write_str(message),
            Self::InvalidQuery => formatter.write_str("Invalid report query"),
            Self::InvalidSchedule => formatter.write_str("Invalid report schedule"),
            Self::Encoding => formatter.write_str("Could not encode report"),
            Self::Delivery => formatter.write_str("Could not deliver report"),
            Self::Database(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl Error for ReportError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Database(error) => Some(error),
            Self::NotConfigured { source, .. } => Some(source),
            _ => None,
        }
    }
}

#[async_trait]
pub trait ReportingProvider: Send + Sync {
    async fn aggregate(&self, query: &AggregateQuery) -> Result<AggregateResult, ReportError>;
    async fn time_series(&self, query: &TimeSeriesQuery) -> Result<TimeSeriesResult, ReportError>;
    async fn export(
        &self,
        query: &ReportQuery,
        format: ExportFormat,
    ) -> Result<Vec<u8>, ReportError>;
    async fn schedule(&self, report: ScheduledReport) -> Result<Uuid, ReportError>;
    async fn cancel_schedule(&self, id: Uuid) -> Result<(), ReportError>;

    /// Permit a provider to preserve its own opaque string schedule identifiers.
    async fn schedule_id(&self, report: ScheduledReport) -> Result<String, ReportError> {
        Ok(self.schedule(report).await?.to_string())
    }

    async fn cancel_schedule_id(&self, identifier: &str) -> Result<(), ReportError> {
        let id = Uuid::parse_str(identifier).map_err(|_| ReportError::InvalidSchedule)?;
        self.cancel_schedule(id).await
    }
}

pub fn set_provider(registry: &Registry, provider: Arc<dyn ReportingProvider>) {
    registry.bond(REPORTING, provider);
}

pub fn get_provider(registry: &Registry) -> Result<Arc<dyn ReportingProvider>, ReportError> {
    registry.get(REPORTING).ok_or(ReportError::MissingProvider)
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.get(REPORTING).is_some()
}
