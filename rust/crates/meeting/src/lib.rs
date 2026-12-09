//! Meetings and nested action items, scoped to the authenticated owner.

mod routes;
mod store;
mod validation;

use chrono::{DateTime, NaiveDate, SecondsFormat, Utc};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use uuid::Uuid;

pub use routes::Meetings;
pub use store::{Dialect, MeetingStore, StoreError};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Scheduled,
    InProgress,
    Completed,
    Cancelled,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Scheduled => "scheduled",
            Self::InProgress => "in_progress",
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Attendee {
    pub name: String,
    #[serde(
        default,
        deserialize_with = "non_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub email: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub struct Meeting {
    pub id: Uuid,
    pub owner_id: Uuid,
    pub title: String,
    pub description: Option<String>,
    pub status: Status,
    #[serde(serialize_with = "optional_timestamp")]
    pub scheduled_at: Option<DateTime<Utc>>,
    #[serde(serialize_with = "optional_timestamp")]
    pub started_at: Option<DateTime<Utc>>,
    #[serde(serialize_with = "optional_timestamp")]
    pub ended_at: Option<DateTime<Utc>>,
    pub duration_seconds: u32,
    pub recording_url: Option<String>,
    pub transcript: Option<String>,
    pub summary: Option<String>,
    pub attendees: Vec<Attendee>,
    #[serde(serialize_with = "timestamp")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "timestamp")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Deserialize, Serialize)]
pub struct ActionItem {
    pub id: Uuid,
    pub meeting_id: Uuid,
    pub description: String,
    pub assignee: Option<String>,
    pub due_date: Option<NaiveDate>,
    pub is_completed: bool,
    pub source_excerpt: Option<String>,
    #[serde(serialize_with = "timestamp")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "timestamp")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Deserialize)]
pub struct CreateMeeting {
    pub title: String,
    #[serde(flatten)]
    pub details: MeetingDetails,
}

#[derive(Default, Deserialize)]
pub struct MeetingDetails {
    #[serde(default, deserialize_with = "present")]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub scheduled_at: Option<Option<String>>,
    #[serde(default, deserialize_with = "non_null")]
    pub attendees: Option<Vec<Attendee>>,
}

#[derive(Default, Deserialize)]
pub struct MeetingPatch {
    #[serde(default, deserialize_with = "non_null")]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "non_null")]
    pub status: Option<Status>,
    #[serde(flatten)]
    pub details: MeetingDetails,
    #[serde(default, deserialize_with = "present")]
    pub started_at: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub ended_at: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub recording_url: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub transcript: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub summary: Option<Option<String>>,
}

#[derive(Deserialize)]
pub struct CreateAction {
    pub description: String,
    #[serde(flatten)]
    pub details: ActionDetails,
}

#[derive(Default, Deserialize)]
pub struct ActionDetails {
    #[serde(default, deserialize_with = "present")]
    pub assignee: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub due_date: Option<Option<NaiveDate>>,
    #[serde(default, deserialize_with = "present")]
    pub source_excerpt: Option<Option<String>>,
}

#[derive(Default, Deserialize)]
pub struct ActionPatch {
    #[serde(default, deserialize_with = "non_null")]
    pub description: Option<String>,
    #[serde(default, deserialize_with = "non_null")]
    pub is_completed: Option<bool>,
    #[serde(flatten)]
    pub details: ActionDetails,
}

#[derive(Serialize)]
pub struct MeetingPage {
    pub data: Vec<Meeting>,
    pub total: u64,
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::deserialize(deserializer).map(Some)
}

fn non_null<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

fn timestamp<S: Serializer>(value: &DateTime<Utc>, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&value.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn optional_timestamp<S: Serializer>(
    value: &Option<DateTime<Utc>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match value {
        Some(value) => timestamp(value, serializer),
        None => serializer.serialize_none(),
    }
}
