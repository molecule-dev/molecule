//! Resource reservations, lifecycle transitions, and availability.

mod routes;
mod store;

use std::num::NonZeroU32;

use chrono::{DateTime, NaiveDate, SecondsFormat, TimeDelta, Utc};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::{Map, Value};
use uuid::Uuid;

pub use routes::Bookings;
pub use store::{BookingStore, Dialect, StoreError};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    Pending,
    Confirmed,
    Cancelled,
    Completed,
    NoShow,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Confirmed => "confirmed",
            Self::Cancelled => "cancelled",
            Self::Completed => "completed",
            Self::NoShow => "no-show",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        [
            Self::Pending,
            Self::Confirmed,
            Self::Cancelled,
            Self::Completed,
            Self::NoShow,
        ]
        .into_iter()
        .find(|status| status.as_str() == raw)
    }

    pub fn permits(self, next: Self) -> bool {
        matches!(
            (self, next),
            (Self::Pending, Self::Confirmed | Self::Cancelled)
                | (
                    Self::Confirmed,
                    Self::Cancelled | Self::Completed | Self::NoShow
                )
        )
    }

    pub fn can_reschedule(self) -> bool {
        matches!(self, Self::Pending | Self::Confirmed)
    }
}

#[derive(Clone, Copy)]
pub struct ResourceKey<'a> {
    pub kind: &'a str,
    pub id: &'a str,
}

#[derive(Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Booking {
    pub id: Uuid,
    pub user_id: String,
    pub resource_type: String,
    pub resource_id: String,
    pub status: Status,
    #[serde(serialize_with = "iso_millis")]
    pub start_time: DateTime<Utc>,
    #[serde(serialize_with = "iso_millis")]
    pub end_time: DateTime<Utc>,
    pub duration: NonZeroU32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
    #[serde(serialize_with = "iso_millis")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "iso_millis")]
    pub updated_at: DateTime<Utc>,
}

impl Booking {
    pub fn resource(&self) -> ResourceKey<'_> {
        ResourceKey {
            kind: &self.resource_type,
            id: &self.resource_id,
        }
    }
}

pub struct CreateBooking<'a> {
    pub resource: ResourceKey<'a>,
    pub start_time: DateTime<Utc>,
    pub duration: NonZeroU32,
    pub notes: Option<&'a str>,
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Default)]
pub struct ListOptions {
    pub status: Option<Status>,
    pub from: Option<DateTime<Utc>>,
    pub to: Option<DateTime<Utc>>,
    pub page: Option<NonZeroU32>,
    pub limit: Option<NonZeroU32>,
}

#[derive(Serialize)]
pub struct BookingPage {
    pub data: Vec<Booking>,
    pub total: u64,
    pub page: u32,
    pub limit: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeSlot {
    #[serde(serialize_with = "iso_millis")]
    pub start_time: DateTime<Utc>,
    #[serde(serialize_with = "iso_millis")]
    pub end_time: DateTime<Utc>,
    pub available: bool,
}

pub fn compute_end_time(start: DateTime<Utc>, duration: NonZeroU32) -> Option<DateTime<Utc>> {
    start.checked_add_signed(TimeDelta::minutes(i64::from(duration.get())))
}

pub fn generate_time_slots(
    date: NaiveDate,
    duration: NonZeroU32,
    bookings: &[Booking],
) -> Vec<TimeSlot> {
    (8..20)
        .filter_map(|hour| {
            let start_time = date.and_hms_opt(hour, 0, 0)?.and_utc();
            let end_time = compute_end_time(start_time, duration)?;
            let available = !bookings.iter().any(|booking| {
                booking.status != Status::Cancelled
                    && start_time < booking.end_time
                    && end_time > booking.start_time
            });
            Some(TimeSlot {
                start_time,
                end_time,
                available,
            })
        })
        .collect()
}

fn iso_millis<S: Serializer>(value: &DateTime<Utc>, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&value.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn parse_time(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|value| value.with_timezone(&Utc))
        .or_else(|| {
            Some(
                NaiveDate::parse_from_str(value, "%Y-%m-%d")
                    .ok()?
                    .and_hms_opt(0, 0, 0)?
                    .and_utc(),
            )
        })
}
