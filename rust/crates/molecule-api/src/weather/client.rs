use std::{fmt, sync::Arc};

use super::{CurrentWeather, DailyForecast, HourlyForecast, Location, WEATHER, WeatherProvider};
use crate::{
    bond::{AlreadyBonded, MissingBond, Registry},
    http::HttpError,
    i18n::{TranslateOptions, translate},
};

/// Current conditions and forecasts through one application's weather provider.
pub struct WeatherClient<'a>(&'a Registry);

impl<'a> WeatherClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(WEATHER);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn WeatherProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(WEATHER, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(WEATHER)
    }

    pub fn provider(&self) -> Result<Arc<dyn WeatherProvider>, WeatherClientError> {
        self.0
            .require(WEATHER)
            .map_err(|source| WeatherClientError::NotConfigured {
                source,
                message: translate(
                    self.0,
                    "weather.error.noProvider",
                    None,
                    TranslateOptions {
                        default_value: Some(
                            "Weather provider not configured. Bond one first using bond('weather', provider).",
                        ),
                        ..TranslateOptions::default()
                    },
                ),
            })
    }

    pub async fn current(&self, location: &Location) -> Result<CurrentWeather, WeatherClientError> {
        Ok(self.provider()?.current(location).await?)
    }

    pub async fn forecast(
        &self,
        location: &Location,
        days: Option<usize>,
    ) -> Result<Vec<DailyForecast>, WeatherClientError> {
        Ok(self.provider()?.forecast(location, days).await?)
    }

    pub async fn hourly(
        &self,
        location: &Location,
        hours: Option<usize>,
    ) -> Result<Vec<HourlyForecast>, WeatherClientError> {
        Ok(self.provider()?.hourly(location, hours).await?)
    }
}

#[derive(Debug)]
pub enum WeatherClientError {
    NotConfigured {
        source: MissingBond,
        message: String,
    },
    Provider(HttpError),
}

impl From<HttpError> for WeatherClientError {
    fn from(error: HttpError) -> Self {
        Self::Provider(error)
    }
}

impl fmt::Display for WeatherClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured { message, .. } => formatter.write_str(message),
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for WeatherClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NotConfigured { source, .. } => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}
