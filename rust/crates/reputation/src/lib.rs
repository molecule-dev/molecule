//! Reputation event history, public score reads, and idempotent badge awards.

mod routes;
mod store;

pub use store::Reputation;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Serialize, Serializer};
use serde_json::{Map, Value};
use uuid::Uuid;

pub const DEFAULT_LEVEL_THRESHOLDS: &[i32] = &[0, 100, 500, 1000, 5000];

/// Highest level whose inclusive threshold has been reached.
pub fn compute_level(score: i32, thresholds: &[i32]) -> usize {
    thresholds
        .iter()
        .take_while(|threshold| score >= **threshold)
        .count()
        .saturating_sub(1)
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Score {
    pub user_id: Uuid,
    pub score: i32,
    pub level: usize,
    #[serde(serialize_with = "wire_time")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub id: Uuid,
    pub user_id: Uuid,
    pub kind: String,
    pub delta: i32,
    pub source_id: Option<String>,
    pub metadata: Option<Map<String, Value>>,
    #[serde(serialize_with = "wire_time")]
    pub created_at: DateTime<Utc>,
}

/// Optional source reference and structured data retained in an event.
#[derive(Clone, Default)]
pub struct EventSource {
    pub source_id: Option<String>,
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Badge {
    pub id: Uuid,
    pub user_id: Uuid,
    pub kind: String,
    #[serde(serialize_with = "wire_time")]
    pub awarded_at: DateTime<Utc>,
}

fn wire_time<S: Serializer>(time: &DateTime<Utc>, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&time.to_rfc3339_opts(SecondsFormat::Millis, true))
}
