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

use crate::analytics::{ANALYTICS, Event};
use crate::bond::{MissingBond, Registry};
use crate::logger::{Entry, Level, Log};

use super::response_completion::observe;

/// Request analytics configuration with a bounded background delivery queue.
pub struct RequestAnalytics {
    records: mpsc::Sender<Event>,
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
        let (records, mut receiver) = mpsc::channel(capacity.get());
        let worker_log = log.clone();
        let handle = tokio::spawn(async move {
            while let Some(event) = receiver.recv().await {
                if provider.track(event).await.is_err() {
                    debug(&worker_log, "api.request analytics track failed");
                }
            }
            if provider.flush().await.is_err() {
                debug(&worker_log, "api.request analytics flush failed");
            }
        });
        Ok((
            Self {
                records,
                log,
                exclude_paths: BTreeSet::from(["/health".to_owned()]),
            },
            handle,
        ))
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
        let event = Event {
            name: "api.request".to_owned(),
            properties: Some(record.fields()),
            ..Event::default()
        };
        if settings.records.try_send(event).is_err() {
            debug(&settings.log, "api.request analytics queue unavailable");
        }
    })
    .await
}

fn debug(log: &Log, message: &str) {
    log.emit(Entry {
        level: Level::Debug,
        message,
        fields: &Map::new(),
    });
}
