use std::{collections::HashMap, sync::Arc};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Days;
use molecule_api::{
    http::HttpError,
    secrets::{Definition, Definitions},
    wearable::{
        CredentialsStore, DailyActivity, DateRange, HeartRateSummary, HeartRateZone, SleepSession,
        SleepStage, SleepStageSegment, SleepStageSummary, UserConnection, WearableDate,
        WearableProvider, WeightEntry,
    },
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::oauth::{AuthorizationStart, CloudAuth, OAuthConfig, random_base64};
use crate::time::{format_instant, parse_instant};

pub const PROVIDER_NAME: &str = "fitbit";

pub fn secret_definitions() -> Vec<Definition> {
    let mut id = Definition::required(
        "OAUTH_FITBIT_CLIENT_ID",
        "Fitbit OAuth client ID — Register an application at dev.fitbit.com and copy the OAuth 2.0 Client ID.",
    );
    id.help_url = Some("https://dev.fitbit.com/apps".to_owned());

    let mut secret = Definition::required(
        "OAUTH_FITBIT_CLIENT_SECRET",
        "Fitbit client secret — Shown on your registered Fitbit application page.",
    );
    secret.help_url = Some("https://dev.fitbit.com/apps".to_owned());
    secret.required = false;

    vec![id, secret]
}

pub fn register_secrets(definitions: &Definitions) {
    definitions.register_many(secret_definitions());
}

pub fn map_sleep_stage(level: &str) -> SleepStage {
    match level {
        "wake" | "awake" => SleepStage::Awake,
        "light" => SleepStage::Light,
        "deep" => SleepStage::Deep,
        "rem" => SleepStage::Rem,
        "restless" => SleepStage::Restless,
        "asleep" => SleepStage::Asleep,
        _ => SleepStage::Unknown,
    }
}

/// A short-lived, single-use PKCE store owned by the application.
#[async_trait]
pub trait VerifierStore: Send + Sync {
    async fn put(&self, key: &str, verifier: &str) -> Result<(), HttpError>;
    async fn take(&self, key: &str) -> Result<Option<Zeroizing<String>>, HttpError>;
}

pub struct Fitbit {
    auth: CloudAuth,
    verifiers: Option<Arc<dyn VerifierStore>>,
}

impl Fitbit {
    pub fn new(
        config: OAuthConfig,
        credentials: Arc<dyn CredentialsStore>,
        verifiers: Option<Arc<dyn VerifierStore>>,
    ) -> Result<Self, HttpError> {
        Ok(Self {
            auth: CloudAuth::new(PROVIDER_NAME, config, credentials)?,
            verifiers,
        })
    }

    pub fn from_env(
        redirect_uri: impl Into<String>,
        credentials: Arc<dyn CredentialsStore>,
        verifiers: Option<Arc<dyn VerifierStore>>,
    ) -> Result<Self, HttpError> {
        let client_id =
            std::env::var("OAUTH_FITBIT_CLIENT_ID").map_err(|_| HttpError::InvalidConfiguration)?;
        let mut config = OAuthConfig::fitbit(client_id, redirect_uri);
        config.client_secret = std::env::var("OAUTH_FITBIT_CLIENT_SECRET")
            .ok()
            .filter(|secret| !secret.is_empty())
            .map(Zeroizing::new);
        Self::new(config, credentials, verifiers)
    }

    pub async fn start_authorize(&self) -> Result<AuthorizationStart, HttpError> {
        let verifiers = self
            .verifiers
            .as_ref()
            .ok_or(HttpError::InvalidConfiguration)?;
        let verifier = Zeroizing::new(random_base64::<32>()?);
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let state = random_base64::<16>()?;
        verifiers.put(&state, &verifier).await?;
        Ok(self.auth.authorize(state, Some(&challenge)))
    }

    /// Exchange a code after the application validates state and takes the verifier.
    pub async fn connect_with_verifier(
        &self,
        user_id: &str,
        code: &str,
        verifier: &str,
    ) -> Result<UserConnection, HttpError> {
        if !(43..=128).contains(&verifier.len())
            || !verifier
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-._~".contains(&byte))
        {
            return Err(HttpError::InvalidRequest);
        }
        self.auth.connect(user_id, code, Some(verifier)).await
    }
}

#[async_trait]
impl WearableProvider for Fitbit {
    fn provider_name(&self) -> &'static str {
        PROVIDER_NAME
    }

    async fn get_daily_activity(
        &self,
        user_id: &str,
        date: WearableDate,
    ) -> Result<DailyActivity, HttpError> {
        let path = format!("{date}.json");
        let raw: ActivityResponse = self
            .auth
            .get(
                user_id,
                &["user", "-", "activities", "date", &path],
                &[],
                true,
            )
            .await?;
        let summary = raw.summary.unwrap_or_default();
        let distance_km = summary
            .distances
            .iter()
            .find(|item| item.activity == "total")
            .map_or_else(
                || summary.distances.iter().map(|item| item.distance).sum(),
                |item| item.distance,
            );
        Ok(DailyActivity {
            date,
            steps: summary.steps.unwrap_or_default(),
            distance_meters: 1000.0 * distance_km,
            calories_out: summary.calories_out.unwrap_or_default(),
            active_minutes: summary.very_active_minutes.unwrap_or_default()
                + summary.fairly_active_minutes.unwrap_or_default()
                + summary.lightly_active_minutes.unwrap_or_default(),
            floors: summary.floors,
            elevation_meters: summary.elevation,
            resting_heart_rate: summary.resting_heart_rate,
        })
    }

    async fn get_daily_sleep(
        &self,
        user_id: &str,
        date: WearableDate,
    ) -> Result<Vec<SleepSession>, HttpError> {
        let path = format!("{date}.json");
        let raw: SleepResponse = self
            .auth
            .get(user_id, &["user", "-", "sleep", "date", &path], &[], true)
            .await?;
        let mut sessions = raw
            .sleep
            .unwrap_or_default()
            .into_iter()
            .map(|session| session.normalize(date))
            .collect::<Result<Vec<_>, _>>()?;
        sessions.sort_by_key(|session| parse_instant(&session.start));
        Ok(sessions)
    }

    async fn get_daily_heart_rate(
        &self,
        user_id: &str,
        date: WearableDate,
    ) -> Result<HeartRateSummary, HttpError> {
        let raw: HeartResponse = self
            .auth
            .get(
                user_id,
                &[
                    "user",
                    "-",
                    "activities",
                    "heart",
                    "date",
                    &date.to_string(),
                    "1d.json",
                ],
                &[],
                true,
            )
            .await?;
        let day = raw
            .days
            .unwrap_or_default()
            .into_iter()
            .next()
            .unwrap_or_default();
        let value = day.value.unwrap_or_default();
        Ok(HeartRateSummary {
            date: day
                .date_time
                .and_then(|value| value.parse().ok())
                .unwrap_or(date),
            resting_heart_rate: value.resting_heart_rate,
            zones: value.heart_rate_zones.map(|zones| {
                zones
                    .into_iter()
                    .filter_map(|zone| {
                        Some(HeartRateZone {
                            name: zone.name.unwrap_or_else(|| "unknown".into()),
                            min_bpm: zone.min?,
                            max_bpm: zone.max?,
                            minutes: zone.minutes.unwrap_or_default(),
                            calories_out: zone.calories_out,
                        })
                    })
                    .collect()
            }),
        })
    }

    async fn get_weight(
        &self,
        user_id: &str,
        range: DateRange,
    ) -> Result<Vec<WeightEntry>, HttpError> {
        if range.start > range.end {
            return Err(HttpError::InvalidRequest);
        }
        let last = range
            .start
            .checked_add_days(Days::new(30))
            .unwrap_or(range.end)
            .min(range.end);
        let raw: WeightResponse = self
            .auth
            .get(
                user_id,
                &[
                    "user",
                    "-",
                    "body",
                    "log",
                    "weight",
                    "date",
                    &range.start.to_string(),
                    &format!("{last}.json"),
                ],
                &[],
                true,
            )
            .await?;
        let mut entries: Vec<_> = raw
            .weight
            .unwrap_or_default()
            .into_iter()
            .map(|entry| WeightEntry {
                id: entry.log_id.map(|id| id.to_string()),
                recorded_at: format!(
                    "{}T{}Z",
                    entry.date,
                    entry.time.as_deref().unwrap_or("00:00:00")
                ),
                date: entry.date,
                weight_kg: entry.weight,
                body_fat_percent: entry.fat,
                bmi: entry.bmi,
            })
            .collect();
        entries.sort_by(|first, second| first.recorded_at.cmp(&second.recorded_at));
        Ok(entries)
    }

    async fn connect(&self, user_id: &str, code: &str) -> Result<UserConnection, HttpError> {
        let verifiers = self
            .verifiers
            .as_ref()
            .ok_or(HttpError::InvalidConfiguration)?;
        let verifier = verifiers
            .take(code)
            .await?
            .ok_or(HttpError::InvalidRequest)?;
        self.connect_with_verifier(user_id, code, &verifier).await
    }

    async fn refresh_connection(&self, user_id: &str) -> Result<UserConnection, HttpError> {
        self.auth.refresh_connection(user_id).await
    }

    async fn disconnect(&self, user_id: &str) -> Result<(), HttpError> {
        self.auth.disconnect(user_id, "token").await
    }
}

#[derive(Deserialize)]
struct ActivityResponse {
    summary: Option<Activity>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Activity {
    steps: Option<u64>,
    #[serde(default)]
    distances: Vec<Distance>,
    calories_out: Option<f64>,
    fairly_active_minutes: Option<f64>,
    very_active_minutes: Option<f64>,
    lightly_active_minutes: Option<f64>,
    floors: Option<u64>,
    elevation: Option<f64>,
    resting_heart_rate: Option<u32>,
}

#[derive(Deserialize)]
struct Distance {
    activity: String,
    distance: f64,
}

#[derive(Deserialize)]
struct SleepResponse {
    sleep: Option<Vec<Sleep>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sleep {
    log_id: u64,
    date_of_sleep: Option<String>,
    start_time: String,
    end_time: String,
    duration: Option<f64>,
    efficiency: Option<f64>,
    is_main_sleep: Option<bool>,
    minutes_asleep: Option<f64>,
    time_in_bed: Option<f64>,
    levels: Option<Levels>,
}

impl Sleep {
    fn normalize(self, date: WearableDate) -> Result<SleepSession, HttpError> {
        let levels = self.levels.unwrap_or_default();
        let segments = levels
            .data
            .map(|data| {
                data.into_iter()
                    .map(Segment::normalize)
                    .collect::<Result<Vec<_>, _>>()
            })
            .transpose()?;
        let stage_summary = levels.summary.and_then(|summary| {
            let minutes = |stage| summary.get(stage).and_then(|level| level.minutes);
            let result = SleepStageSummary {
                awake_minutes: minutes("wake").or_else(|| minutes("awake")),
                light_minutes: minutes("light"),
                deep_minutes: minutes("deep"),
                rem_minutes: minutes("rem"),
                restless_minutes: minutes("restless"),
            };
            (result != SleepStageSummary::default()).then_some(result)
        });
        let minutes = self.duration.unwrap_or_default() / 60_000.0;
        Ok(SleepSession {
            id: self.log_id.to_string(),
            date: self
                .date_of_sleep
                .and_then(|value| value.parse().ok())
                .unwrap_or(date),
            start: self.start_time,
            end: self.end_time,
            time_in_bed_minutes: self.time_in_bed.unwrap_or(minutes.round()),
            time_asleep_minutes: self
                .minutes_asleep
                .unwrap_or((minutes * self.efficiency.unwrap_or(100.0) / 100.0).round()),
            efficiency: self.efficiency,
            is_main_sleep: self.is_main_sleep.unwrap_or_default(),
            stage_summary,
            segments,
        })
    }
}

#[derive(Default, Deserialize)]
struct Levels {
    summary: Option<HashMap<String, Level>>,
    data: Option<Vec<Segment>>,
}

#[derive(Deserialize)]
struct Level {
    minutes: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Segment {
    date_time: String,
    level: String,
    seconds: u64,
}

impl Segment {
    fn normalize(self) -> Result<SleepStageSegment, HttpError> {
        let start = parse_instant(&self.date_time).ok_or(HttpError::InvalidResponse)?;
        let duration = chrono::TimeDelta::from_std(std::time::Duration::from_secs(self.seconds))
            .map_err(|_| HttpError::InvalidResponse)?;
        let end = start
            .checked_add_signed(duration)
            .ok_or(HttpError::InvalidResponse)?;
        let stage = map_sleep_stage(self.level.as_str());
        Ok(SleepStageSegment {
            stage,
            start: format_instant(start),
            end: format_instant(end),
            duration_seconds: self.seconds,
        })
    }
}

#[derive(Deserialize)]
struct HeartResponse {
    #[serde(rename = "activities-heart")]
    days: Option<Vec<HeartDay>>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeartDay {
    date_time: Option<String>,
    value: Option<HeartValues>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeartValues {
    resting_heart_rate: Option<u32>,
    heart_rate_zones: Option<Vec<Zone>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Zone {
    name: Option<String>,
    min: Option<u32>,
    max: Option<u32>,
    minutes: Option<f64>,
    calories_out: Option<f64>,
}

#[derive(Deserialize)]
struct WeightResponse {
    weight: Option<Vec<Weight>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Weight {
    log_id: Option<u64>,
    date: WearableDate,
    time: Option<String>,
    weight: f64,
    bmi: Option<f64>,
    fat: Option<f64>,
}
