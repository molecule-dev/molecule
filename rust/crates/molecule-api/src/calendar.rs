//! Delegated calendar operations with per-user OAuth credentials.

mod client;

pub use client::{CalendarClient, CalendarClientError};

use std::{fmt, sync::Arc};

use async_trait::async_trait;
use chrono::{DateTime, NaiveDate, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{
    bond::{Category, MissingBond, Registry},
    http::HttpError,
    secrets::SecretValue,
};

pub const CALENDAR: Category<dyn CalendarProvider> = Category::new("calendar");

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarSummary {
    pub id: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_role: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attendee {
    pub email: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub optional: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_status: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarEvent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    pub start: String,
    pub end: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub all_day: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attendees: Option<Vec<Attendee>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hangout_link: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventUpdate {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub all_day: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attendees: Option<Vec<Attendee>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hangout_link: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
}

impl From<CalendarEvent> for EventUpdate {
    fn from(event: CalendarEvent) -> Self {
        Self {
            summary: Some(event.summary),
            start: Some(event.start),
            end: Some(event.end),
            description: event.description,
            location: event.location,
            time_zone: event.time_zone,
            all_day: event.all_day,
            attendees: event.attendees,
            status: event.status,
            hangout_link: event.hangout_link,
            metadata: event.metadata,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OrderBy {
    #[default]
    StartTime,
    Updated,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListEventsOptions {
    pub time_min: String,
    pub time_max: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_results: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub single_events: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order_by: Option<OrderBy>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindFreeSlotsOptions {
    pub time_min: String,
    pub time_max: String,
    pub duration_minutes: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BusyBlock {
    pub start: String,
    pub end: String,
    pub calendar_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct FreeSlot {
    pub start: String,
    pub end: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FreeBusyResult {
    pub busy: Vec<BusyBlock>,
    pub free_slots: Vec<FreeSlot>,
}

#[derive(Clone, Debug)]
pub struct CalendarCredentials {
    pub access_token: SecretValue,
    pub refresh_token: SecretValue,
    /// Epoch milliseconds.
    pub expires_at: Option<i64>,
}

#[derive(Debug)]
pub struct CalendarResult<T> {
    pub data: T,
    /// Persist these for the calling user when the provider rotates credentials.
    pub credentials: Option<CalendarCredentials>,
}

impl<T> CalendarResult<T> {
    pub fn map<U>(self, map: impl FnOnce(T) -> U) -> CalendarResult<U> {
        CalendarResult {
            data: map(self.data),
            credentials: self.credentials,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CalendarError {
    MissingOAuthClient(&'static str),
    Transport(HttpError),
    Refresh(HttpError),
    TooManySlots,
}

impl fmt::Display for CalendarError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingOAuthClient(name) => write!(out, "Calendar OAuth client requires {name}"),
            Self::Transport(error) => write!(out, "Calendar operation failed ({error})"),
            Self::Refresh(error) => write!(out, "Calendar token refresh failed ({error})"),
            Self::TooManySlots => out.write_str("Calendar lookup exceeds the free slot limit"),
        }
    }
}

impl std::error::Error for CalendarError {}

impl From<HttpError> for CalendarError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

pub type Result<T> = std::result::Result<T, CalendarError>;

#[async_trait]
pub trait CalendarProvider: Send + Sync {
    async fn list_calendars(
        &self,
        credentials: &CalendarCredentials,
    ) -> Result<CalendarResult<Vec<CalendarSummary>>>;

    async fn list_events(
        &self,
        credentials: &CalendarCredentials,
        calendar_id: &str,
        options: &ListEventsOptions,
    ) -> Result<CalendarResult<Vec<CalendarEvent>>>;

    async fn create_event(
        &self,
        credentials: &CalendarCredentials,
        calendar_id: &str,
        event: CalendarEvent,
    ) -> Result<CalendarResult<CalendarEvent>>;

    async fn update_event(
        &self,
        credentials: &CalendarCredentials,
        calendar_id: &str,
        event_id: &str,
        update: EventUpdate,
    ) -> Result<CalendarResult<CalendarEvent>>;

    async fn delete_event(
        &self,
        credentials: &CalendarCredentials,
        calendar_id: &str,
        event_id: &str,
    ) -> Result<CalendarResult<()>>;

    async fn find_free_slots(
        &self,
        credentials: &CalendarCredentials,
        calendar_ids: &[String],
        options: &FindFreeSlotsOptions,
    ) -> Result<CalendarResult<FreeBusyResult>>;
}

pub fn provider(
    registry: &Registry,
) -> std::result::Result<Arc<dyn CalendarProvider>, MissingBond> {
    registry.require(CALENDAR)
}

fn parse_millis(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|date| date.timestamp_millis())
        .or_else(|| {
            Some(
                NaiveDate::parse_from_str(value, "%Y-%m-%d")
                    .ok()?
                    .and_hms_opt(0, 0, 0)?
                    .and_utc()
                    .timestamp_millis(),
            )
        })
}

/// Subtract clipped busy ranges, returning consecutive slots in ascending order.
pub fn compute_free_slots(
    busy: &[BusyBlock],
    options: &FindFreeSlotsOptions,
) -> Result<Vec<FreeSlot>> {
    let (Some(start), Some(end)) = (
        parse_millis(&options.time_min),
        parse_millis(&options.time_max),
    ) else {
        return Ok(Vec::new());
    };
    let duration = options.duration_minutes * 60_000.0;
    if start >= end || !(1.0..=(end - start) as f64).contains(&duration) {
        return Ok(Vec::new());
    }
    let duration = duration as i64;
    let mut ranges = busy
        .iter()
        .filter_map(|block| {
            let left = parse_millis(&block.start)?.max(start);
            let right = parse_millis(&block.end)?.min(end);
            (left < right).then_some((left, right))
        })
        .collect::<Vec<_>>();
    ranges.sort_unstable();

    let mut cursor = start;
    let mut slots = Vec::new();
    for (left, right) in ranges.into_iter().chain(std::iter::once((end, end))) {
        while cursor + duration <= left {
            if slots.len() == 100_000 {
                return Err(CalendarError::TooManySlots);
            }
            let to_iso = |millis| {
                DateTime::<Utc>::from_timestamp_millis(millis)
                    .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
                    .ok_or(CalendarError::Transport(HttpError::InvalidRequest))
            };
            let slot_end = cursor + duration;
            slots.push(FreeSlot {
                start: to_iso(cursor)?,
                end: to_iso(slot_end)?,
            });
            cursor = slot_end;
        }
        cursor = cursor.max(right);
    }
    Ok(slots)
}
