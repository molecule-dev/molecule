//! Open-Meteo forecast API with location-aware timestamp normalization.

use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, TimeZone, Utc};
use http::{Method, header::ACCEPT};
use molecule_api::http::HttpError;
use molecule_api::secrets::SecretValue;
use molecule_api::weather::{
    CurrentWeather, DailyForecast, HourlyForecast, Location, WeatherProvider, WindReading,
};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::Deserialize;
use url::Url;

use crate::{DEFAULT_FORECAST_DAYS, DEFAULT_HOURLY_HOURS, summarize_wmo};

const OBSERVATION_VARS: &str = "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,wind_speed_10m,wind_direction_10m,wind_gusts_10m,weather_code";
const DAILY_VARS: &str = "temperature_2m_min,temperature_2m_max,apparent_temperature_min,apparent_temperature_max,relative_humidity_2m_mean,precipitation_sum,wind_speed_10m_max,wind_direction_10m_dominant,wind_gusts_10m_max,weather_code";

pub struct OpenMeteoConfig {
    pub base_url: String,
    pub default_timezone: String,
    pub timeout: Duration,
}

impl Default for OpenMeteoConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.open-meteo.com/v1".to_owned(),
            default_timezone: "auto".to_owned(),
            timeout: Duration::from_secs(10),
        }
    }
}

pub struct OpenMeteo {
    client: ServiceClient,
    key: Option<SecretValue>,
    default_timezone: String,
}

impl OpenMeteo {
    pub fn new(key: Option<&str>, config: OpenMeteoConfig) -> Result<Self, HttpError> {
        let endpoint = Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        let client = ServiceClient::new(endpoint.as_str(), None, config.timeout)?;
        Ok(Self {
            client,
            key: key.filter(|value| !value.is_empty()).map(SecretValue::new),
            default_timezone: config.default_timezone,
        })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = std::env::var("OPEN_METEO_API_KEY").ok();
        let mut config = OpenMeteoConfig::default();
        if let Some(url) = std::env::var("OPEN_METEO_BASE_URL")
            .ok()
            .filter(|url| !url.is_empty())
        {
            config.base_url = url;
        }
        Self::new(key.as_deref(), config)
    }

    async fn request(
        &self,
        location: &Location,
        group: &str,
        vars: &str,
        days: Option<usize>,
    ) -> Result<Forecast, HttpError> {
        if !location.is_valid() {
            return Err(HttpError::InvalidRequest);
        }
        let timezone = location
            .timezone
            .as_deref()
            .unwrap_or(&self.default_timezone);
        let mut query = vec![
            ("latitude", location.lat.to_string()),
            ("longitude", location.lon.to_string()),
            ("timezone", timezone.to_owned()),
            (group, vars.to_owned()),
        ];
        if let Some(key) = &self.key {
            query.push(("apikey", key.expose().to_owned()));
        }
        if let Some(days) = days {
            query.push(("forecast_days", days.to_string()));
        }
        let req = self
            .client
            .request(Method::GET, &["forecast"])?
            .header(ACCEPT, "application/json")
            .query(&query);
        json(accepted(send(req).await?)?).await
    }
}

#[async_trait]
impl WeatherProvider for OpenMeteo {
    async fn current(&self, location: &Location) -> Result<CurrentWeather, HttpError> {
        let forecast = self
            .request(location, "current", OBSERVATION_VARS, None)
            .await?;
        if let Some(current) = forecast.current {
            return current.normalize(forecast.utc_offset_seconds);
        }
        forecast
            .hourly
            .ok_or(HttpError::InvalidResponse)?
            .point(0, forecast.utc_offset_seconds)
    }

    async fn forecast(
        &self,
        location: &Location,
        days: Option<usize>,
    ) -> Result<Vec<DailyForecast>, HttpError> {
        let days = days.unwrap_or(DEFAULT_FORECAST_DAYS);
        let forecast = self
            .request(location, "daily", DAILY_VARS, Some(days))
            .await?;
        let Some(daily) = forecast.daily else {
            return Ok(Vec::new());
        };
        (0..days.min(daily.time.len()))
            .map(|i| daily.point(i, forecast.utc_offset_seconds))
            .collect()
    }

    async fn hourly(
        &self,
        location: &Location,
        hours: Option<usize>,
    ) -> Result<Vec<HourlyForecast>, HttpError> {
        let hours = hours.unwrap_or(DEFAULT_HOURLY_HOURS);
        let forecast = self
            .request(
                location,
                "hourly",
                OBSERVATION_VARS,
                Some(hours.div_ceil(24).max(1)),
            )
            .await?;
        let Some(hourly) = forecast.hourly else {
            return Ok(Vec::new());
        };
        (0..hours.min(hourly.time.len()))
            .map(|i| hourly.point(i, forecast.utc_offset_seconds))
            .collect()
    }
}

#[derive(Deserialize)]
struct Forecast {
    #[serde(default)]
    utc_offset_seconds: i32,
    current: Option<Current>,
    hourly: Option<Hourly>,
    daily: Option<Daily>,
}

#[derive(Deserialize)]
struct Current {
    time: String,
    temperature_2m: f64,
    apparent_temperature: f64,
    relative_humidity_2m: f64,
    precipitation: f64,
    wind_speed_10m: f64,
    wind_direction_10m: Option<f64>,
    wind_gusts_10m: Option<f64>,
    weather_code: u16,
}

impl Current {
    fn normalize(self, offset: i32) -> Result<CurrentWeather, HttpError> {
        Ok(CurrentWeather {
            time: timestamp(&self.time, offset)?,
            temperature_c: self.temperature_2m,
            feels_like_c: self.apparent_temperature,
            humidity: self.relative_humidity_2m,
            precipitation_mm: self.precipitation,
            wind: WindReading {
                speed_kmh: self.wind_speed_10m,
                direction_deg: self.wind_direction_10m,
                gust_kmh: self.wind_gusts_10m,
            },
            code: self.weather_code,
            summary: summarize_wmo(self.weather_code).to_owned(),
        })
    }
}

#[derive(Deserialize)]
struct Hourly {
    time: Vec<String>,
    temperature_2m: Vec<f64>,
    apparent_temperature: Vec<f64>,
    relative_humidity_2m: Vec<f64>,
    precipitation: Vec<f64>,
    wind_speed_10m: Vec<f64>,
    #[serde(default)]
    wind_direction_10m: Vec<Option<f64>>,
    #[serde(default)]
    wind_gusts_10m: Vec<Option<f64>>,
    weather_code: Vec<u16>,
}

impl Hourly {
    fn point(&self, index: usize, offset: i32) -> Result<HourlyForecast, HttpError> {
        let code = at(&self.weather_code, index)?;
        Ok(HourlyForecast {
            time: timestamp(
                self.time.get(index).ok_or(HttpError::InvalidResponse)?,
                offset,
            )?,
            temperature_c: at(&self.temperature_2m, index)?,
            feels_like_c: at(&self.apparent_temperature, index)?,
            humidity: at(&self.relative_humidity_2m, index)?,
            precipitation_mm: at(&self.precipitation, index)?,
            wind: WindReading {
                speed_kmh: at(&self.wind_speed_10m, index)?,
                direction_deg: self.wind_direction_10m.get(index).copied().flatten(),
                gust_kmh: self.wind_gusts_10m.get(index).copied().flatten(),
            },
            code,
            summary: summarize_wmo(code).to_owned(),
        })
    }
}

#[derive(Deserialize)]
struct Daily {
    time: Vec<String>,
    temperature_2m_min: Vec<f64>,
    temperature_2m_max: Vec<f64>,
    apparent_temperature_min: Vec<f64>,
    apparent_temperature_max: Vec<f64>,
    relative_humidity_2m_mean: Vec<f64>,
    precipitation_sum: Vec<f64>,
    wind_speed_10m_max: Vec<f64>,
    #[serde(default)]
    wind_direction_10m_dominant: Vec<Option<f64>>,
    #[serde(default)]
    wind_gusts_10m_max: Vec<Option<f64>>,
    weather_code: Vec<u16>,
}

impl Daily {
    fn point(&self, index: usize, offset: i32) -> Result<DailyForecast, HttpError> {
        let code = at(&self.weather_code, index)?;
        Ok(DailyForecast {
            date: timestamp(
                self.time.get(index).ok_or(HttpError::InvalidResponse)?,
                offset,
            )?,
            temperature_min_c: at(&self.temperature_2m_min, index)?,
            temperature_max_c: at(&self.temperature_2m_max, index)?,
            feels_like_min_c: at(&self.apparent_temperature_min, index)?,
            feels_like_max_c: at(&self.apparent_temperature_max, index)?,
            humidity: at(&self.relative_humidity_2m_mean, index)?,
            precipitation_mm: at(&self.precipitation_sum, index)?,
            wind: WindReading {
                speed_kmh: at(&self.wind_speed_10m_max, index)?,
                direction_deg: self
                    .wind_direction_10m_dominant
                    .get(index)
                    .copied()
                    .flatten(),
                gust_kmh: self.wind_gusts_10m_max.get(index).copied().flatten(),
            },
            code,
            summary: summarize_wmo(code).to_owned(),
        })
    }
}

fn at<T: Copy>(values: &[T], index: usize) -> Result<T, HttpError> {
    values.get(index).copied().ok_or(HttpError::InvalidResponse)
}

fn timestamp(value: &str, offset: i32) -> Result<DateTime<Utc>, HttpError> {
    if let Ok(value) = DateTime::parse_from_rfc3339(value) {
        return Ok(value.to_utc());
    }
    let local = NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M")
        .or_else(|_| NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S"))
        .ok()
        .or_else(|| {
            NaiveDate::parse_from_str(value, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)
        })
        .ok_or(HttpError::InvalidResponse)?;
    FixedOffset::east_opt(offset)
        .and_then(|offset| offset.from_local_datetime(&local).single())
        .map(|value| value.to_utc())
        .ok_or(HttpError::InvalidResponse)
}
