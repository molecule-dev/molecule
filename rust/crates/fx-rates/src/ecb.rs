use std::{collections::BTreeMap, sync::Arc, time::Duration};

use async_trait::async_trait;
use chrono::{DateTime, NaiveDate, Utc};
use http::{Method, header};
use molecule_api::{
    cache::Cache,
    fx_rates::{DailyRates, FxError, FxRatesProvider, Options},
};
use molecule_api_http::{ServiceClient, accepted, body, send};
use roxmltree::{Document, Node, ParsingOptions};

use super::{Day, LocalSnapshots, Store, TIMEOUT, TTL, client, currency_key, daily};

const PIVOT: &str = "EUR";

pub struct EcbConfig {
    pub endpoint: String,
    pub daily_path: String,
    pub historical_path: String,
    pub timeout: Duration,
    pub cache_ttl: Duration,
    pub shared_cache: Option<Arc<dyn Cache>>,
}

impl Default for EcbConfig {
    fn default() -> Self {
        Self {
            endpoint: "https://www.ecb.europa.eu/stats/eurofxref".to_owned(),
            daily_path: "eurofxref-daily.xml".to_owned(),
            historical_path: "eurofxref-hist-90d.xml".to_owned(),
            timeout: TIMEOUT,
            cache_ttl: TTL,
            shared_cache: None,
        }
    }
}

pub struct Ecb {
    http: ServiceClient,
    daily_path: String,
    historical_path: String,
    store: Store,
}

impl Ecb {
    pub fn new(config: EcbConfig) -> Result<Self, FxError> {
        if [&config.daily_path, &config.historical_path]
            .iter()
            .any(|path| path.split('/').any(|part| matches!(part, "" | "." | "..")))
        {
            return Err(FxError::Configuration);
        }
        let (http, endpoint) = client(&config.endpoint, config.timeout)?;
        let namespace = format!(
            "molecule:fx-rates:ecb:{endpoint}:{}:{}",
            config.daily_path, config.historical_path
        );
        Ok(Self {
            http,
            daily_path: config.daily_path,
            historical_path: config.historical_path,
            store: Store::new(namespace, config.cache_ttl, config.shared_cache),
        })
    }

    async fn load(&self, path: &str) -> Result<Vec<DailyRates>, FxError> {
        let segments: Vec<_> = path.split('/').collect();
        let request = self
            .http
            .request(Method::GET, &segments)?
            .header(header::ACCEPT, "application/xml");
        let response = body(accepted(send(request).await?)?).await?;
        parse(std::str::from_utf8(&response).map_err(|_| FxError::InvalidSnapshot)?)
    }

    async fn latest(&self, entries: &mut LocalSnapshots) -> Result<DailyRates, FxError> {
        if let Some(snapshot) = self.store.get(entries, Day::Latest, PIVOT).await {
            return Ok(snapshot);
        }
        let snapshot = self
            .load(&self.daily_path)
            .await?
            .into_iter()
            .next()
            .ok_or(FxError::MissingSnapshot)?;
        self.store.insert(entries, Day::Latest, &snapshot).await;
        self.store
            .insert(entries, Day::from(Some(snapshot.as_of)), &snapshot)
            .await;
        Ok(snapshot)
    }
}

#[async_trait]
impl FxRatesProvider for Ecb {
    async fn daily_rates(&self, options: Options) -> Result<DailyRates, FxError> {
        let mut entries = self.store.cache.lock().await;
        let latest = self.latest(&mut entries).await?;
        let Some(as_of) = options.as_of else {
            return Ok(latest);
        };
        if as_of.date_naive() == latest.as_of.date_naive() {
            return Ok(latest);
        }
        let requested = Day::from(Some(as_of));
        if let Some(snapshot) = self.store.get(&mut entries, requested, PIVOT).await {
            return Ok(snapshot);
        }
        let history = self.load(&self.historical_path).await?;
        let latest_before = history
            .iter()
            .find(|snapshot| snapshot.as_of <= as_of)
            .cloned();
        for snapshot in history {
            self.store
                .insert(&mut entries, Day::from(Some(snapshot.as_of)), &snapshot)
                .await;
        }
        let snapshot = latest_before.ok_or(FxError::MissingSnapshot)?;
        self.store.remember(&mut entries, requested, &snapshot);
        Ok(snapshot)
    }

    async fn supported_currencies(&self) -> Result<Vec<String>, FxError> {
        Ok(self
            .latest(&mut *self.store.cache.lock().await)
            .await?
            .rates
            .into_keys()
            .collect())
    }
}

fn parse(xml: &str) -> Result<Vec<DailyRates>, FxError> {
    let doc = Document::parse_with_options(
        xml,
        ParsingOptions {
            nodes_limit: 50_000,
            ..ParsingOptions::default()
        },
    )
    .map_err(|_| FxError::InvalidSnapshot)?;
    let root = doc.root_element();
    if root.tag_name().name() != "Envelope" {
        return Err(FxError::InvalidSnapshot);
    }
    let history = root.children().find(cube).ok_or(FxError::InvalidSnapshot)?;
    let mut snapshots = history
        .children()
        .filter(cube)
        .map(parse_day)
        .collect::<Result<Vec<_>, _>>()?;
    snapshots.sort_unstable_by_key(|snapshot| std::cmp::Reverse(snapshot.as_of));
    Ok(snapshots)
}

fn cube(node: &Node<'_, '_>) -> bool {
    node.is_element() && node.tag_name().name() == "Cube"
}

fn parse_day(node: Node<'_, '_>) -> Result<DailyRates, FxError> {
    let date = node
        .attribute("time")
        .and_then(|text| NaiveDate::parse_from_str(text, "%Y-%m-%d").ok())
        .ok_or(FxError::InvalidSnapshot)?;
    let as_of = DateTime::<Utc>::from_naive_utc_and_offset(
        date.and_hms_opt(0, 0, 0).ok_or(FxError::InvalidSnapshot)?,
        Utc,
    );
    let mut rates = BTreeMap::new();
    for rate in node.children().filter(cube) {
        let data = rate.attribute("currency").zip(rate.attribute("rate"));
        if let Some((code, rate)) =
            data.and_then(|(code, raw)| raw.parse::<f64>().ok().map(|rate| (code, rate)))
        {
            if currency_key(code) && rate.is_finite() && rate > 0.0 {
                rates.insert(code.to_owned(), rate);
            }
        }
    }
    daily(PIVOT, as_of, rates)
}
