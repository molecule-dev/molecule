//! CoinGecko public and Pro v3 market data.

use std::{collections::BTreeMap, time::Duration};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use http::HeaderName;
use molecule_api::{
    crypto_prices::{
        CoinMarketRow, CoinMarketStats, CoinPricePoint, CoinPriceQuote, CryptoPricesProvider,
        DEFAULT_QUOTE_CURRENCY, ListCoins, MarketOrder, PriceError,
    },
    http::HttpError,
};
use molecule_api_http::{ServiceClient, ai_transport::secure_endpoint};
use serde::{Deserialize, de::DeserializeOwned};
use url::Url;

const PUBLIC_ENDPOINT: &str = "https://api.coingecko.com/api/v3";
const PRO_ENDPOINT: &str = "https://pro-api.coingecko.com/api/v3";

/// Socket and endpoint overrides for a CoinGecko installation.
pub struct CoinGeckoConfig {
    pub base_url: Option<String>,
    pub timeout: Duration,
}

impl Default for CoinGeckoConfig {
    fn default() -> Self {
        Self {
            base_url: None,
            timeout: Duration::from_secs(10),
        }
    }
}

pub struct CoinGecko(ServiceClient);

impl CoinGecko {
    /// Use the public API without a key and the Pro API with one.
    pub fn new(key: Option<&str>, config: CoinGeckoConfig) -> Result<Self, HttpError> {
        let key = key.filter(|value| !value.is_empty());
        let endpoint = config
            .base_url
            .as_deref()
            .filter(|value| !value.is_empty())
            .unwrap_or(if key.is_some() {
                PRO_ENDPOINT
            } else {
                PUBLIC_ENDPOINT
            });
        let endpoint = Url::parse(endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        let credential = key.map(|value| {
            (
                HeaderName::from_static("x-cg-pro-api-key"),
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
        let key = std::env::var("COINGECKO_API_KEY").ok();
        let config = CoinGeckoConfig {
            base_url: std::env::var("COINGECKO_BASE_URL").ok(),
            ..CoinGeckoConfig::default()
        };
        Self::new(key.as_deref(), config)
    }

    async fn get<T: DeserializeOwned>(
        &self,
        path: &[&str],
        query: &[(&str, String)],
    ) -> Result<T, PriceError> {
        crate::get_with_policy(
            &self.0,
            path,
            query,
            f64::floor,
            Some("molecule.dev/crypto-prices"),
        )
        .await
    }
}

#[derive(Deserialize)]
struct Listing {
    id: String,
    symbol: String,
    name: String,
    current_price: f64,
    market_cap_rank: Option<u32>,
    price_change_percentage_24h: Option<f64>,
    last_updated: DateTime<Utc>,
}

#[derive(Deserialize)]
struct History {
    prices: Vec<(i64, f64)>,
}

#[derive(Deserialize)]
struct Symbol {
    id: String,
}

#[derive(Default, Deserialize)]
struct MarketData {
    current_price: Option<Amounts>,
    market_cap: Option<Amounts>,
    total_volume: Option<Amounts>,
    circulating_supply: Option<f64>,
    total_supply: Option<f64>,
    price_change_percentage_24h: Option<f64>,
    last_updated: Option<DateTime<Utc>>,
}

#[derive(Deserialize)]
#[serde(transparent)]
struct Amounts(BTreeMap<String, Option<f64>>);

impl Amounts {
    fn in_currency(amounts: Option<Self>, currency: &str) -> Option<f64> {
        amounts.and_then(|amounts| amounts.0.get(currency).copied().flatten())
    }
}

#[derive(Deserialize)]
struct Details {
    market_data: Option<MarketData>,
    last_updated: Option<DateTime<Utc>>,
}

#[async_trait]
impl CryptoPricesProvider for CoinGecko {
    async fn list_coins(&self, options: &ListCoins) -> Result<Vec<CoinMarketRow>, PriceError> {
        let currency = options
            .vs_currency
            .as_deref()
            .unwrap_or(DEFAULT_QUOTE_CURRENCY);
        let order = match options.order {
            MarketOrder::MarketCapAsc => "market_cap_asc",
            MarketOrder::MarketCapDesc => "market_cap_desc",
        };
        let rows: Vec<Listing> = self
            .get(
                &["coins", "markets"],
                &[
                    ("vs_currency", currency.to_owned()),
                    ("order", order.to_owned()),
                    ("per_page", options.limit.unwrap_or(100).to_string()),
                    ("page", options.page.unwrap_or(1).to_string()),
                    ("sparkline", "false".to_owned()),
                    ("price_change_percentage", "24h".to_owned()),
                ],
            )
            .await?;
        Ok(rows
            .into_iter()
            .map(|row| CoinMarketRow {
                id: row.id,
                symbol: row.symbol,
                name: row.name,
                vs_currency: currency.to_owned(),
                price: row.current_price,
                rank: row.market_cap_rank,
                change24h: row.price_change_percentage_24h,
                as_of: row.last_updated,
            })
            .collect())
    }

    async fn price(
        &self,
        id: &str,
        vs_currency: Option<&str>,
    ) -> Result<CoinPriceQuote, PriceError> {
        let currency = vs_currency.unwrap_or(DEFAULT_QUOTE_CURRENCY);
        let rows: BTreeMap<String, BTreeMap<String, serde_json::Value>> = self
            .get(
                &["simple", "price"],
                &[
                    ("ids", id.to_owned()),
                    ("vs_currencies", currency.to_owned()),
                    ("include_24hr_change", "true".to_owned()),
                    ("include_last_updated_at", "true".to_owned()),
                ],
            )
            .await?;
        let row = rows.get(id).ok_or(PriceError::MissingData)?;
        let value = |key: &str| row.get(key).and_then(serde_json::Value::as_f64);
        let price = value(currency).ok_or(PriceError::MissingData)?;
        let as_of = value("last_updated_at")
            .filter(|value| value.is_finite())
            .and_then(|value| DateTime::from_timestamp_millis((value * 1000.0).trunc() as i64))
            .unwrap_or_else(Utc::now);
        Ok(CoinPriceQuote {
            id: id.to_owned(),
            vs_currency: currency.to_owned(),
            price,
            change24h: value(&format!("{currency}_24h_change")),
            as_of,
        })
    }

    async fn historical(
        &self,
        id: &str,
        days: u32,
        vs_currency: Option<&str>,
    ) -> Result<Vec<CoinPricePoint>, PriceError> {
        let currency = vs_currency.unwrap_or(DEFAULT_QUOTE_CURRENCY);
        let history: History = self
            .get(
                &["coins", id, "market_chart"],
                &[
                    ("vs_currency", currency.to_owned()),
                    ("days", days.to_string()),
                ],
            )
            .await?;
        history
            .prices
            .into_iter()
            .map(|(millis, price)| {
                Ok(CoinPricePoint {
                    ts: DateTime::from_timestamp_millis(millis).ok_or(PriceError::MissingData)?,
                    price,
                })
            })
            .collect()
    }

    async fn list_supported_symbols(&self) -> Result<Vec<String>, PriceError> {
        let entries: Vec<Symbol> = self.get(&["coins", "list"], &[]).await?;
        Ok(entries.into_iter().map(|row| row.id).collect())
    }

    async fn market_stats(
        &self,
        id: &str,
        vs_currency: Option<&str>,
    ) -> Result<CoinMarketStats, PriceError> {
        let currency = vs_currency.unwrap_or(DEFAULT_QUOTE_CURRENCY);
        let row: Details = self
            .get(
                &["coins", id],
                &[
                    ("localization", "false".to_owned()),
                    ("tickers", "false".to_owned()),
                    ("market_data", "true".to_owned()),
                    ("community_data", "false".to_owned()),
                    ("developer_data", "false".to_owned()),
                    ("sparkline", "false".to_owned()),
                ],
            )
            .await?;
        let market = row.market_data.unwrap_or_default();
        let price =
            Amounts::in_currency(market.current_price, currency).ok_or(PriceError::MissingData)?;
        Ok(CoinMarketStats {
            id: id.to_owned(),
            vs_currency: currency.to_owned(),
            price,
            market_cap: Amounts::in_currency(market.market_cap, currency),
            volume24h: Amounts::in_currency(market.total_volume, currency),
            circulating_supply: market.circulating_supply,
            total_supply: market.total_supply,
            change24h: market.price_change_percentage_24h,
            as_of: market
                .last_updated
                .or(row.last_updated)
                .unwrap_or_else(Utc::now),
        })
    }
}
