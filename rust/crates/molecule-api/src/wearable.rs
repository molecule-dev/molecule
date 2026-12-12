//! Named wearable providers and normalized daily activity, heart rate, and sleep.

use std::sync::Arc;

use async_trait::async_trait;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::{
    bond::{Category, MissingBond, Registry},
    http::HttpError,
};

pub const WEARABLE: Category<dyn WearableProvider> = Category::new("wearable");

pub type WearableDate = NaiveDate;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct DateRange {
    pub start: WearableDate,
    pub end: WearableDate,
}

/// Secret-bearing state for app-owned credential storage.
#[derive(Clone)]
pub struct UserConnection {
    pub user_id: String,
    pub provider_account_id: String,
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at: Option<i64>,
    pub scopes: Option<Vec<String>>,
    pub connected_at: i64,
}

/// Persist tokens securely and segregate records by both user and provider.
#[async_trait]
pub trait CredentialsStore: Send + Sync {
    async fn read(
        &self,
        user_id: &str,
        provider_name: &str,
    ) -> Result<Option<UserConnection>, HttpError>;

    async fn write(
        &self,
        provider_name: &str,
        connection: &UserConnection,
    ) -> Result<(), HttpError>;

    async fn remove(&self, user_id: &str, provider_name: &str) -> Result<(), HttpError>;
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyActivity {
    pub date: WearableDate,
    pub steps: u64,
    pub distance_meters: f64,
    pub calories_out: f64,
    pub active_minutes: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub floors: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elevation_meters: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resting_heart_rate: Option<u32>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SleepStage {
    Awake,
    Light,
    Deep,
    Rem,
    Restless,
    Asleep,
    Unknown,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SleepStageSegment {
    pub stage: SleepStage,
    pub start: String,
    pub end: String,
    pub duration_seconds: u64,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SleepStageSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub awake_minutes: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub light_minutes: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deep_minutes: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rem_minutes: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restless_minutes: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SleepSession {
    pub id: String,
    pub date: WearableDate,
    pub start: String,
    pub end: String,
    pub time_in_bed_minutes: f64,
    pub time_asleep_minutes: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub efficiency: Option<f64>,
    pub is_main_sleep: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage_summary: Option<SleepStageSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segments: Option<Vec<SleepStageSegment>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartRateZone {
    pub name: String,
    pub min_bpm: u32,
    pub max_bpm: u32,
    pub minutes: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calories_out: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartRateSummary {
    pub date: WearableDate,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resting_heart_rate: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub zones: Option<Vec<HeartRateZone>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WeightEntry {
    pub recorded_at: String,
    pub date: WearableDate,
    pub weight_kg: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_fat_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bmi: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

#[async_trait]
pub trait WearableProvider: Send + Sync {
    fn provider_name(&self) -> &'static str;

    async fn get_daily_activity(
        &self,
        user_id: &str,
        date: WearableDate,
    ) -> Result<DailyActivity, HttpError>;

    async fn get_daily_sleep(
        &self,
        user_id: &str,
        date: WearableDate,
    ) -> Result<Vec<SleepSession>, HttpError>;

    async fn get_daily_heart_rate(
        &self,
        user_id: &str,
        date: WearableDate,
    ) -> Result<HeartRateSummary, HttpError>;

    async fn get_weight(
        &self,
        user_id: &str,
        range: DateRange,
    ) -> Result<Vec<WeightEntry>, HttpError>;

    async fn connect(&self, user_id: &str, code: &str) -> Result<UserConnection, HttpError>;

    async fn refresh_connection(&self, user_id: &str) -> Result<UserConnection, HttpError>;

    async fn disconnect(&self, user_id: &str) -> Result<(), HttpError>;
}

pub fn bond_provider(registry: &Registry, provider: Arc<dyn WearableProvider>) {
    registry.bond_named(WEARABLE, provider.provider_name(), provider);
}

pub fn provider(registry: &Registry, name: &str) -> Result<Arc<dyn WearableProvider>, MissingBond> {
    registry.require_named(WEARABLE, name)
}

pub fn provider_names(registry: &Registry) -> Vec<String> {
    registry
        .named_in_order(WEARABLE)
        .into_iter()
        .map(|(name, _)| name)
        .collect()
}
