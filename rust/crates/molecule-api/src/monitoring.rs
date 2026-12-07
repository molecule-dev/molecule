//! Typed health checks and replaceable monitoring providers.

use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, Weak},
    time::{Duration, Instant},
};

use async_trait::async_trait;
use http::{Request, StatusCode};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::json;
use url::Url;
use uuid::Uuid;

use crate::{
    bond::{Category, Registry},
    cache::{CACHE, Options},
    database::DATABASE,
    http::{HttpClient, HttpError},
    i18n::{Interpolation, TranslateOptions, Values, interpolate, translate},
};

pub const MONITORING: Category<dyn MonitoringProvider> = Category::new("monitoring");

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckStatus {
    #[default]
    Operational,
    Degraded,
    Down,
}

impl CheckStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Operational => "operational",
            Self::Degraded => "degraded",
            Self::Down => "down",
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub status: CheckStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl CheckResult {
    pub fn down(message: impl Into<String>) -> Self {
        Self {
            status: CheckStatus::Down,
            latency_ms: None,
            message: Some(message.into()),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckEntry {
    pub name: String,
    pub category: String,
    pub checked_at: String,
    #[serde(flatten)]
    pub result: CheckResult,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct SystemHealth {
    pub status: CheckStatus,
    pub checks: IndexMap<String, CheckEntry>,
    pub timestamp: String,
}

type CheckFuture = Pin<Box<dyn Future<Output = Result<CheckResult, String>> + Send>>;

#[derive(Clone)]
pub struct HealthCheck {
    pub name: String,
    pub category: String,
    probe: Arc<dyn Fn() -> CheckFuture + Send + Sync>,
}

impl HealthCheck {
    pub fn custom<F>(
        name: impl Into<String>,
        category: impl Into<String>,
        check: impl Fn() -> F + Send + Sync + 'static,
    ) -> Self
    where
        F: Future<Output = Result<CheckResult, String>> + Send + 'static,
    {
        Self {
            name: name.into(),
            category: category.into(),
            probe: Arc::new(move || Box::pin(check())),
        }
    }

    pub async fn check(&self) -> Result<CheckResult, String> {
        (self.probe)().await
    }
}

#[async_trait]
pub trait MonitoringProvider: Send + Sync {
    fn register(&self, check: HealthCheck);
    fn deregister(&self, name: &str) -> bool;
    async fn run_all(&self) -> Arc<SystemHealth>;
    fn latest(&self) -> Option<Arc<SystemHealth>>;
    fn registered_checks(&self) -> Vec<String>;
}

pub fn database_check(
    registry: &Arc<Registry>,
    name: Option<&str>,
    category: Option<&str>,
) -> HealthCheck {
    let registry = Arc::downgrade(registry);
    HealthCheck::custom(
        name.unwrap_or("database"),
        category.unwrap_or("infrastructure"),
        move || {
            let registry = registry.clone();
            async move {
                let Some(provider) = registry
                    .upgrade()
                    .and_then(|registry| registry.get(DATABASE))
                else {
                    return Ok(CheckResult::down(text(
                        &registry,
                        "monitoring.check.database.notBonded",
                        "Database bond not configured.",
                        None,
                    )));
                };
                let now = Instant::now();
                let result = provider.query("SELECT 1", &[]).await;
                Ok(probe_result(
                    now,
                    result.map(|_| ()).map_err(|error| error.to_string()),
                ))
            }
        },
    )
}

pub fn cache_check(
    registry: &Arc<Registry>,
    name: Option<&str>,
    category: Option<&str>,
) -> HealthCheck {
    let registry = Arc::downgrade(registry);
    HealthCheck::custom(
        name.unwrap_or("cache"),
        category.unwrap_or("infrastructure"),
        move || {
            let registry = registry.clone();
            async move {
                let Some(cache) = registry.upgrade().and_then(|registry| registry.get(CACHE))
                else {
                    return Ok(CheckResult::down(text(
                        &registry,
                        "monitoring.check.cache.notBonded",
                        "Cache bond not configured.",
                        None,
                    )));
                };
                let key = format!("__molecule_health_check__:{}", Uuid::new_v4());
                let now = Instant::now();
                let options = Options {
                    ttl: Some(Duration::from_secs(5)),
                    ..Options::default()
                };
                let result = async {
                    cache
                        .set(&key, json!(1), options)
                        .await
                        .map_err(|error| error.to_string())?;
                    let value = cache.get(&key).await;
                    let cleanup = cache.delete(&key).await;
                    if value.map_err(|error| error.to_string())? != Some(json!(1)) {
                        return Err("Cache health marker could not be read back.".to_owned());
                    }
                    cleanup.map(|_| ()).map_err(|error| error.to_string())
                }
                .await;
                Ok(probe_result(now, result))
            }
        },
    )
}

pub fn bond_check<T: ?Sized + Send + Sync + 'static>(
    registry: &Arc<Registry>,
    bond: Category<T>,
    name: Option<&str>,
    category: Option<&str>,
) -> HealthCheck {
    let registry = Arc::downgrade(registry);
    let name = name.map_or_else(|| format!("bond:{}", bond.name()), str::to_owned);
    HealthCheck::custom(name, category.unwrap_or("bonds"), move || {
        let registry = registry.clone();
        async move {
            if registry
                .upgrade()
                .is_some_and(|registry| registry.get(bond).is_some())
            {
                return Ok(CheckResult::default());
            }
            let values = Values::from([(
                "bondType".to_owned(),
                Interpolation::Text(bond.name().to_owned()),
            )]);
            Ok(CheckResult::down(text(
                &registry,
                "monitoring.check.bond.notBonded",
                "Bond '{{bondType}}' is not registered.",
                Some(&values),
            )))
        }
    })
}

#[derive(Clone, Debug, Default)]
pub struct HttpCheckOptions {
    pub name: Option<String>,
    pub category: Option<String>,
    pub timeout: Option<Duration>,
    pub expected_status: Option<StatusCode>,
    pub degraded_threshold: Option<Duration>,
}

pub fn http_check(
    registry: &Arc<Registry>,
    client: Arc<dyn HttpClient>,
    url: &str,
    options: HttpCheckOptions,
) -> Result<HealthCheck, HttpError> {
    let url = Url::parse(url).map_err(|_| HttpError::InvalidConfiguration)?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(HttpError::InvalidConfiguration);
    }
    let host = url.host_str().ok_or(HttpError::InvalidConfiguration)?;
    let name = options.name.unwrap_or_else(|| host.to_owned());
    let category = options.category.unwrap_or_else(|| "external".to_owned());
    let registry = Arc::downgrade(registry);
    let url = Arc::<str>::from(url.as_str());
    Ok(HealthCheck::custom(name, category, move || {
        let registry = registry.clone();
        let client = Arc::clone(&client);
        let url = Arc::clone(&url);
        async move {
            let started = Instant::now();
            let request = Request::get(url.as_ref())
                .body(Vec::new())
                .map_err(|_| HttpError::InvalidRequest.to_string())?;
            let timeout = options.timeout.unwrap_or(Duration::from_secs(5));
            let reply = client.request(request, Some(timeout)).await;
            let latency = elapsed_ms(started);
            let mut result = CheckResult {
                latency_ms: Some(latency),
                ..CheckResult::default()
            };
            let status = match reply {
                Ok(response) => response.status(),
                Err(HttpError::Rejected(code)) => StatusCode::from_u16(code)
                    .map_err(|_| HttpError::InvalidResponse.to_string())?,
                Err(error) => {
                    result.status = CheckStatus::Down;
                    result.message = Some(if error == HttpError::TimedOut {
                        text(
                            &registry,
                            "monitoring.check.http.timeout",
                            "Request timed out.",
                            None,
                        )
                    } else {
                        error.to_string()
                    });
                    return Ok(result);
                }
            };
            if !options
                .expected_status
                .map_or_else(|| status.is_success(), |expected| status == expected)
            {
                let values = Values::from([(
                    "status".to_owned(),
                    Interpolation::Number(f64::from(status.as_u16())),
                )]);
                result.status = CheckStatus::Down;
                result.message = Some(text(
                    &registry,
                    "monitoring.check.http.badStatus",
                    "HTTP {{status}} response.",
                    Some(&values),
                ));
            } else if let Some(threshold) = options
                .degraded_threshold
                .filter(|threshold| u128::from(latency) > threshold.as_millis())
            {
                let values = Values::from([
                    (
                        "latencyMs".to_owned(),
                        Interpolation::Number(latency as f64),
                    ),
                    (
                        "thresholdMs".to_owned(),
                        Interpolation::Number(threshold.as_millis() as f64),
                    ),
                ]);
                result.status = CheckStatus::Degraded;
                result.message = Some(text(
                    &registry,
                    "monitoring.check.http.degraded",
                    "Response time {{latencyMs}}ms exceeded threshold {{thresholdMs}}ms.",
                    Some(&values),
                ));
            }
            Ok(result)
        }
    }))
}

pub fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn probe_result(started: Instant, result: Result<(), String>) -> CheckResult {
    let mut check = match result {
        Ok(()) => CheckResult::default(),
        Err(error) => CheckResult::down(error),
    };
    check.latency_ms = Some(elapsed_ms(started));
    check
}

fn text(registry: &Weak<Registry>, key: &str, fallback: &str, values: Option<&Values>) -> String {
    if let Some(registry) = registry.upgrade() {
        translate(
            &registry,
            key,
            values,
            TranslateOptions {
                default_value: Some(fallback),
                ..TranslateOptions::default()
            },
        )
    } else {
        values.map_or_else(
            || fallback.to_owned(),
            |values| interpolate(fallback, values),
        )
    }
}
