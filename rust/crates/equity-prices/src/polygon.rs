//! Polygon market data, reference information, and aggregated bars.

use std::{collections::BTreeSet, time::Duration};

use async_trait::async_trait;
use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::equity_prices::{
    EquityError, EquityPricesProvider, EquityQuote, Fundamentals, HistoricalBar, HistoricalRange,
    SymbolMatch,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions};
use serde_json::Value;

use crate::{EquityClient, nonempty};

const API_KEY: &str = "POLYGON_API_KEY";
pub const POLYGON_RATE_LIMITED: &str = "RATE_LIMITED";
pub const POLYGON_MISSING_API_KEY: &str = "MISSING_API_KEY";
pub const POLYGON_UPSTREAM_ERROR: &str = "UPSTREAM_ERROR";

/// Redact Polygon query credentials while preserving URL structure.
pub fn sanitize_polygon_url(url: &str) -> String {
    let Some((base, query)) = url.split_once('?') else {
        return url.to_owned();
    };
    let (query, fragment) = query
        .split_once('#')
        .map_or((query, None), |(query, fragment)| (query, Some(fragment)));
    let mut sanitized = String::from(base);
    sanitized.push('?');
    for (index, pair) in query.split('&').enumerate() {
        if index > 0 {
            sanitized.push('&');
        }
        let mut parts = url::form_urlencoded::parse(pair.as_bytes());
        if parts
            .next()
            .is_some_and(|(name, _)| name.eq_ignore_ascii_case("apiKey"))
        {
            sanitized.push_str("apiKey=REDACTED");
        } else {
            sanitized.push_str(pair);
        }
    }
    if let Some(fragment) = fragment {
        sanitized.push('#');
        sanitized.push_str(fragment);
    }
    sanitized
}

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
    /// Register Polygon's configuration metadata for application reports.
    pub fn register_secrets(definitions: &Definitions) {
        let mut credential = Definition::required(
            API_KEY,
            "Polygon.io API key — Copy your API key from the Polygon.io dashboard.",
        );
        credential.help_url = Some("https://polygon.io/dashboard/api-keys".into());
        definitions.register(credential);
    }

    pub fn new(key: Option<&str>, config: PolygonConfig) -> Result<Self, HttpError> {
        Ok(Self(EquityClient::new(
            &config.base_url,
            config.timeout,
            key,
            "apiKey",
        )?))
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = std::env::var(API_KEY).ok();
        let mut config = PolygonConfig::default();
        if let Ok(url) = std::env::var("POLYGON_BASE_URL")
            && !url.trim().is_empty()
        {
            config.base_url = url;
        }
        Self::new(key.as_deref(), config)
    }

    async fn request(
        &self,
        segments: &[&str],
        query: &[(&str, &str)],
    ) -> Result<Value, EquityError> {
        let reply = self
            .0
            .get(segments, query)
            .await
            .map_err(|error| match error {
                EquityError::Http(HttpError::TimedOut | HttpError::Unavailable) => {
                    EquityError::Upstream
                }
                error => error,
            })?;
        if !reply.is_object()
            || reply["status"]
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
            .as_f64()
            .map(|time| {
                DateTime::from_timestamp_millis((time / 1_000_000.0).floor() as i64)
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
        let mut bars = items[items.len().saturating_sub(max)..]
            .iter()
            .filter_map(|bar| {
                Some(HistoricalBar {
                    ts: DateTime::from_timestamp_millis(bar["t"].as_f64()? as i64)?,
                    close: bar["c"].as_f64()?,
                })
            })
            .collect::<Vec<_>>();
        bars.sort_by_key(|bar| bar.ts);
        Ok(bars)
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
        let eps = first_present([
            &income["diluted_earnings_per_share"]["value"],
            &income["basic_earnings_per_share"]["value"],
        ])
        .and_then(Value::as_f64);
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
            currency: nonempty(&details["currency_name"]).map(str::to_uppercase),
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
                    currency: nonempty(&row["currency_name"]).map(str::to_uppercase),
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
            .filter(|row| nonempty(&row["type"]).is_none_or(|kind| kind == "exchange"))
            .filter_map(|row| first_present([&row["acronym"], &row["mic"], &row["operating_mic"]]))
            .filter_map(nonempty)
            .map(str::to_owned)
            .collect();
        Ok(unique.into_iter().collect())
    }
}

fn first_present<const N: usize>(values: [&Value; N]) -> Option<&Value> {
    values.into_iter().find(|value| !value.is_null())
}
