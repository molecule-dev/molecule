//! Metric weather observations and forecasts over swappable weather providers.

mod client;

pub use client::{WeatherClient, WeatherClientError};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::bond::Category;
use crate::geolocation::LatLng;
use crate::http::HttpError;
use crate::timestamp::serialize_iso_millis;

pub const WEATHER: Category<dyn WeatherProvider> = Category::new("weather");

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Location {
    pub lat: f64,
    pub lon: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
}

impl Location {
    pub fn is_valid(&self) -> bool {
        LatLng {
            lat: self.lat,
            lng: self.lon,
        }
        .is_valid()
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindReading {
    pub speed_kmh: f64,
    pub direction_deg: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gust_kmh: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentWeather {
    #[serde(serialize_with = "serialize_iso_millis")]
    pub time: DateTime<Utc>,
    pub temperature_c: f64,
    pub feels_like_c: f64,
    pub humidity: f64,
    pub precipitation_mm: f64,
    pub wind: WindReading,
    pub code: u16,
    pub summary: String,
}

pub type HourlyForecast = CurrentWeather;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyForecast {
    #[serde(serialize_with = "serialize_iso_millis")]
    pub date: DateTime<Utc>,
    pub temperature_min_c: f64,
    pub temperature_max_c: f64,
    pub feels_like_min_c: f64,
    pub feels_like_max_c: f64,
    pub humidity: f64,
    pub precipitation_mm: f64,
    pub wind: WindReading,
    pub code: u16,
    pub summary: String,
}

#[async_trait]
pub trait WeatherProvider: Send + Sync {
    async fn current(&self, location: &Location) -> Result<CurrentWeather, HttpError>;
    async fn forecast(
        &self,
        location: &Location,
        days: Option<usize>,
    ) -> Result<Vec<DailyForecast>, HttpError>;
    async fn hourly(
        &self,
        location: &Location,
        hours: Option<usize>,
    ) -> Result<Vec<HourlyForecast>, HttpError>;
}
