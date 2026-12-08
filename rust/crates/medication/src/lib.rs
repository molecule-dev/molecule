//! Owner-scoped medication records and dose logs.

mod routes;
mod store;
mod validation;

use chrono::{DateTime, NaiveDate, SecondsFormat, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

pub use routes::Medications;
pub use store::MedicationStore;

#[derive(Clone, Copy, Default, Deserialize, Eq, PartialEq, Serialize)]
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

#[derive(Clone, Copy, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DoseStatus {
    #[default]
    Taken,
    Skipped,
    Late,
    Missed,
}

#[derive(Serialize)]
pub struct Medication {
    pub id: Uuid,
    pub owner_id: Uuid,
    pub name: String,
    pub generic_name: Option<String>,
    pub dosage: String,
    pub unit: Option<String>,
    pub frequency: Frequency,
    pub times_of_day: Vec<String>,
    pub start_date: Option<NaiveDate>,
    pub end_date: Option<NaiveDate>,
    pub notes: Option<String>,
    pub is_active: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Deserialize)]
pub struct CreateMedication {
    pub name: String,
    pub dosage: String,
    #[serde(flatten)]
    pub details: Details,
}

#[derive(Default, Deserialize)]
pub struct Details {
    #[serde(default, deserialize_with = "present")]
    pub generic_name: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub unit: Option<Option<String>>,
    #[serde(default, deserialize_with = "non_null")]
    pub frequency: Option<Frequency>,
    #[serde(default, deserialize_with = "non_null")]
    pub times_of_day: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present")]
    pub start_date: Option<Option<NaiveDate>>,
    #[serde(default, deserialize_with = "present")]
    pub end_date: Option<Option<NaiveDate>>,
    #[serde(default, deserialize_with = "present")]
    pub notes: Option<Option<String>>,
}

#[derive(Default, Deserialize)]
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

#[derive(Default, Deserialize)]
pub struct LogDose {
    #[serde(default, deserialize_with = "non_null")]
    pub taken_at: Option<DateTime<Utc>>,
    #[serde(default, deserialize_with = "non_null")]
    pub status: Option<DoseStatus>,
    pub notes: Option<String>,
}

#[derive(Serialize)]
pub struct DoseLog {
    pub id: Uuid,
    pub medication_id: Uuid,
    pub owner_id: Uuid,
    pub taken_at: String,
    pub status: DoseStatus,
    pub notes: Option<String>,
    pub created_at: String,
}

#[derive(Default, Serialize)]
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

fn timestamp(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Millis, true)
}
