//! Official European Central Bank and OpenExchangeRates reference feeds.

mod ecb;
mod openexchange;

pub use ecb::{Ecb, EcbConfig, parse_ecb_xml};
pub use openexchange::{OpenExchange, OpenExchangeConfig, register_openexchange_definitions};

use std::{
    collections::BTreeMap,
    sync::{Arc, Weak},
    time::{Duration, Instant},
};

use chrono::{DateTime, NaiveDate, Utc};
use indexmap::IndexMap;
use molecule_api::{
    bond::Registry,
    cache::{self, CACHE, Cache},
    fx_rates::{DailyRates, FxError},
};
use molecule_api_http::{ServiceClient, ai_transport::secure_endpoint};
use tokio::sync::Mutex;
use url::Url;

const TIMEOUT: Duration = Duration::from_secs(10);
const TTL: Duration = Duration::from_secs(60 * 60);
const MAX_SNAPSHOTS: usize = 128;

fn client(base: &str, timeout: Duration) -> Result<(ServiceClient, Url), FxError> {
    let base = Url::parse(base).map_err(|_| FxError::Configuration)?;
    if !secure_endpoint(&base) {
        return Err(FxError::Configuration);
    }
    Ok((ServiceClient::new(base.as_str(), None, timeout)?, base))
}

fn currency_key(code: &str) -> bool {
    code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_uppercase())
}

fn daily(
    pivot: &str,
    as_of: DateTime<Utc>,
    mut rates: BTreeMap<String, f64>,
) -> Result<DailyRates, FxError> {
    if rates.is_empty()
        || rates
            .iter()
            .any(|(code, rate)| !currency_key(code) || !rate.is_finite() || *rate <= 0.0)
    {
        return Err(FxError::InvalidSnapshot);
    }
    rates.insert(pivot.to_owned(), 1.0);
    Ok(DailyRates {
        pivot: pivot.to_owned(),
        as_of,
        rates,
    })
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum Day {
    Latest,
    Dated(NaiveDate),
}

impl From<Option<DateTime<Utc>>> for Day {
    fn from(date: Option<DateTime<Utc>>) -> Self {
        date.map_or(Self::Latest, |date| Self::Dated(date.date_naive()))
    }
}

type LocalSnapshots = IndexMap<Day, (Instant, DailyRates)>;

enum SharedCache {
    Explicit(Arc<dyn Cache>),
    Application(Weak<Registry>),
}

struct Store {
    cache: Mutex<LocalSnapshots>,
    shared: Option<SharedCache>,
    namespace: String,
    ttl: Duration,
}

impl Store {
    fn new(namespace: String, ttl: Duration, shared: Option<Arc<dyn Cache>>) -> Self {
        Self {
            cache: Mutex::default(),
            shared: shared.map(SharedCache::Explicit),
            namespace,
            ttl,
        }
    }

    fn use_application_cache(&mut self, registry: &Arc<Registry>) {
        if self.shared.is_none() {
            self.shared = Some(SharedCache::Application(Arc::downgrade(registry)));
        }
    }

    fn shared(&self) -> Option<Arc<dyn Cache>> {
        match self.shared.as_ref()? {
            SharedCache::Explicit(cache) => Some(cache.clone()),
            SharedCache::Application(registry) => registry.upgrade()?.get(CACHE),
        }
    }

    fn key(&self, day: Day) -> String {
        let date = match day {
            Day::Latest => "latest".to_owned(),
            Day::Dated(date) => date.to_string(),
        };
        format!("{}:{date}", self.namespace)
    }

    async fn get(&self, entries: &mut LocalSnapshots, day: Day, pivot: &str) -> Option<DailyRates> {
        if let Some((stored, report)) = entries.get(&day) {
            if stored.elapsed() < self.ttl {
                return Some(report.clone());
            }
            entries.shift_remove(&day);
        }
        let shared = self.shared()?;
        let report = cache::read::<DailyRates>(shared.as_ref(), &self.key(day))
            .await
            .ok()??;
        if report.pivot != pivot
            || matches!(day, Day::Dated(date) if report.as_of.date_naive() > date)
        {
            return None;
        }
        let snapshot = daily(pivot, report.as_of, report.rates).ok()?;
        self.remember(entries, day, &snapshot);
        Some(snapshot)
    }

    fn remember(&self, entries: &mut LocalSnapshots, day: Day, snapshot: &DailyRates) {
        if self.ttl.is_zero() {
            return;
        }
        entries.shift_remove(&day);
        if entries.len() == MAX_SNAPSHOTS {
            entries.shift_remove_index(0);
        }
        entries.insert(day, (Instant::now(), snapshot.clone()));
    }

    async fn insert(&self, entries: &mut LocalSnapshots, day: Day, snapshot: &DailyRates) {
        self.remember(entries, day, snapshot);
        if let Some(shared) = self.shared() {
            let _ = cache::write(
                shared.as_ref(),
                &self.key(day),
                snapshot,
                cache::Options {
                    ttl: Some(self.ttl.max(Duration::from_secs(1))),
                    ..cache::Options::default()
                },
            )
            .await;
        }
    }
}
