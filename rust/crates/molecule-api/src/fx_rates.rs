//! FX quote snapshots and conversion through an application-scoped provider.

use std::{collections::BTreeMap, fmt, sync::Arc};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::{
    bond::{AlreadyBonded, Category, MissingBond, Registry},
    http::HttpError,
    i18n::{TranslateOptions, translate},
};

pub const FX_RATES: Category<dyn FxRatesProvider> = Category::new("fx-rates");

pub type CurrencyCode = String;

const MAX_SAFE_INTEGER: i64 = (1_i64 << 53) - 1;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyRates {
    pub pivot: String,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub as_of: DateTime<Utc>,
    pub rates: BTreeMap<String, f64>,
}

impl DailyRates {
    pub fn quote(&self, from: &str, to: &str) -> Result<Quote, FxError> {
        Ok(Quote {
            from: from.to_owned(),
            to: to.to_owned(),
            rate: self.rate(from, to)?,
            as_of: self.as_of,
        })
    }

    pub fn rate(&self, from: &str, to: &str) -> Result<f64, FxError> {
        if from == to {
            return Ok(1.0);
        }
        let from = self.rates.get(from).ok_or(FxError::MissingSourceCurrency)?;
        let to = self.rates.get(to).ok_or(FxError::MissingTargetCurrency)?;
        let rate = to / from;
        if !(rate.is_finite() && rate > 0.0) {
            return Err(FxError::InvalidSnapshot);
        }
        Ok(rate)
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::timestamp::serialize_optional_iso_millis"
    )]
    pub as_of: Option<DateTime<Utc>>,
}

/// A single quote between two currencies observed in the same daily snapshot.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Quote {
    pub from: CurrencyCode,
    pub to: CurrencyCode,
    pub rate: f64,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub as_of: DateTime<Utc>,
}

#[derive(Debug)]
pub enum FxRatesClientError {
    MissingProvider {
        message: String,
        source: MissingBond,
    },
    Provider(FxError),
}

impl fmt::Display for FxRatesClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider { message, .. } => formatter.write_str(message),
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for FxRatesClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MissingProvider { source, .. } => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}

/// FX operations use the active provider in the application's registry.
pub struct FxRatesClient<'a>(&'a Registry);

impl<'a> FxRatesClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(FX_RATES);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn FxRatesProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(FX_RATES, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(FX_RATES)
    }

    pub fn provider(&self) -> Result<Arc<dyn FxRatesProvider>, FxRatesClientError> {
        require(self.0).map_err(|source| FxRatesClientError::MissingProvider {
            message: translate(
                self.0,
                "fxRates.error.noProvider",
                None,
                TranslateOptions {
                    default_value: Some(
                        "FX-rates provider not configured. Call setProvider() first.",
                    ),
                    ..TranslateOptions::default()
                },
            ),
            source,
        })
    }

    pub async fn rate(
        &self,
        from: &str,
        to: &str,
        options: Options,
    ) -> Result<f64, FxRatesClientError> {
        self.provider()?
            .rate(from, to, options)
            .await
            .map_err(FxRatesClientError::Provider)
    }

    pub async fn daily_rates(&self, options: Options) -> Result<DailyRates, FxRatesClientError> {
        self.provider()?
            .daily_rates(options)
            .await
            .map_err(FxRatesClientError::Provider)
    }

    pub async fn convert(
        &self,
        amount_minor: i64,
        from: &str,
        to: &str,
        options: Options,
    ) -> Result<i64, FxRatesClientError> {
        self.provider()?
            .convert(amount_minor, from, to, options)
            .await
            .map_err(FxRatesClientError::Provider)
    }

    pub async fn supported_currencies(&self) -> Result<Vec<CurrencyCode>, FxRatesClientError> {
        self.provider()?
            .supported_currencies()
            .await
            .map_err(FxRatesClientError::Provider)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FxError {
    Configuration,
    MissingApiKey,
    MissingSnapshot,
    InvalidSnapshot,
    MissingSourceCurrency,
    MissingTargetCurrency,
    AmountOutOfRange,
    Http(HttpError),
}

impl fmt::Display for FxError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Configuration => f.write_str("Invalid FX provider configuration"),
            Self::MissingApiKey => f.write_str("FX provider credential is missing"),
            Self::MissingSnapshot => f.write_str("No FX rate snapshot covers that date"),
            Self::InvalidSnapshot => f.write_str("FX provider returned an invalid snapshot"),
            Self::MissingSourceCurrency => {
                f.write_str("FX snapshot is missing the source currency")
            }
            Self::MissingTargetCurrency => {
                f.write_str("FX snapshot is missing the target currency")
            }
            Self::AmountOutOfRange => {
                f.write_str("FX minor-unit amount is outside the safe integer range")
            }
            Self::Http(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for FxError {}

impl From<HttpError> for FxError {
    fn from(error: HttpError) -> Self {
        Self::Http(error)
    }
}

#[async_trait]
pub trait FxRatesProvider: Send + Sync {
    async fn daily_rates(&self, options: Options) -> Result<DailyRates, FxError>;
    async fn supported_currencies(&self) -> Result<Vec<String>, FxError>;

    async fn rate(&self, from: &str, to: &str, options: Options) -> Result<f64, FxError> {
        self.daily_rates(options).await?.rate(from, to)
    }

    /// Convert already scaled minor units. Ties round toward positive infinity like Math.round.
    async fn convert(
        &self,
        amount_minor: i64,
        from: &str,
        to: &str,
        options: Options,
    ) -> Result<i64, FxError> {
        if !(-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&amount_minor) {
            return Err(FxError::AmountOutOfRange);
        }
        let value = amount_minor as f64 * self.rate(from, to, options).await?;
        let floor = value.floor();
        let rounded = floor + f64::from(value - floor >= 0.5);
        if !(-MAX_SAFE_INTEGER as f64..=MAX_SAFE_INTEGER as f64).contains(&rounded) {
            return Err(FxError::AmountOutOfRange);
        }
        Ok(rounded as i64)
    }
}

pub fn require(registry: &Registry) -> Result<Arc<dyn FxRatesProvider>, MissingBond> {
    registry.require(FX_RATES)
}
