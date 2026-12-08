//! Best-effort analytics for completed API responses.

use std::collections::BTreeSet;
use std::num::NonZeroUsize;
use std::sync::Arc;

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use serde_json::Map;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::analytics::{ANALYTICS, Analytics, Event};
use crate::bond::{MissingBond, Registry};
use crate::logger::{Entry, Level, Log};

use super::response_completion::observe;

type ProviderLookup = dyn Fn() -> Option<Arc<dyn Analytics>> + Send + Sync;

struct PendingEvent {
    provider: Arc<dyn Analytics>,
    event: Event,
}

/// Request analytics configuration with a bounded background delivery queue.
pub struct RequestAnalytics {
    records: mpsc::Sender<PendingEvent>,
    provider: Arc<ProviderLookup>,
    log: Arc<Log>,
    pub exclude_paths: BTreeSet<String>,
}

impl RequestAnalytics {
    /// Resolve the analytics provider and start the background event worker.
    /// The worker drains and exits when all middleware handles have been dropped.
    pub fn start(
        registry: &Registry,
        log: Arc<Log>,
        capacity: NonZeroUsize,
    ) -> Result<(Self, JoinHandle<()>), MissingBond> {
        let provider = registry.require(ANALYTICS)?;
        Ok(Self::with_provider(
            move || Some(provider.clone()),
            log,
            capacity,
        ))
    }

    /// Track through the current application bond, with a no-op while no provider is configured.
    pub fn from_registry(
        registry: Arc<Registry>,
        log: Arc<Log>,
        capacity: NonZeroUsize,
    ) -> (Self, JoinHandle<()>) {
        Self::with_provider(move || registry.get(ANALYTICS), log, capacity)
    }

    fn with_provider(
        provider: impl Fn() -> Option<Arc<dyn Analytics>> + Send + Sync + 'static,
        log: Arc<Log>,
        capacity: NonZeroUsize,
    ) -> (Self, JoinHandle<()>) {
        let (records, mut receiver) = mpsc::channel::<PendingEvent>(capacity.get());
        let worker_log = log.clone();
        let mut last_provider = provider();
        let handle = tokio::spawn(async move {
            while let Some(PendingEvent { provider, event }) = receiver.recv().await {
                if let Some(previous) = last_provider
                    .take()
                    .filter(|previous| !Arc::ptr_eq(previous, &provider))
                {
                    flush(previous, &worker_log).await;
                }
                if provider.track(event).await.is_err() {
                    debug(&worker_log, "api.request analytics track failed");
                }
                last_provider = Some(provider);
            }
            if let Some(active) = last_provider {
                flush(active, &worker_log).await;
            }
        });
        (
            Self {
                records,
                provider: Arc::new(provider),
                log,
                exclude_paths: BTreeSet::from(["/health".to_owned()]),
            },
            handle,
        )
    }
}

/// Queue one anonymous request event after the response body has finished.
pub async fn track_request(
    State(settings): State<Arc<RequestAnalytics>>,
    request: Request,
    next: Next,
) -> Response {
    if settings.exclude_paths.contains(request.uri().path()) {
        return next.run(request).await;
    }
    observe(request, next, false, move |record, _| {
        let Some(provider) = (settings.provider)() else {
            return;
        };
        let event = Event {
            name: "api.request".to_owned(),
            properties: Some(record.fields()),
            ..Event::default()
        };
        if settings
            .records
            .try_send(PendingEvent { provider, event })
            .is_err()
        {
            debug(&settings.log, "api.request analytics queue unavailable");
        }
    })
    .await
}

async fn flush(provider: Arc<dyn Analytics>, log: &Log) {
    if provider.flush().await.is_err() {
        debug(log, "api.request analytics flush failed");
    }
}

fn debug(log: &Log, message: &str) {
    log.emit(Entry {
        level: Level::Debug,
        message,
        fields: &Map::new(),
    });
}
