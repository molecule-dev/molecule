//! In-process health checks with concurrent deadlines and status transitions.

use std::{
    sync::{Arc, PoisonError, RwLock, Weak},
    time::{Duration, Instant},
};

use async_trait::async_trait;
use chrono::{SecondsFormat, Utc};
use futures_util::future::join_all;
use indexmap::IndexMap;
use molecule_api::{
    bond::Registry,
    i18n::{Interpolation, TranslateOptions, Values, translate},
    logger::{Console, Entry, LOGGER, Level},
    monitoring::{
        CheckEntry, CheckResult, CheckStatus, HealthCheck, MonitoringProvider, SystemHealth,
        elapsed_ms,
    },
};
use serde_json::Map;

pub struct MonitorConfig {
    pub check_timeout: Duration,
}

impl Default for MonitorConfig {
    fn default() -> Self {
        Self {
            check_timeout: Duration::from_secs(10),
        }
    }
}

pub struct Monitor {
    registry: Weak<Registry>,
    check_timeout: Duration,
    checks: RwLock<IndexMap<String, HealthCheck>>,
    latest: RwLock<Option<Arc<SystemHealth>>>,
}

impl Monitor {
    pub fn new(registry: &Arc<Registry>, config: MonitorConfig) -> Self {
        Self {
            registry: Arc::downgrade(registry),
            check_timeout: config.check_timeout,
            checks: RwLock::new(IndexMap::new()),
            latest: RwLock::new(None),
        }
    }

    async fn run_one(&self, check: HealthCheck) -> CheckEntry {
        let checked_at = timestamp();
        let started = Instant::now();
        let mut result = match tokio::time::timeout(self.check_timeout, check.check()).await {
            Ok(Ok(result)) => result,
            Ok(Err(error)) => CheckResult::down(error),
            Err(_) => CheckResult::down(self.timeout_message()),
        };
        result.latency_ms.get_or_insert_with(|| elapsed_ms(started));
        CheckEntry {
            name: check.name,
            category: check.category,
            checked_at,
            result,
        }
    }

    fn timeout_message(&self) -> String {
        let timeout = self.check_timeout.as_millis();
        if let Some(registry) = self.registry.upgrade() {
            return translate(
                &registry,
                "monitoring.check.timedOut",
                Some(&Values::from([(
                    "timeoutMs".to_owned(),
                    Interpolation::Number(timeout as f64),
                )])),
                TranslateOptions {
                    default_value: Some("Check timed out after {{timeoutMs}}ms."),
                    ..TranslateOptions::default()
                },
            );
        }
        format!("Check timed out after {timeout}ms.")
    }

    fn report_transitions(&self, current: &SystemHealth, prior: Option<&SystemHealth>) {
        let logger = self
            .registry
            .upgrade()
            .and_then(|registry| registry.get(LOGGER));
        let logger = logger.as_deref().unwrap_or(&Console);
        let fields = Map::new();
        for (name, check) in &current.checks {
            let status = check.result.status;
            let prior = prior
                .and_then(|snapshot| snapshot.checks.get(name))
                .map(|entry| entry.result.status);
            match (status, prior) {
                (CheckStatus::Operational, Some(previous)) if previous != status => {
                    let message = format!(
                        "Health check '{name}' recovered (was {}, now operational)",
                        previous.as_str()
                    );
                    logger.emit(Entry {
                        level: Level::Info,
                        message: &message,
                        fields: &fields,
                    });
                }
                (CheckStatus::Degraded | CheckStatus::Down, prior) => {
                    let details = check.result.message.as_deref().unwrap_or("no details");
                    let message =
                        format!("Health check '{name}' is {}: {details}", status.as_str());
                    let level = if prior == Some(status) {
                        Level::Debug
                    } else {
                        Level::Warn
                    };
                    logger.emit(Entry {
                        level,
                        message: &message,
                        fields: &fields,
                    });
                }
                _ => {}
            }
        }
        let summary = format!(
            "Health checks completed: {} ({} checks)",
            current.status.as_str(),
            current.checks.len()
        );
        logger.emit(Entry {
            level: Level::Debug,
            message: &summary,
            fields: &fields,
        });
    }
}

#[async_trait]
impl MonitoringProvider for Monitor {
    fn register(&self, check: HealthCheck) {
        self.checks
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(check.name.clone(), check);
    }

    fn deregister(&self, name: &str) -> bool {
        self.checks
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .shift_remove(name)
            .is_some()
    }

    async fn run_all(&self) -> Arc<SystemHealth> {
        let checks: Vec<_> = self
            .checks
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .values()
            .cloned()
            .collect();
        let results = join_all(checks.into_iter().map(|check| self.run_one(check))).await;
        let status = results
            .iter()
            .map(|entry| entry.result.status)
            .max()
            .unwrap_or_default();
        let checks = results
            .into_iter()
            .map(|result| (result.name.clone(), result))
            .collect();
        let current = Arc::new(SystemHealth {
            status,
            checks,
            timestamp: timestamp(),
        });
        let previous = self
            .latest
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .replace(Arc::clone(&current));
        self.report_transitions(&current, previous.as_deref());
        current
    }

    fn latest(&self) -> Option<Arc<SystemHealth>> {
        self.latest
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn registered_checks(&self) -> Vec<String> {
        self.checks
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .keys()
            .cloned()
            .collect()
    }
}

fn timestamp() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
