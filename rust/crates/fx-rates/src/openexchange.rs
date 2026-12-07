use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use http::{Method, header};
use molecule_api::{
    cache::Cache,
    fx_rates::{DailyRates, FxError, FxRatesProvider, Options},
};
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::Deserialize;
use tokio::sync::Mutex;

use super::{Day, Store, TIMEOUT, TTL, client, currency_key, daily};

pub struct OpenExchangeConfig {
    pub endpoint: String,
    pub pivot: String,
    pub app_id: Option<String>,
    pub timeout: Duration,
    pub cache_ttl: Duration,
    pub shared_cache: Option<Arc<dyn Cache>>,
}

impl Default for OpenExchangeConfig {
    fn default() -> Self {
        Self {
            endpoint: "https://openexchangerates.org/api".to_owned(),
            pivot: "USD".to_owned(),
            app_id: None,
            timeout: TIMEOUT,
            cache_ttl: TTL,
            shared_cache: None,
        }
    }
}

pub struct OpenExchange {
    http: ServiceClient,
    pivot: String,
    secret: String,
    store: Store,
    currencies: Mutex<Option<(Instant, Vec<String>)>>,
}

#[derive(Deserialize)]
struct Snapshot {
    timestamp: i64,
    base: String,
    rates: BTreeMap<String, f64>,
}

impl OpenExchange {
    pub fn new(config: OpenExchangeConfig) -> Result<Self, FxError> {
        if !currency_key(&config.pivot) {
            return Err(FxError::Configuration);
        }
        let secret = config
            .app_id
            .filter(|value| !value.trim().is_empty())
            .ok_or(FxError::MissingApiKey)?;
        let (http, endpoint) = client(&config.endpoint, config.timeout)?;
        let namespace = format!("molecule:fx-rates:openexchange:{endpoint}:{}", config.pivot);
        Ok(Self {
            http,
            secret,
            pivot: config.pivot,
            store: Store::new(namespace, config.cache_ttl, config.shared_cache),
            currencies: Mutex::default(),
        })
    }

    async fn get<T: serde::de::DeserializeOwned>(
        &self,
        path: &[&str],
        is_snapshot: bool,
    ) -> Result<T, FxError> {
        let request = self
            .http
            .request(Method::GET, path)?
            .header(header::ACCEPT, "application/json")
            .query(&[("app_id", &self.secret)]);
        let request = if is_snapshot {
            request.query(&[("base", &self.pivot)])
        } else {
            request
        };
        Ok(json(accepted(send(request).await?)?).await?)
    }
}

#[async_trait]
impl FxRatesProvider for OpenExchange {
    async fn daily_rates(&self, options: Options) -> Result<DailyRates, FxError> {
        let day = Day::from(options.as_of);
        let mut entries = self.store.cache.lock().await;
        if let Some(snapshot) = self.store.get(&mut entries, day, &self.pivot).await {
            if !matches!(day, Day::Dated(date) if snapshot.as_of.date_naive() != date) {
                return Ok(snapshot);
            }
        }
        let body: Snapshot = match day {
            Day::Latest => self.get(&["latest.json"], true).await?,
            Day::Dated(date) => {
                self.get(&["historical", &format!("{date}.json")], true)
                    .await?
            }
        };
        let as_of =
            DateTime::<Utc>::from_timestamp(body.timestamp, 0).ok_or(FxError::InvalidSnapshot)?;
        if body.base != self.pivot || matches!(day, Day::Dated(date) if as_of.date_naive() != date)
        {
            return Err(FxError::InvalidSnapshot);
        }
        let snapshot = daily(&body.base, as_of, body.rates)?;
        self.store.insert(&mut entries, day, &snapshot).await;
        if day == Day::Latest {
            self.store
                .insert(&mut entries, Day::from(Some(as_of)), &snapshot)
                .await;
        }
        Ok(snapshot)
    }

    async fn supported_currencies(&self) -> Result<Vec<String>, FxError> {
        let mut currencies = self.currencies.lock().await;
        if let Some((instant, codes)) = &*currencies {
            if instant.elapsed() < self.store.ttl {
                return Ok(codes.clone());
            }
        }
        let list: BTreeMap<String, String> = self.get(&["currencies.json"], false).await?;
        let codes: Vec<String> = list.into_keys().collect();
        if !self.store.ttl.is_zero() {
            *currencies = Some((Instant::now(), codes.clone()));
        }
        Ok(codes)
    }
}
