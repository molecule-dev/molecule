//! The retired IEX Cloud wire contract for compatible endpoints and fixtures.

use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use molecule_api::equity_prices::{
    EquityError, EquityPricesProvider, EquityQuote, Fundamentals, HistoricalBar, HistoricalRange,
    SymbolMatch,
};
use molecule_api::http::HttpError;
use serde_json::Value;

use crate::{EquityClient, nonempty, utc_date};

const EXCHANGES: &[&str] = &["NYSE", "NASDAQ", "AMEX", "BATS", "NYSE ARCA", "IEX", "OTC"];

pub struct IexConfig {
    pub base_url: String,
    pub timeout: Duration,
}

impl Default for IexConfig {
    fn default() -> Self {
        Self {
            base_url: "https://cloud.iexapis.com/stable".to_owned(),
            timeout: Duration::from_secs(10),
        }
    }
}

pub struct Iex(EquityClient);

impl Iex {
    pub fn new(key: Option<&str>, config: IexConfig) -> Result<Self, HttpError> {
        Ok(Self(EquityClient::new(
            &config.base_url,
            config.timeout,
            key,
            "token",
        )?))
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = std::env::var("IEX_API_KEY").ok();
        let mut config = IexConfig::default();
        if let Ok(url) = std::env::var("IEX_BASE_URL") {
            config.base_url = url;
        }
        Self::new(key.as_deref(), config)
    }

    async fn request(&self, segments: &[&str]) -> Result<Value, EquityError> {
        match self.0.get(segments, &[]).await {
            Err(EquityError::Http(HttpError::Rejected(402))) => Err(EquityError::RateLimited {
                retry_after_seconds: None,
            }),
            operation => operation,
        }
    }
}

#[async_trait]
impl EquityPricesProvider for Iex {
    async fn quote(&self, symbol: &str) -> Result<EquityQuote, EquityError> {
        let reply = self.request(&["stock", symbol, "quote"]).await?;
        let price = reply["latestPrice"]
            .as_f64()
            .or_else(|| reply["close"].as_f64())
            .ok_or(EquityError::Upstream)?;
        let ts = reply["latestUpdate"]
            .as_i64()
            .map(|value| DateTime::from_timestamp_millis(value).ok_or(EquityError::Upstream))
            .transpose()?
            .unwrap_or_else(Utc::now);
        Ok(EquityQuote {
            symbol: reply["symbol"].as_str().unwrap_or(symbol).to_owned(),
            price,
            ts,
            currency: reply["currency"].as_str().unwrap_or("USD").to_owned(),
            exchange: nonempty(&reply["primaryExchange"]).map(str::to_owned),
        })
    }

    async fn historical(
        &self,
        symbol: &str,
        range: HistoricalRange,
    ) -> Result<Vec<HistoricalBar>, EquityError> {
        let range = match range {
            HistoricalRange::OneDay => "1d",
            HistoricalRange::FiveDays => "5d",
            HistoricalRange::OneMonth => "1m",
            HistoricalRange::ThreeMonths => "3m",
            HistoricalRange::SixMonths => "6m",
            HistoricalRange::OneYear => "1y",
            HistoricalRange::FiveYears => "5y",
            HistoricalRange::Max => "max",
        };
        let response = self.request(&["stock", symbol, "chart", range]).await?;
        Ok(response
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| {
                let date = nonempty(&row["date"])?;
                let ts = if let Some(minute) = nonempty(&row["minute"]) {
                    utc_date(&format!("{date} {minute}:00"))?
                } else {
                    utc_date(date)?
                };
                Some(HistoricalBar {
                    ts,
                    close: row["close"].as_f64()?,
                })
            })
            .collect())
    }

    async fn fundamentals(&self, symbol: &str) -> Result<Fundamentals, EquityError> {
        let company_path = ["stock", symbol, "company"];
        let stats_path = ["stock", symbol, "stats"];
        let (company, stats) =
            tokio::try_join!(self.request(&company_path), self.request(&stats_path))?;
        Ok(Fundamentals {
            symbol: company["symbol"].as_str().unwrap_or(symbol).to_owned(),
            market_cap: stats["marketcap"].as_f64(),
            pe_ratio: stats["peRatio"].as_f64(),
            eps: stats["ttmEPS"].as_f64(),
            dividend_yield: stats["dividendYield"].as_f64().map(|value| value / 100.0),
            currency: None,
        })
    }

    async fn search_symbol(&self, query: &str) -> Result<Vec<SymbolMatch>, EquityError> {
        let response = self.request(&["search", query]).await?;
        Ok(response
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| {
                Some(SymbolMatch {
                    symbol: nonempty(&row["symbol"])?.to_owned(),
                    name: nonempty(&row["securityName"])?.to_owned(),
                    exchange: nonempty(&row["exchange"]).map(str::to_owned),
                    currency: nonempty(&row["currency"]).map(str::to_owned),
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
