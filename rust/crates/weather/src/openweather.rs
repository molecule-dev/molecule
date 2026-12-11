//! OpenWeather One Call API v3.

use std::time::Duration;

use async_trait::async_trait;
use chrono::DateTime;
use http::{Method, header::ACCEPT};
use molecule_api::config::ConfigProvider;
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api::weather::{
    CurrentWeather, DailyForecast, HourlyForecast, Location, WeatherProvider, WindReading,
};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::Deserialize;
use url::Url;

use crate::{DEFAULT_FORECAST_DAYS, DEFAULT_HOURLY_HOURS, summarize_wmo};

const API_KEY: &str = "OPENWEATHER_API_KEY";
const BASE_URL: &str = "OPENWEATHER_BASE_URL";

/// Default OpenWeather One Call API 3.0 base URL.
pub const DEFAULT_BASE_URL: &str = "https://api.openweathermap.org/data/3.0";

/// Default OpenWeather request timeout in milliseconds.
pub const DEFAULT_TIMEOUT_MS: u64 = 10_000;

#[derive(Clone, Debug)]
pub struct OpenWeatherConfig {
    pub base_url: String,
    pub timeout: Duration,
}

impl Default for OpenWeatherConfig {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_BASE_URL.to_owned(),
            timeout: Duration::from_millis(DEFAULT_TIMEOUT_MS),
        }
    }
}

/// Alias matching the TypeScript `createProvider` factory convention.
pub fn create_openweather_provider(
    key: Option<&str>,
    config: OpenWeatherConfig,
) -> Result<OpenWeather, HttpError> {
    OpenWeather::new(key, config)
}

pub struct OpenWeather {
    client: ServiceClient,
    key: Option<SecretValue>,
}

impl OpenWeather {
    pub fn new(key: Option<&str>, config: OpenWeatherConfig) -> Result<Self, HttpError> {
        Self::build(key.map(SecretValue::new), config)
    }

    fn build(key: Option<SecretValue>, config: OpenWeatherConfig) -> Result<Self, HttpError> {
        let endpoint = Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        let client = ServiceClient::new(endpoint.as_str(), None, config.timeout)?;
        Ok(Self {
            client,
            key: key.filter(|value| !value.expose().is_empty()),
        })
    }

    pub fn from_config(settings: &dyn ConfigProvider) -> Result<Self, HttpError> {
        let mut config = OpenWeatherConfig::default();
        if let Some(url) = settings
            .get(BASE_URL)
            .filter(|value| !value.expose().is_empty())
        {
            config.base_url = url.expose().to_owned();
        }
        Self::build(settings.get(API_KEY), config)
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = std::env::var(API_KEY).ok().map(SecretValue::new);
        let mut config = OpenWeatherConfig::default();
        if let Some(url) = std::env::var(BASE_URL).ok().filter(|url| !url.is_empty()) {
            config.base_url = url;
        }
        Self::build(key, config)
    }

    pub fn secret_definitions() -> Vec<Definition> {
        let mut definition = Definition::required(
            API_KEY,
            "OpenWeather API key — Sign up at OpenWeatherMap (free tier available) and copy your API key.",
        );
        definition.help_url = Some("https://home.openweathermap.org/api_keys".to_owned());
        vec![definition]
    }

    pub fn register_secrets(definitions: &Definitions) {
        for definition in Self::secret_definitions() {
            definitions.register(definition);
        }
    }

    async fn one_call(&self, location: &Location, exclude: &str) -> Result<Forecast, HttpError> {
        let key = self.key.as_ref().ok_or(HttpError::InvalidConfiguration)?;
        if !location.is_valid() {
            return Err(HttpError::InvalidRequest);
        }
        let mut number = ryu_js::Buffer::new();
        let params = [
            ("lat", number.format_finite(location.lat).to_owned()),
            ("lon", number.format_finite(location.lon).to_owned()),
            ("appid", key.expose().to_owned()),
            ("units", "metric".to_owned()),
            ("exclude", exclude.to_owned()),
        ];
        let request = self
            .client
            .request(Method::GET, &["onecall"])?
            .header(ACCEPT, "application/json")
            .query(&params);
        json(accepted(send(request).await?)?).await
    }
}

#[async_trait]
impl WeatherProvider for OpenWeather {
    async fn current(&self, location: &Location) -> Result<CurrentWeather, HttpError> {
        let response = self.one_call(location, "minutely,hourly,daily").await?;
        response
            .current
            .or_else(|| response.hourly?.into_iter().next().flatten())
            .ok_or(HttpError::InvalidResponse)?
            .try_into()
    }

    async fn forecast(
        &self,
        location: &Location,
        days: Option<usize>,
    ) -> Result<Vec<DailyForecast>, HttpError> {
        let response = self.one_call(location, "current,minutely,hourly").await?;
        response
            .daily
            .unwrap_or_default()
            .into_iter()
            .take(days.unwrap_or(DEFAULT_FORECAST_DAYS))
            .flatten()
            .map(TryInto::try_into)
            .collect()
    }

    async fn hourly(
        &self,
        location: &Location,
        hours: Option<usize>,
    ) -> Result<Vec<HourlyForecast>, HttpError> {
        let response = self.one_call(location, "current,minutely,daily").await?;
        response
            .hourly
            .unwrap_or_default()
            .into_iter()
            .take(hours.unwrap_or(DEFAULT_HOURLY_HOURS))
            .flatten()
            .map(TryInto::try_into)
            .collect()
    }
}

#[derive(Deserialize)]
struct Forecast {
    current: Option<Reading>,
    hourly: Option<Vec<Option<Reading>>>,
    daily: Option<Vec<Option<Daily>>>,
}

#[derive(Deserialize)]
struct Wind {
    wind_speed: f64,
    wind_deg: Option<f64>,
    wind_gust: Option<f64>,
}

impl From<Wind> for WindReading {
    fn from(wind: Wind) -> Self {
        const KMH: f64 = 3.6;
        Self {
            speed_kmh: wind.wind_speed * KMH,
            direction_deg: wind.wind_deg,
            gust_kmh: wind.wind_gust.map(|gust| gust * KMH),
        }
    }
}

#[derive(Deserialize)]
struct Condition {
    id: Option<u16>,
}

fn code(conditions: &[Option<Condition>]) -> (u16, String) {
    let id = conditions
        .first()
        .and_then(Option::as_ref)
        .and_then(|condition| condition.id)
        .unwrap_or(800);
    let code = openweather_code_to_wmo(id);
    (code, summarize_wmo(code).to_owned())
}

#[derive(Deserialize)]
struct HourlyPrecipitation {
    #[serde(rename = "1h")]
    amount: Option<f64>,
}

#[derive(Deserialize)]
struct Reading {
    dt: i64,
    temp: f64,
    feels_like: f64,
    humidity: f64,
    #[serde(flatten)]
    wind: Wind,
    #[serde(default)]
    weather: Vec<Option<Condition>>,
    rain: Option<HourlyPrecipitation>,
    snow: Option<HourlyPrecipitation>,
}

impl TryFrom<Reading> for CurrentWeather {
    type Error = HttpError;
    fn try_from(reading: Reading) -> Result<Self, Self::Error> {
        let (code, summary) = code(&reading.weather);
        Ok(Self {
            time: DateTime::from_timestamp(reading.dt, 0).ok_or(HttpError::InvalidResponse)?,
            temperature_c: reading.temp,
            feels_like_c: reading.feels_like,
            humidity: reading.humidity,
            precipitation_mm: reading
                .rain
                .and_then(|data| data.amount)
                .unwrap_or_default()
                + reading
                    .snow
                    .and_then(|data| data.amount)
                    .unwrap_or_default(),
            wind: reading.wind.into(),
            code,
            summary,
        })
    }
}

#[derive(Deserialize)]
struct Temperature {
    min: f64,
    max: f64,
}

#[derive(Deserialize)]
struct FeelsLike {
    morn: f64,
    day: f64,
    eve: f64,
    night: f64,
}

#[derive(Deserialize)]
struct Daily {
    dt: i64,
    temp: Temperature,
    feels_like: FeelsLike,
    humidity: f64,
    #[serde(flatten)]
    wind: Wind,
    #[serde(default)]
    weather: Vec<Option<Condition>>,
    rain: Option<f64>,
    snow: Option<f64>,
}

impl TryFrom<Daily> for DailyForecast {
    type Error = HttpError;
    fn try_from(daily: Daily) -> Result<Self, Self::Error> {
        let (code, summary) = code(&daily.weather);
        let FeelsLike {
            morn,
            day,
            eve,
            night,
        } = daily.feels_like;
        let feels_like_min_c = morn.min(day).min(eve).min(night);
        let feels_like_max_c = morn.max(day).max(eve).max(night);
        Ok(Self {
            date: DateTime::from_timestamp(daily.dt, 0).ok_or(HttpError::InvalidResponse)?,
            temperature_min_c: daily.temp.min,
            temperature_max_c: daily.temp.max,
            feels_like_min_c,
            feels_like_max_c,
            humidity: daily.humidity,
            precipitation_mm: daily.rain.unwrap_or_default() + daily.snow.unwrap_or_default(),
            wind: daily.wind.into(),
            code,
            summary,
        })
    }
}

/// Translate OpenWeather's vendor condition code onto the documented WMO scale.
pub const fn openweather_code_to_wmo(owm: u16) -> u16 {
    match owm {
        200..=299 => 95,
        300..=399 => match owm {
            300 | 310 | 313 => 51,
            302 | 312 | 314 => 55,
            _ => 53,
        },
        500..=599 => match owm {
            500 => 61,
            502..=504 => 65,
            511 => 66,
            520 => 80,
            521 => 81,
            522 | 531 => 82,
            _ => 63,
        },
        600..=699 => match owm {
            600 => 71,
            602 => 75,
            611..=613 | 615 | 616 => 67,
            620 => 85,
            621 | 622 => 86,
            _ => 73,
        },
        700..=799 => 45,
        801 => 1,
        802 => 2,
        803 | 804 => 3,
        _ => 0,
    }
}
