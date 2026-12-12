//! Market data contracts for swappable cryptocurrency price providers.

use std::fmt;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::bond::Category;
use crate::http::HttpError;
use crate::timestamp::serialize_iso_millis;

pub const CRYPTO_PRICES: Category<dyn CryptoPricesProvider> = Category::new("crypto-prices");
pub const DEFAULT_QUOTE_CURRENCY: &str = "usd";
pub const RATE_LIMITED: &str = "RATE_LIMITED";

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoinMarketRow {
    pub id: String,
    pub symbol: String,
    pub name: String,
    pub vs_currency: String,
    pub price: f64,
    pub rank: Option<u32>,
    pub change24h: Option<f64>,
    #[serde(serialize_with = "serialize_iso_millis")]
    pub as_of: DateTime<Utc>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoinPriceQuote {
    pub id: String,
    pub vs_currency: String,
    pub price: f64,
    pub change24h: Option<f64>,
    #[serde(serialize_with = "serialize_iso_millis")]
    pub as_of: DateTime<Utc>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct CoinPricePoint {
    #[serde(serialize_with = "serialize_iso_millis")]
    pub ts: DateTime<Utc>,
    pub price: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoinMarketStats {
    pub id: String,
    pub vs_currency: String,
    pub price: f64,
    pub market_cap: Option<f64>,
    pub volume24h: Option<f64>,
    pub circulating_supply: Option<f64>,
    pub total_supply: Option<f64>,
    pub change24h: Option<f64>,
    #[serde(serialize_with = "serialize_iso_millis")]
    pub as_of: DateTime<Utc>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum MarketOrder {
    #[default]
    MarketCapDesc,
    MarketCapAsc,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListCoins {
    pub vs_currency: Option<String>,
    pub limit: Option<u32>,
    pub page: Option<u32>,
    #[serde(default)]
    pub order: MarketOrder,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PriceError {
    Http(HttpError),
    RateLimited { retry_after_seconds: Option<u64> },
    MissingData,
}

impl From<HttpError> for PriceError {
    fn from(error: HttpError) -> Self {
        Self::Http(error)
    }
}

impl fmt::Display for PriceError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Http(error) => error.fmt(out),
            Self::RateLimited { .. } => {
                out.write_str("market data API rate limit exceeded (HTTP 429)")
            }
            Self::MissingData => out.write_str(
                "market data response did not contain the requested coin or quote currency",
            ),
        }
    }
}

impl std::error::Error for PriceError {}

#[async_trait]
pub trait CryptoPricesProvider: Send + Sync {
    async fn list_coins(&self, options: &ListCoins) -> Result<Vec<CoinMarketRow>, PriceError>;
    async fn price(
        &self,
        id: &str,
        vs_currency: Option<&str>,
    ) -> Result<CoinPriceQuote, PriceError>;
    async fn historical(
        &self,
        id: &str,
        days: u32,
        vs_currency: Option<&str>,
    ) -> Result<Vec<CoinPricePoint>, PriceError>;
    async fn list_supported_symbols(&self) -> Result<Vec<String>, PriceError>;
    async fn market_stats(
        &self,
        id: &str,
        vs_currency: Option<&str>,
    ) -> Result<CoinMarketStats, PriceError>;
}
