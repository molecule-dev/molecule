//! Polygon market data, reference information, and aggregated bars.

use std::{collections::BTreeSet, time::Duration};

use async_trait::async_trait;
use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::equity_prices::{
    EquityError, EquityPricesProvider, EquityQuote, Fundamentals, HistoricalBar, HistoricalRange,
    SymbolMatch,
};
use molecule_api::http::HttpError;
use serde_json::Value;

use crate::{EquityClient, nonempty};

pub struct PolygonConfig {
    pub base_url: String,
    pub timeout: Duration,
}

impl Default for PolygonConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.polygon.io".to_owned(),
            timeout: Duration::from_secs(10),
        }
    }
}

pub struct Polygon(EquityClient);

impl Polygon {
    pub fn new(key: Option<&str>, config: PolygonConfig) -> Result<Self, HttpError> {
        Ok(Self(EquityClient::new(
            &config.base_url,
            config.timeout,
            key,
            "apiKey",
        )?))
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = std::env::var("POLYGON_API_KEY").ok();
        let mut config = PolygonConfig::default();
        if let Ok(url) = std::env::var("POLYGON_BASE_URL") {
            config.base_url = url;
        }
        Self::new(key.as_deref(), config)
    }

    async fn request(
        &self,
        segments: &[&str],
        query: &[(&str, &str)],
    ) -> Result<Value, EquityError> {
        let reply = self.0.get(segments, query).await?;
        if reply["status"]
            .as_str()
            .is_some_and(|status| !matches!(status, "OK" | "DELAYED"))
        {
            return Err(EquityError::Upstream);
        }
        Ok(reply)
    }
}

#[async_trait]
impl EquityPricesProvider for Polygon {
    async fn quote(&self, symbol: &str) -> Result<EquityQuote, EquityError> {
        let reply = self.request(&["v2", "last", "trade", symbol], &[]).await?;
        let result = &reply["results"];
        let ts = result["t"]
            .as_i64()
            .map(|time| {
                DateTime::from_timestamp_millis(time.div_euclid(1_000_000))
                    .ok_or(EquityError::Upstream)
            })
            .transpose()?
            .unwrap_or_else(Utc::now);
        Ok(EquityQuote {
            symbol: nonempty(&reply["ticker"]).unwrap_or(symbol).to_owned(),
            price: result["p"].as_f64().ok_or(EquityError::Upstream)?,
            currency: "USD".to_owned(),
            ts,
            exchange: None,
        })
    }

    async fn historical(
        &self,
        symbol: &str,
        range: HistoricalRange,
    ) -> Result<Vec<HistoricalBar>, EquityError> {
        let (multiplier, period, days, max) = match range {
            HistoricalRange::OneDay => ("5", "minute", 1, 80),
            HistoricalRange::FiveDays => ("30", "minute", 5, 80),
            HistoricalRange::OneMonth => ("1", "day", 31, 22),
            HistoricalRange::ThreeMonths => ("1", "day", 92, 66),
            HistoricalRange::SixMonths => ("1", "day", 183, 132),
            HistoricalRange::OneYear => ("1", "day", 366, 264),
            HistoricalRange::FiveYears => ("1", "week", 1825, 264),
            HistoricalRange::Max => ("1", "month", 18250, usize::MAX),
        };
        let to = Utc::now().date_naive();
        let from = to - TimeDelta::days(days);
        let from = from.to_string();
        let to = to.to_string();
        let route = [
            "v2",
            "aggs",
            "ticker",
            symbol,
            "range",
            multiplier,
            period,
            from.as_str(),
            to.as_str(),
        ];
        let response = self
            .request(
                &route,
                &[("adjusted", "true"), ("sort", "asc"), ("limit", "5000")],
            )
            .await?;
        let Some(items) = response["results"].as_array() else {
            return Ok(Vec::new());
        };
        Ok(items[items.len().saturating_sub(max)..]
            .iter()
            .filter_map(|bar| {
                Some(HistoricalBar {
                    ts: DateTime::from_timestamp_millis(bar["t"].as_i64()?)?,
                    close: bar["c"].as_f64()?,
                })
            })
            .collect())
    }

    async fn fundamentals(&self, symbol: &str) -> Result<Fundamentals, EquityError> {
        let details_path = ["v3", "reference", "tickers", symbol];
        let financial_params = [("ticker", symbol), ("limit", "1")];
        let (details, financials, quote) = tokio::join!(
            self.request(&details_path, &[]),
            self.request(&["vX", "reference", "financials"], &financial_params),
            self.quote(symbol),
        );
        let details = details?;
        let financials = financials?;
        let details = &details["results"];
        let income = &financials["results"][0]["financials"]["income_statement"];
        let eps = income["diluted_earnings_per_share"]["value"]
            .as_f64()
            .or_else(|| income["basic_earnings_per_share"]["value"].as_f64());
        // A plan may expose financials and ticker details while withholding the last trade.
        let pe_ratio = quote
            .ok()
            .and_then(|quote| eps.filter(|eps| *eps != 0.0).map(|eps| quote.price / eps))
            .filter(|value| value.is_finite());
        Ok(Fundamentals {
            symbol: nonempty(&details["ticker"]).unwrap_or(symbol).to_owned(),
            market_cap: details["market_cap"].as_f64(),
            pe_ratio,
            eps,
            dividend_yield: None,
            currency: nonempty(&details["currency_name"]).map(str::to_ascii_uppercase),
        })
    }

    async fn search_symbol(&self, query: &str) -> Result<Vec<SymbolMatch>, EquityError> {
        let response = self
            .request(
                &["v3", "reference", "tickers"],
                &[
                    ("search", query),
                    ("active", "true"),
                    ("market", "stocks"),
                    ("limit", "10"),
                ],
            )
            .await?;
        Ok(response["results"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| {
                Some(SymbolMatch {
                    symbol: nonempty(&row["ticker"])?.to_owned(),
                    name: nonempty(&row["name"])?.to_owned(),
                    exchange: nonempty(&row["primary_exchange"]).map(str::to_owned),
                    currency: nonempty(&row["currency_name"]).map(str::to_ascii_uppercase),
                })
            })
            .collect())
    }

    async fn supported_exchanges(&self) -> Result<Vec<String>, EquityError> {
        let response = self
            .request(
                &["v3", "reference", "exchanges"],
                &[("asset_class", "stocks")],
            )
            .await?;
        let unique: BTreeSet<_> = response["results"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|row| row["type"].as_str().is_none_or(|kind| kind == "exchange"))
            .filter_map(|row| {
                ["acronym", "mic", "operating_mic"]
                    .into_iter()
                    .find_map(|field| nonempty(&row[field]))
            })
            .map(str::to_owned)
            .collect();
        Ok(unique.into_iter().collect())
    }
}
