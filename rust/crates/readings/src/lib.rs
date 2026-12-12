//! Owner-scoped ingestion and queries for generic time-series readings.

mod routes;
mod store;
mod validation;

use chrono::{DateTime, NaiveDate, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

pub use routes::Readings;
pub use store::{AggregationDialect, ReadingStore};

#[derive(Clone, Debug, Deserialize)]
pub struct ReadingInput {
    pub sensor_id: String,
    pub metric: String,
    pub value: f64,
    pub unit: Option<String>,
    #[serde(default, deserialize_with = "optional_timestamp")]
    pub recorded_at: Option<String>,
    #[serde(default, deserialize_with = "optional_metadata")]
    pub metadata: Option<Map<String, Value>>,
}

fn optional_timestamp<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> Result<Option<String>, D::Error> {
    String::deserialize(decoder).map(Some)
}

fn optional_metadata<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> Result<Option<Map<String, Value>>, D::Error> {
    Map::deserialize(decoder).map(Some)
}

/// Supported time-bucket granularities, matching `@molecule/api-resource-readings`'s `GRANULARITIES`.
pub const GRANULARITIES: [Granularity; 4] = [
    Granularity::Raw,
    Granularity::FiveMinutes,
    Granularity::Hour,
    Granularity::Day,
];

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ReadingRow {
    pub id: Uuid,
    pub owner_id: Uuid,
    #[serde(flatten)]
    pub point: ReadingPoint,
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ReadingPoint {
    pub recorded_at: String,
    pub value: f64,
    pub metric: String,
    pub sensor_id: String,
    pub unit: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AggregatedPoint {
    pub bucket_at: String,
    pub metric: String,
    pub sensor_id: String,
    pub min: f64,
    pub max: f64,
    pub avg: f64,
    pub sum: f64,
    pub count: u64,
}

/// Time windows supported by the readings aggregation contract.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub enum Granularity {
    #[default]
    #[serde(rename = "raw")]
    Raw,
    #[serde(rename = "5min")]
    FiveMinutes,
    #[serde(rename = "hour")]
    Hour,
    #[serde(rename = "day")]
    Day,
}

impl Granularity {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Raw => "raw",
            Self::FiveMinutes => "5min",
            Self::Hour => "hour",
            Self::Day => "day",
        }
    }

    fn seconds(self) -> Option<i64> {
        match self {
            Self::Raw => None,
            Self::FiveMinutes => Some(300),
            Self::Hour => Some(3600),
            Self::Day => Some(86400),
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct ReadingQuery {
    pub sensor_id: Option<String>,
    pub metric: Option<String>,
    pub from: Option<DateTime<Utc>>,
    pub to: Option<DateTime<Utc>>,
    pub limit: Option<u32>,
}

fn parse_timestamp(value: &str) -> Option<DateTime<Utc>> {
    value.parse().ok().or_else(|| {
        NaiveDate::parse_from_str(value, "%Y-%m-%d")
            .ok()?
            .and_hms_opt(0, 0, 0)
            .map(|time| time.and_utc())
    })
}

fn timestamp(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Millis, true)
}
