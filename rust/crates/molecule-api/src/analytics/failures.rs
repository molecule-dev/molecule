use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use indexmap::IndexMap;
use serde_json::{Map, Value};
use tokio::{runtime::Handle, sync::Semaphore};

use crate::bond::Registry;

use super::{ANALYTICS, Event};

const WINDOW: Duration = Duration::from_secs(30);
const MAX_SIGNATURES: usize = 5_000;
const MAX_TEXT: usize = 500;

type Signature = (&'static str, &'static str, &'static str);

/// Operator-defined classifications for a failure at a provider boundary.
/// All fields are static so events carry no request content, credentials, or arbitrary error text.
pub struct BondFailure {
    pub bond: &'static str,
    pub operation: &'static str,
    pub error_name: &'static str,
    pub message: Option<&'static str>,
    pub detail: Option<&'static str>,
}

/// Bounded best-effort failure telemetry scoped to one application's analytics providers.
pub struct BondFailures {
    registry: Arc<Registry>,
    tracked: Mutex<IndexMap<Signature, Instant>>,
    permits: Arc<Semaphore>,
}

impl BondFailures {
    pub fn new(registry: Arc<Registry>) -> Self {
        Self {
            registry,
            tracked: Mutex::new(IndexMap::new()),
            permits: Arc::new(Semaphore::new(32)),
        }
    }

    /// Forget this application's throttle stamps between independent test cases.
    pub fn reset_throttle(&self) {
        if let Ok(mut tracked) = self.tracked.lock() {
            tracked.clear();
        }
    }

    pub fn track(&self, failure: BondFailure) {
        let Some(provider) = self.registry.get(ANALYTICS) else {
            return;
        };
        let Ok(runtime) = Handle::try_current() else {
            return;
        };
        let Ok(permit) = self.permits.clone().try_acquire_owned() else {
            return;
        };
        let signature = (failure.bond, failure.operation, failure.error_name);
        let allowed = self
            .tracked
            .lock()
            .is_ok_and(|mut tracked| remember(&mut tracked, signature, Instant::now()));
        if !allowed {
            return;
        }

        let mut properties = Map::from_iter([
            ("bond".to_owned(), Value::String(failure.bond.to_owned())),
            (
                "operation".to_owned(),
                Value::String(failure.operation.to_owned()),
            ),
            (
                "errorName".to_owned(),
                Value::String(failure.error_name.to_owned()),
            ),
        ]);
        for (key, text) in [("message", failure.message), ("detail", failure.detail)] {
            if let Some(text) = text.filter(|text| !text.is_empty()) {
                properties.insert(
                    key.to_owned(),
                    Value::String(text.chars().take(MAX_TEXT).collect()),
                );
            }
        }
        runtime.spawn(async move {
            let _permit = permit;
            let _ = tokio::time::timeout(
                Duration::from_secs(3),
                provider.track(Event {
                    name: "bond.failure".to_owned(),
                    properties: Some(properties),
                    ..Event::default()
                }),
            )
            .await;
        });
    }
}

fn remember(
    tracked: &mut IndexMap<Signature, Instant>,
    signature: Signature,
    now: Instant,
) -> bool {
    if tracked
        .get(&signature)
        .is_some_and(|seen| now.saturating_duration_since(*seen) < WINDOW)
    {
        return false;
    }
    if tracked.len() >= MAX_SIGNATURES {
        tracked.retain(|_, seen| now.saturating_duration_since(*seen) < WINDOW);
        if tracked.len() >= MAX_SIGNATURES {
            tracked.shift_remove_index(0);
        }
    }
    tracked.insert(signature, now);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bond_failure_throttle_reopens_each_class_at_its_own_deadline() {
        let now = Instant::now();
        let mut tracked = IndexMap::new();
        let send = ("rust-email", "send", "Unavailable");
        let retry = ("rust-email", "retry", "Unavailable");
        assert!(remember(&mut tracked, send, now));
        assert!(remember(&mut tracked, retry, now + Duration::from_secs(1)));
        assert!(!remember(
            &mut tracked,
            send,
            now + WINDOW - Duration::from_millis(1)
        ));
        assert!(remember(&mut tracked, send, now + WINDOW));
        assert!(!remember(&mut tracked, retry, now + WINDOW));
    }
}
