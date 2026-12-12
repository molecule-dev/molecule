use std::sync::Arc;

use async_trait::async_trait;
use chrono::TimeDelta;
use molecule_api::{
    http::HttpError,
    secrets::{Definition, Definitions},
    wearable::{
        CredentialsStore, DailyActivity, DateRange, HeartRateSummary, SleepSession, SleepStage,
        SleepStageSegment, SleepStageSummary, UserConnection, WearableDate, WearableProvider,
        WeightEntry,
    },
};
use serde::Deserialize;

use crate::{
    oauth::{AuthorizationStart, CloudAuth, OAuthConfig, random_base64},
    time::{format_instant, parse_instant},
};

pub const PROVIDER_NAME: &str = "oura";
const HYPNOGRAM_SECONDS: i64 = 300;

pub fn secret_definitions() -> Vec<Definition> {
    let mut id = Definition::required(
        "OAUTH_OURA_CLIENT_ID",
        "Oura OAuth client ID — Create an OAuth application in the Oura Cloud developer portal.",
    );
    id.help_url = Some("https://cloud.ouraring.com/oauth/applications".to_owned());

    let mut secret = Definition::required(
        "OAUTH_OURA_CLIENT_SECRET",
        "Oura client secret — Shown when creating the OAuth application in Oura Cloud.",
    );
    secret.help_url = Some("https://cloud.ouraring.com/oauth/applications".to_owned());

    vec![id, secret]
}

pub fn register_secrets(definitions: &Definitions) {
    definitions.register_many(secret_definitions());
}

pub fn map_sleep_phase_digit(phase: char) -> SleepStage {
    match phase {
        '1' => SleepStage::Deep,
        '2' => SleepStage::Light,
        '3' => SleepStage::Rem,
        '4' => SleepStage::Awake,
        _ => SleepStage::Unknown,
    }
}

pub fn decode_oura_hypnogram(phases: &str, bedtime_start: &str) -> Option<Vec<SleepStageSegment>> {
    decode_hypnogram(phases, bedtime_start)
}

pub struct Oura {
    auth: CloudAuth,
}

impl Oura {
    pub fn new(
        config: OAuthConfig,
        credentials: Arc<dyn CredentialsStore>,
    ) -> Result<Self, HttpError> {
        Ok(Self {
            auth: CloudAuth::new(PROVIDER_NAME, config, credentials)?,
        })
    }

    pub fn from_env(
        redirect_uri: impl Into<String>,
        credentials: Arc<dyn CredentialsStore>,
    ) -> Result<Self, HttpError> {
        let client_id =
            std::env::var("OAUTH_OURA_CLIENT_ID").map_err(|_| HttpError::InvalidConfiguration)?;
        let secret = std::env::var("OAUTH_OURA_CLIENT_SECRET")
            .map_err(|_| HttpError::InvalidConfiguration)?;
        Self::new(
            OAuthConfig::oura(client_id, secret, redirect_uri),
            credentials,
        )
    }

    pub fn start_authorize(&self) -> Result<AuthorizationStart, HttpError> {
        Ok(self.auth.authorize(random_base64::<16>()?, None))
    }

    async fn daily_data<T: serde::de::DeserializeOwned>(
        &self,
        user_id: &str,
        endpoint: &str,
        date: WearableDate,
    ) -> Result<Vec<T>, HttpError> {
        let date = date.to_string();
        let raw: Collection<T> = self
            .auth
            .get(
                user_id,
                &["usercollection", endpoint],
                &[("start_date", &date), ("end_date", &date)],
                false,
            )
            .await?;
        Ok(raw.data.unwrap_or_default())
    }
}

#[async_trait]
impl WearableProvider for Oura {
    fn provider_name(&self) -> &'static str {
        PROVIDER_NAME
    }

    async fn get_daily_activity(
        &self,
        user_id: &str,
        date: WearableDate,
    ) -> Result<DailyActivity, HttpError> {
        let mut entries: Vec<Activity> = self.daily_data(user_id, "daily_activity", date).await?;
        let entry = entries
            .iter()
            .position(|entry| entry.parsed_day() == Some(date))
            .map(|index| entries.swap_remove(index))
            .or_else(|| entries.into_iter().next())
            .unwrap_or_default();
        Ok(DailyActivity {
            date: entry.parsed_day().unwrap_or(date),
            steps: entry.steps.unwrap_or_default(),
            distance_meters: entry.equivalent_walking_distance.unwrap_or_default(),
            calories_out: entry.total_calories.unwrap_or_default(),
            active_minutes: minutes(
                entry.high_activity_time.unwrap_or_default()
                    + entry.medium_activity_time.unwrap_or_default()
                    + entry.low_activity_time.unwrap_or_default(),
            ),
            floors: None,
            elevation_meters: None,
            resting_heart_rate: None,
        })
    }

    async fn get_daily_sleep(
        &self,
        user_id: &str,
        date: WearableDate,
    ) -> Result<Vec<SleepSession>, HttpError> {
        let entries: Vec<Sleep> = self.daily_data(user_id, "sleep", date).await?;
        let mut sessions: Vec<_> = entries
            .into_iter()
            .map(|entry| entry.normalize(date))
            .collect();
        sessions.sort_by_key(|session| parse_instant(&session.start));
        Ok(sessions)
    }

    async fn get_daily_heart_rate(
        &self,
        user_id: &str,
        date: WearableDate,
    ) -> Result<HeartRateSummary, HttpError> {
        let raw: Collection<HeartSample> = self
            .auth
            .get(
                user_id,
                &["usercollection", "heartrate"],
                &[
                    ("start_datetime", &format!("{date}T00:00:00+00:00")),
                    ("end_datetime", &format!("{date}T23:59:59+00:00")),
                ],
                false,
            )
            .await?;
        let resting_heart_rate = raw
            .data
            .unwrap_or_default()
            .into_iter()
            .filter_map(|sample| {
                sample
                    .bpm
                    .filter(|bpm| bpm.is_finite() && *bpm > 0.0 && *bpm <= f64::from(u32::MAX))
                    .map(|bpm| bpm.round() as u32)
            })
            .min();
        Ok(HeartRateSummary {
            date,
            resting_heart_rate,
            zones: None,
        })
    }

    async fn get_weight(
        &self,
        _user_id: &str,
        _range: DateRange,
    ) -> Result<Vec<WeightEntry>, HttpError> {
        Ok(Vec::new())
    }

    async fn connect(&self, user_id: &str, code: &str) -> Result<UserConnection, HttpError> {
        self.auth.connect(user_id, code, None).await
    }

    async fn refresh_connection(&self, user_id: &str) -> Result<UserConnection, HttpError> {
        self.auth.refresh_connection(user_id).await
    }

    async fn disconnect(&self, user_id: &str) -> Result<(), HttpError> {
        self.auth.disconnect(user_id, "access_token").await
    }
}

#[derive(Deserialize)]
struct Collection<T> {
    data: Option<Vec<T>>,
}

#[derive(Default, Deserialize)]
struct Activity {
    day: Option<String>,
    steps: Option<u64>,
    equivalent_walking_distance: Option<f64>,
    total_calories: Option<f64>,
    high_activity_time: Option<f64>,
    medium_activity_time: Option<f64>,
    low_activity_time: Option<f64>,
}

impl Activity {
    fn parsed_day(&self) -> Option<WearableDate> {
        self.day.as_deref().and_then(|value| value.parse().ok())
    }
}

#[derive(Deserialize)]
struct Sleep {
    id: String,
    day: Option<String>,
    bedtime_start: String,
    bedtime_end: String,
    #[serde(rename = "type")]
    kind: Option<String>,
    total_sleep_duration: Option<f64>,
    time_in_bed: Option<f64>,
    awake_time: Option<f64>,
    light_sleep_duration: Option<f64>,
    deep_sleep_duration: Option<f64>,
    rem_sleep_duration: Option<f64>,
    efficiency: Option<f64>,
    sleep_phase_5_min: Option<String>,
}

impl Sleep {
    fn normalize(self, date: WearableDate) -> SleepSession {
        let total_sleep = self.total_sleep_duration.unwrap_or_default();
        let time_in_bed = self.time_in_bed.unwrap_or(total_sleep);
        let stage_summary = SleepStageSummary {
            awake_minutes: self.awake_time.map(minutes),
            light_minutes: self.light_sleep_duration.map(minutes),
            deep_minutes: self.deep_sleep_duration.map(minutes),
            rem_minutes: self.rem_sleep_duration.map(minutes),
            restless_minutes: None,
        };
        let segments = self
            .sleep_phase_5_min
            .as_deref()
            .and_then(|phases| decode_hypnogram(phases, &self.bedtime_start));
        SleepSession {
            id: self.id,
            date: self
                .day
                .as_deref()
                .and_then(|value| value.parse().ok())
                .unwrap_or(date),
            start: self.bedtime_start,
            end: self.bedtime_end,
            time_in_bed_minutes: minutes(time_in_bed),
            time_asleep_minutes: minutes(total_sleep),
            efficiency: self.efficiency,
            is_main_sleep: self.kind.as_deref() == Some("long_sleep"),
            stage_summary: (stage_summary != SleepStageSummary::default()).then_some(stage_summary),
            segments,
        }
    }
}

#[derive(Deserialize)]
struct HeartSample {
    bpm: Option<f64>,
}

fn minutes(seconds: f64) -> f64 {
    (seconds / 60.0).round()
}

fn decode_hypnogram(phases: &str, start: &str) -> Option<Vec<SleepStageSegment>> {
    let mut start = parse_instant(start)?;
    let stages = phases.chars().map(map_sleep_phase_digit);
    let mut stages = stages.peekable();
    let mut segments = Vec::new();
    while let Some(stage) = stages.next() {
        let mut seconds = HYPNOGRAM_SECONDS;
        while stages.next_if_eq(&stage).is_some() {
            seconds += HYPNOGRAM_SECONDS;
        }
        let end = start.checked_add_signed(TimeDelta::seconds(seconds))?;
        segments.push(SleepStageSegment {
            stage,
            start: format_instant(start),
            end: format_instant(end),
            duration_seconds: seconds as u64,
        });
        start = end;
    }
    (!segments.is_empty()).then_some(segments)
}
