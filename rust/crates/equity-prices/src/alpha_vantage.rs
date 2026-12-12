//! Alpha Vantage quotes, historical data, company overviews, and search.

use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use molecule_api::equity_prices::{
    EquityError, EquityPricesProvider, EquityQuote, Fundamentals, HistoricalBar, HistoricalRange,
    SymbolMatch,
};
use molecule_api::http::HttpError;
use serde_json::Value;

use crate::{EquityClient, nonempty, utc_date};

const EXCHANGES: &[&str] = &[
    "NYSE",
    "NASDAQ",
    "AMEX",
    "BATS",
    "NYSE ARCA",
    "NYSE MKT",
    "OTC",
];

pub struct AlphaVantageConfig {
    pub base_url: String,
    pub timeout: Duration,
}

impl Default for AlphaVantageConfig {
    fn default() -> Self {
        Self {
            base_url: "https://www.alphavantage.co".to_owned(),
            timeout: Duration::from_secs(10),
        }
    }
}

pub struct AlphaVantage(EquityClient);

impl AlphaVantage {
    pub fn new(key: Option<&str>, config: AlphaVantageConfig) -> Result<Self, HttpError> {
        Ok(Self(EquityClient::new(
            &config.base_url,
            config.timeout,
            key,
            "apikey",
        )?))
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = std::env::var("ALPHA_VANTAGE_API_KEY").ok();
        let mut config = AlphaVantageConfig::default();
        if let Ok(url) = std::env::var("ALPHA_VANTAGE_BASE_URL") {
            config.base_url = url;
        }
        Self::new(key.as_deref(), config)
    }

    async fn request(&self, function: &str, extras: &[(&str, &str)]) -> Result<Value, EquityError> {
        let mut query = vec![("function", function)];
        query.extend_from_slice(extras);
        let reply = self.0.get(&["query"], &query).await?;
        let rate_limited = ["Note", "Information"]
            .iter()
            .filter_map(|field| reply[*field].as_str())
            .any(|message| {
                message
                    .to_ascii_lowercase()
                    .contains("thank you for using alpha vantage")
            });
        if rate_limited {
            return Err(EquityError::RateLimited {
                retry_after_seconds: None,
            });
        }
        if nonempty(&reply["Error Message"]).is_some() {
            return Err(EquityError::Upstream);
        }
        Ok(reply)
    }
}

#[async_trait]
impl EquityPricesProvider for AlphaVantage {
    async fn quote(&self, symbol: &str) -> Result<EquityQuote, EquityError> {
        let reply = self.request("GLOBAL_QUOTE", &[("symbol", symbol)]).await?;
        let quote = &reply["Global Quote"];
        Ok(EquityQuote {
            symbol: nonempty(&quote["01. symbol"]).unwrap_or(symbol).to_owned(),
            price: number(&quote["05. price"]).ok_or(EquityError::Upstream)?,
            currency: "USD".to_owned(),
            ts: nonempty(&quote["07. latest trading day"])
                .map(|value| utc_date(value).ok_or(EquityError::Upstream))
                .transpose()?
                .unwrap_or_else(Utc::now),
            exchange: None,
        })
    }

    async fn historical(
        &self,
        symbol: &str,
        range: HistoricalRange,
    ) -> Result<Vec<HistoricalBar>, EquityError> {
        let (bars, intraday, full) = match range {
            HistoricalRange::OneDay => (8, true, false),
            HistoricalRange::FiveDays => (40, true, false),
            HistoricalRange::OneMonth => (22, false, false),
            HistoricalRange::ThreeMonths => (66, false, false),
            HistoricalRange::SixMonths => (132, false, false),
            HistoricalRange::OneYear => (264, false, true),
            HistoricalRange::FiveYears => (1320, false, true),
            HistoricalRange::Max => (usize::MAX, false, true),
        };
        let mut query = vec![
            ("symbol", symbol),
            ("outputsize", if full { "full" } else { "compact" }),
        ];
        let (function, series) = if intraday {
            query.push(("interval", "60min"));
            ("TIME_SERIES_INTRADAY", "Time Series (60min)")
        } else {
            ("TIME_SERIES_DAILY", "Time Series (Daily)")
        };
        let reply = self.request(function, &query).await?;
        let Some(series) = reply[series].as_object() else {
            return Ok(Vec::new());
        };
        // ISO period keys sort chronologically for both daily and intraday payloads.
        let mut ordered: Vec<_> = series.iter().collect();
        ordered.sort_unstable_by_key(|(time, _)| time.as_str());
        let start = ordered.len().saturating_sub(bars);
        Ok(ordered[start..]
            .iter()
            .filter_map(|(time, quote)| {
                Some(HistoricalBar {
                    ts: utc_date(time)?,
                    close: number(&quote["4. close"])?,
                })
            })
            .collect())
    }

    async fn fundamentals(&self, symbol: &str) -> Result<Fundamentals, EquityError> {
        let data = self.request("OVERVIEW", &[("symbol", symbol)]).await?;
        Ok(Fundamentals {
            symbol: nonempty(&data["Symbol"]).unwrap_or(symbol).to_owned(),
            market_cap: number(&data["MarketCapitalization"]),
            pe_ratio: number(&data["PERatio"]),
            eps: number(&data["EPS"]),
            dividend_yield: number(&data["DividendYield"]),
            currency: nonempty(&data["Currency"])
                .filter(|currency| *currency != "None")
                .map(str::to_owned),
        })
    }

    async fn search_symbol(&self, query: &str) -> Result<Vec<SymbolMatch>, EquityError> {
        let response = self
            .request("SYMBOL_SEARCH", &[("keywords", query)])
            .await?;
        Ok(response["bestMatches"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| {
                Some(SymbolMatch {
                    symbol: nonempty(&row["1. symbol"])?.to_owned(),
                    name: nonempty(&row["2. name"])?.to_owned(),
                    exchange: nonempty(&row["4. region"]).map(str::to_owned),
                    currency: nonempty(&row["8. currency"]).map(str::to_owned),
                })
            })
            .collect())
    }

    async fn supported_exchanges(&self) -> Result<Vec<String>, EquityError> {
        Ok(EXCHANGES
            .iter()
            .map(|exchange| (*exchange).to_owned())
            .collect())
    }
}

fn number(value: &Value) -> Option<f64> {
    nonempty(value)?
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|number| number.is_finite())
}
