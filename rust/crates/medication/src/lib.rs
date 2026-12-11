//! Owner-scoped medication records and dose logs.

mod routes;
mod store;
mod validation;

use chrono::{
    DateTime, Days, Local, NaiveDate, NaiveTime, SecondsFormat, TimeDelta, TimeZone, Utc,
};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error as _};
use uuid::Uuid;

pub use routes::Medications;
pub use store::MedicationStore;
pub use validation::{LOG_STATUSES, MEDICATION_FREQUENCIES};

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Frequency {
    Once,
    #[default]
    Daily,
    TwiceDaily,
    ThreeTimesDaily,
    FourTimesDaily,
    AsNeeded,
    Weekly,
    Custom,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DoseStatus {
    #[default]
    Taken,
    Skipped,
    Late,
    Missed,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Medication {
    pub id: Uuid,
    pub owner_id: Uuid,
    pub name: String,
    pub generic_name: Option<String>,
    pub dosage: String,
    pub unit: Option<String>,
    pub frequency: Frequency,
    pub times_of_day: Vec<String>,
    #[serde(serialize_with = "serialize_calendar_date")]
    pub start_date: Option<NaiveDate>,
    #[serde(serialize_with = "serialize_calendar_date")]
    pub end_date: Option<NaiveDate>,
    pub notes: Option<String>,
    pub is_active: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct CreateMedication {
    pub name: String,
    pub dosage: String,
    #[serde(flatten)]
    pub details: Details,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct Details {
    #[serde(default, deserialize_with = "present")]
    pub generic_name: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub unit: Option<Option<String>>,
    #[serde(default, deserialize_with = "non_null")]
    pub frequency: Option<Frequency>,
    #[serde(default, deserialize_with = "non_null")]
    pub times_of_day: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present_calendar_date")]
    pub start_date: Option<Option<NaiveDate>>,
    #[serde(default, deserialize_with = "present_calendar_date")]
    pub end_date: Option<Option<NaiveDate>>,
    #[serde(default, deserialize_with = "present")]
    pub notes: Option<Option<String>>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct UpdateMedication {
    #[serde(default, deserialize_with = "non_null")]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "non_null")]
    pub dosage: Option<String>,
    #[serde(default, deserialize_with = "non_null")]
    pub is_active: Option<bool>,
    #[serde(flatten)]
    pub details: Details,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct LogDose {
    #[serde(default, deserialize_with = "optional_timestamp")]
    pub taken_at: Option<DateTime<Utc>>,
    #[serde(default, deserialize_with = "non_null")]
    pub status: Option<DoseStatus>,
    pub notes: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct DoseLog {
    pub id: Uuid,
    pub medication_id: Uuid,
    pub owner_id: Uuid,
    pub taken_at: String,
    pub status: DoseStatus,
    pub notes: Option<String>,
    pub created_at: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
pub struct Adherence {
    pub taken: u64,
    pub total: u64,
    pub rate: f64,
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    input: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(input).map(Some)
}

fn non_null<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    input: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(input).map(Some)
}

pub(crate) fn parse_timestamp(value: &str) -> Option<DateTime<Utc>> {
    value.parse::<DateTime<Utc>>().ok().or_else(|| {
        NaiveDate::parse_from_str(value, "%Y-%m-%d")
            .ok()
            .and_then(|date| date.and_hms_opt(0, 0, 0))
            .map(|date| date.and_utc())
    })
}

fn optional_timestamp<'de, D: Deserializer<'de>>(
    input: D,
) -> Result<Option<DateTime<Utc>>, D::Error> {
    let raw = String::deserialize(input)?;
    parse_timestamp(&raw)
        .map(Some)
        .ok_or_else(|| D::Error::custom("Invalid timestamp"))
}

pub(crate) fn parse_calendar_date(value: &str) -> Option<NaiveDate> {
    value.parse().ok().or_else(|| {
        DateTime::parse_from_rfc3339(value)
            .ok()
            .map(|time| time.date_naive())
    })
}

fn present_calendar_date<'de, D: Deserializer<'de>>(
    input: D,
) -> Result<Option<Option<NaiveDate>>, D::Error> {
    Option::<String>::deserialize(input)?
        .map(|value| parse_calendar_date(&value).ok_or_else(|| D::Error::custom("Invalid date")))
        .transpose()
        .map(Some)
}

fn serialize_calendar_date<S: Serializer>(
    value: &Option<NaiveDate>,
    encoder: S,
) -> Result<S::Ok, S::Error> {
    let Some(date) = value else {
        return encoder.serialize_none();
    };
    let midnight = date.and_time(NaiveTime::MIN);
    // The published PostgreSQL client reads DATE columns as local-midnight JS dates.
    let time = Local.from_local_datetime(&midnight).earliest().map_or_else(
        || {
            // A midnight skipped by a clock change uses the offset before the gap.
            let offset = midnight
                .checked_sub_days(Days::new(1))
                .and_then(|previous| Local.from_local_datetime(&previous).earliest())
                .map_or(0, |previous| previous.offset().local_minus_utc());
            midnight
                .and_utc()
                .checked_sub_signed(TimeDelta::seconds(i64::from(offset)))
                .unwrap_or_else(|| midnight.and_utc())
        },
        |local| local.to_utc(),
    );
    encoder.serialize_some(&timestamp(time))
}

fn timestamp(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Millis, true)
}
