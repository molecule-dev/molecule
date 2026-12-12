//! CoinMarketCap Pro v1 market prices and listings.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};
use http::HeaderName;
use molecule_api::crypto_prices::{
    CoinMarketRow, CoinMarketStats, CoinPricePoint, CoinPriceQuote, CryptoPricesProvider,
    DEFAULT_QUOTE_CURRENCY, ListCoins, MarketOrder, PriceError,
};
use molecule_api::http::HttpError;
use molecule_api_http::ServiceClient;
use molecule_api_http::ai_transport::secure_endpoint;
use serde::Deserialize;
use url::Url;

use crate::get;

const MAX_PAGE_SIZE: u32 = 5000;

pub struct CoinMarketCapConfig {
    pub base_url: String,
    pub timeout: Duration,
}

impl Default for CoinMarketCapConfig {
    fn default() -> Self {
        Self {
            base_url: "https://pro-api.coinmarketcap.com/v1".to_owned(),
            timeout: Duration::from_secs(10),
        }
    }
}

pub struct CoinMarketCap(ServiceClient);

impl CoinMarketCap {
    pub fn new(key: Option<&str>, config: CoinMarketCapConfig) -> Result<Self, HttpError> {
        let endpoint = Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        let credential = key.filter(|value| !value.is_empty()).map(|value| {
            (
                HeaderName::from_static("x-cmc_pro_api_key"),
                value.to_owned(),
            )
        });
        Ok(Self(ServiceClient::new(
            endpoint.as_str(),
            credential,
            config.timeout,
        )?))
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = std::env::var("COINMARKETCAP_API_KEY").ok();
        let mut config = CoinMarketCapConfig::default();
        if let Ok(url) = std::env::var("COINMARKETCAP_BASE_URL") {
            config.base_url = url;
        }
        Self::new(key.as_deref(), config)
    }

    async fn quote(&self, id: &str, currency: &str) -> Result<(QuoteRow, Quote), PriceError> {
        if id.trim().is_empty() {
            return Err(HttpError::InvalidRequest.into());
        }
        let query = [
            (key_for(id), id.to_owned()),
            ("convert", currency.to_ascii_uppercase()),
        ];
        let response: Envelope<BTreeMap<String, Entry<QuoteRow>>> =
            get(&self.0, &["cryptocurrency", "quotes", "latest"], &query).await?;
        let row = take(response.data, id).ok_or(PriceError::MissingData)?;
        let quote = currency_quote(&row.quote, currency)
            .cloned()
            .ok_or(PriceError::MissingData)?;
        Ok((row, quote))
    }

    async fn listings(
        &self,
        start: u64,
        limit: u32,
        currency: &str,
        order: MarketOrder,
    ) -> Result<Vec<QuoteRow>, PriceError> {
        let direction = match order {
            MarketOrder::MarketCapAsc => "asc",
            MarketOrder::MarketCapDesc => "desc",
        };
        let query = [
            ("start", start.to_string()),
            ("limit", limit.to_string()),
            ("convert", currency.to_ascii_uppercase()),
            ("sort", "market_cap".to_owned()),
            ("sort_dir", direction.to_owned()),
        ];
        let response: Envelope<Vec<QuoteRow>> =
            get(&self.0, &["cryptocurrency", "listings", "latest"], &query).await?;
        Ok(response.data)
    }
}

#[derive(Deserialize)]
struct Envelope<T> {
    data: T,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Entry<T> {
    One(T),
    Many(Vec<T>),
}

#[derive(Deserialize)]
struct QuoteRow {
    id: u64,
    name: String,
    symbol: String,
    cmc_rank: Option<u32>,
    circulating_supply: Option<f64>,
    total_supply: Option<f64>,
    last_updated: Option<DateTime<Utc>>,
    #[serde(default)]
    quote: BTreeMap<String, Quote>,
}

#[derive(Clone, Deserialize)]
struct Quote {
    price: Option<f64>,
    volume_24h: Option<f64>,
    percent_change_24h: Option<f64>,
    market_cap: Option<f64>,
    last_updated: Option<DateTime<Utc>>,
}

#[derive(Deserialize)]
struct Historical {
    quotes: Vec<HistoricalEntry>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum HistoricalData {
    Single(Historical),
    ByLookup(BTreeMap<String, Entry<Historical>>),
}

#[derive(Deserialize)]
struct HistoricalEntry {
    timestamp: DateTime<Utc>,
    quote: BTreeMap<String, HistoricalPrice>,
}

#[derive(Deserialize)]
struct HistoricalPrice {
    price: Option<f64>,
}

#[async_trait]
impl CryptoPricesProvider for CoinMarketCap {
    async fn list_coins(&self, options: &ListCoins) -> Result<Vec<CoinMarketRow>, PriceError> {
        let currency = options
            .vs_currency
            .as_deref()
            .unwrap_or(DEFAULT_QUOTE_CURRENCY);
        let limit = options.limit.unwrap_or(100).clamp(1, MAX_PAGE_SIZE);
        let page = options.page.unwrap_or(1).max(1);
        let start = u64::from(page - 1) * u64::from(limit) + 1;
        let rows = self.listings(start, limit, currency, options.order).await?;
        Ok(rows
            .into_iter()
            .map(|row| {
                let quote = currency_quote(&row.quote, currency);
                let as_of = quote
                    .and_then(|quote| quote.last_updated)
                    .or(row.last_updated)
                    .unwrap_or_else(Utc::now);
                CoinMarketRow {
                    id: row.id.to_string(),
                    symbol: row.symbol,
                    name: row.name,
                    vs_currency: currency.to_owned(),
                    price: quote.and_then(|quote| quote.price).unwrap_or_default(),
                    rank: row.cmc_rank,
                    change24h: quote.and_then(|quote| quote.percent_change_24h),
                    as_of,
                }
            })
            .collect())
    }

    async fn price(
        &self,
        id: &str,
        vs_currency: Option<&str>,
    ) -> Result<CoinPriceQuote, PriceError> {
        let currency = vs_currency.unwrap_or(DEFAULT_QUOTE_CURRENCY);
        let (row, quote) = self.quote(id, currency).await?;
        Ok(CoinPriceQuote {
            id: id.to_owned(),
            vs_currency: currency.to_owned(),
            price: quote.price.ok_or(PriceError::MissingData)?,
            change24h: quote.percent_change_24h,
            as_of: quote
                .last_updated
                .or(row.last_updated)
                .unwrap_or_else(Utc::now),
        })
    }

    async fn historical(
        &self,
        id: &str,
        days: u32,
        vs_currency: Option<&str>,
    ) -> Result<Vec<CoinPricePoint>, PriceError> {
        if id.trim().is_empty() || days == 0 {
            return Err(HttpError::InvalidRequest.into());
        }
        let currency = vs_currency.unwrap_or(DEFAULT_QUOTE_CURRENCY);
        let now = Utc::now();
        let start = now
            .checked_sub_signed(TimeDelta::days(i64::from(days)))
            .ok_or(HttpError::InvalidRequest)?;
        let query = [
            (key_for(id), id.to_owned()),
            (
                "time_start",
                start.to_rfc3339_opts(SecondsFormat::Millis, true),
            ),
            ("time_end", now.to_rfc3339_opts(SecondsFormat::Millis, true)),
            ("convert", currency.to_ascii_uppercase()),
        ];
        let response: Envelope<HistoricalData> =
            get(&self.0, &["cryptocurrency", "quotes", "historical"], &query).await?;
        let row = match response.data {
            HistoricalData::Single(row) => Some(row),
            HistoricalData::ByLookup(rows) => take(rows, id),
        };
        let Some(row) = row else {
            return Ok(Vec::new());
        };
        let mut points = row
            .quotes
            .into_iter()
            .filter_map(|sample| {
                Some(CoinPricePoint {
                    ts: sample.timestamp,
                    price: currency_quote(&sample.quote, currency)?.price?,
                })
            })
            .collect::<Vec<_>>();
        points.sort_by_key(|point| point.ts);
        Ok(points)
    }

    async fn list_supported_symbols(&self) -> Result<Vec<String>, PriceError> {
        let mut result = Vec::new();
        let mut seen = BTreeSet::new();
        let mut start = 1;
        loop {
            let rows = self
                .listings(
                    start,
                    MAX_PAGE_SIZE,
                    DEFAULT_QUOTE_CURRENCY,
                    MarketOrder::MarketCapDesc,
                )
                .await?;
            let count = rows.len();
            let previous = result.len();
            result.extend(
                rows.into_iter()
                    .filter(|row| seen.insert(row.id))
                    .map(|row| row.id.to_string()),
            );
            if count < (MAX_PAGE_SIZE as usize) {
                return Ok(result);
            }
            if result.len() == previous {
                return Err(HttpError::InvalidResponse.into());
            }
            start += u64::from(MAX_PAGE_SIZE);
        }
    }

    async fn market_stats(
        &self,
        id: &str,
        vs_currency: Option<&str>,
    ) -> Result<CoinMarketStats, PriceError> {
        let currency = vs_currency.unwrap_or(DEFAULT_QUOTE_CURRENCY);
        let (row, quote) = self.quote(id, currency).await?;
        Ok(CoinMarketStats {
            id: id.to_owned(),
            vs_currency: currency.to_owned(),
            price: quote.price.ok_or(PriceError::MissingData)?,
            market_cap: quote.market_cap,
            volume24h: quote.volume_24h,
            circulating_supply: row.circulating_supply,
            total_supply: row.total_supply,
            change24h: quote.percent_change_24h,
            as_of: quote
                .last_updated
                .or(row.last_updated)
                .unwrap_or_else(Utc::now),
        })
    }
}

fn key_for(id: &str) -> &'static str {
    if id.trim().bytes().all(|byte| byte.is_ascii_digit()) {
        "id"
    } else {
        "symbol"
    }
}

fn currency_quote<'a, T>(quote: &'a BTreeMap<String, T>, currency: &str) -> Option<&'a T> {
    quote
        .get(&currency.to_ascii_uppercase())
        .or_else(|| quote.get(currency))
}

fn take<T>(mut data: BTreeMap<String, Entry<T>>, id: &str) -> Option<T> {
    match data
        .remove(id)
        .or_else(|| data.remove(&id.to_ascii_uppercase()))?
    {
        Entry::One(item) => Some(item),
        Entry::Many(items) => items.into_iter().next(),
    }
}
