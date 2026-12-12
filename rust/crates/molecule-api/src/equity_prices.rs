//! Equity quotes, history, fundamentals, and symbol discovery contracts.

use std::fmt;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::bond::Category;
use crate::http::HttpError;
use crate::timestamp::serialize_iso_millis;

pub const EQUITY_PRICES: Category<dyn EquityPricesProvider> = Category::new("equity-prices");

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum HistoricalRange {
    #[serde(rename = "1d")]
    OneDay,
    #[serde(rename = "5d")]
    FiveDays,
    #[serde(rename = "1m")]
    OneMonth,
    #[serde(rename = "3m")]
    ThreeMonths,
    #[serde(rename = "6m")]
    SixMonths,
    #[serde(rename = "1y")]
    OneYear,
    #[serde(rename = "5y")]
    FiveYears,
    #[serde(rename = "max")]
    Max,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct EquityQuote {
    pub symbol: String,
    pub price: f64,
    pub currency: String,
    #[serde(serialize_with = "serialize_iso_millis")]
    pub ts: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exchange: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct HistoricalBar {
    #[serde(serialize_with = "serialize_iso_millis")]
    pub ts: DateTime<Utc>,
    pub close: f64,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fundamentals {
    pub symbol: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub market_cap: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pe_ratio: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dividend_yield: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct SymbolMatch {
    pub symbol: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exchange: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EquityError {
    Http(HttpError),
    MissingApiKey,
    RateLimited { retry_after_seconds: Option<u64> },
    Upstream,
}

impl EquityError {
    pub const fn code(self) -> Option<&'static str> {
        match self {
            Self::MissingApiKey => Some("MISSING_API_KEY"),
            Self::RateLimited { .. } => Some("RATE_LIMITED"),
            Self::Upstream | Self::Http(HttpError::Rejected(_) | HttpError::InvalidResponse) => {
                Some("UPSTREAM_ERROR")
            }
            Self::Http(_) => None,
        }
    }
}

impl From<HttpError> for EquityError {
    fn from(error: HttpError) -> Self {
        Self::Http(error)
    }
}

impl fmt::Display for EquityError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Http(error) => error.fmt(out),
            Self::MissingApiKey => out.write_str("equity API key is missing"),
            Self::RateLimited { .. } => out.write_str("equity API rate limit exceeded"),
            Self::Upstream => {
                out.write_str("equity provider rejected the request or returned invalid data")
            }
        }
    }
}

impl std::error::Error for EquityError {}

#[async_trait]
pub trait EquityPricesProvider: Send + Sync {
    async fn quote(&self, symbol: &str) -> Result<EquityQuote, EquityError>;
    async fn historical(
        &self,
        symbol: &str,
        range: HistoricalRange,
    ) -> Result<Vec<HistoricalBar>, EquityError>;
    async fn fundamentals(&self, symbol: &str) -> Result<Fundamentals, EquityError>;
    async fn search_symbol(&self, query: &str) -> Result<Vec<SymbolMatch>, EquityError>;
    async fn supported_exchanges(&self) -> Result<Vec<String>, EquityError>;
}
