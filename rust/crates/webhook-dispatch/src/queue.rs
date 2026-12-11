use std::{
    cmp::Reverse,
    collections::VecDeque,
    num::NonZeroUsize,
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use http::HeaderValue;
use molecule_api::webhook::{
    Delivery, DeliveryResult, Page, Registration, RegistrationOptions, WebhookError,
    WebhookProvider,
};
use serde_json::Value;
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    time::sleep,
};
use uuid::Uuid;

use super::{Attempt, Endpoint, Http, Options, Payload, WireOutcome, header_event};

/// Lifecycle state of a queued webhook delivery job.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum JobStatus {
    Pending,
    Processing,
    Completed,
    Failed,
}

impl JobStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Processing => "processing",
            Self::Completed => "completed",
            Self::Failed => "failed",
        }
    }
}

impl std::fmt::Display for JobStatus {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

pub struct QueueOptions {
    pub base_delay: Duration,
    pub max_delay: Duration,
    pub max_jobs: NonZeroUsize,
}

impl Default for QueueOptions {
    fn default() -> Self {
        Self {
            base_delay: Duration::from_secs(1),
            max_delay: Duration::from_secs(60),
            max_jobs: NonZeroUsize::new(4096).unwrap(),
        }
    }
}

pub struct Queue {
    http: Arc<Http>,
    pending: Arc<Semaphore>,
    workers: Arc<Semaphore>,
    ready: Arc<Mutex<VecDeque<PendingJob>>>,
    options: QueueOptions,
}

struct PendingJob {
    job: Job,
    _capacity: OwnedSemaphorePermit,
}

impl Queue {
    pub fn new(http: Options, queue: QueueOptions) -> Result<Self, WebhookError> {
        if queue.max_jobs.get() > Semaphore::MAX_PERMITS {
            return Err(WebhookError::InvalidInput);
        }
        let workers = usize::from(http.max_concurrent.get());
        Ok(Self {
            http: Arc::new(Http::new(http)?),
            pending: Arc::new(Semaphore::new(queue.max_jobs.get())),
            workers: Arc::new(Semaphore::new(workers)),
            ready: Arc::new(Mutex::new(VecDeque::new())),
            options: queue,
        })
    }

    /// Default HTTP transport options tuned for queued webhook delivery (`retries: 5`, `max_concurrent: 10`).
    pub fn default_options() -> Options {
        Options {
            retries: 5,
            max_concurrent: std::num::NonZeroU16::new(10).unwrap(),
            ..Options::default()
        }
    }

    pub fn standard() -> Result<Self, WebhookError> {
        Self::new(Self::default_options(), QueueOptions::default())
    }

    fn permit(&self) -> Result<OwnedSemaphorePermit, WebhookError> {
        self.pending
            .clone()
            .try_acquire_owned()
            .map_err(|_| WebhookError::Unavailable)
    }

    fn enqueue(
        &self,
        endpoint: Arc<Endpoint>,
        event: Arc<str>,
        event_header: HeaderValue,
        payload: Arc<Payload>,
        original_id: Option<Arc<str>>,
        permit: OwnedSemaphorePermit,
    ) -> DeliveryResult {
        let id = Uuid::new_v4().to_string();
        let stable_id = original_id.unwrap_or_else(|| Arc::from(id.as_str()));
        let acceptance = DeliveryResult {
            webhook_id: endpoint.id.clone(),
            delivery_id: id.clone(),
            status: 202,
            success: true,
            duration: 0,
        };
        let job = Job {
            endpoint,
            event,
            event_header,
            payload,
            stable_id,
            id,
            created_at: Utc::now(),
        };
        let mut pending = self.ready.lock().expect("webhook queue lock poisoned");
        pending.push_back(PendingJob {
            job,
            _capacity: permit,
        });
        if let Ok(worker) = self.workers.clone().try_acquire_owned() {
            let ready = self.ready.clone();
            let base_delay = self.options.base_delay;
            let max_delay = self.options.max_delay;
            let http = self.http.clone();
            tokio::spawn(async move {
                loop {
                    let pending = {
                        let mut ready = ready.lock().expect("webhook queue lock poisoned");
                        let Some(pending) = ready.pop_front() else {
                            // Releasing this while holding the queue lock prevents a newly
                            // enqueued job from missing the last worker's departure.
                            drop(worker);
                            return;
                        };
                        pending
                    };
                    pending.job.run(&http, base_delay, max_delay).await;
                }
            });
        }
        acceptance
    }
}

#[async_trait]
impl WebhookProvider for Queue {
    async fn register(
        &self,
        url: &str,
        events: Vec<String>,
        options: RegistrationOptions,
    ) -> Result<Registration, WebhookError> {
        self.http.register(url, events, options).await
    }

    async fn unregister(&self, id: &str) -> Result<(), WebhookError> {
        self.http.unregister(id).await
    }

    async fn dispatch(
        &self,
        event: &str,
        payload: &Value,
    ) -> Result<Vec<DeliveryResult>, WebhookError> {
        let event_header = header_event(event)?;
        let targets = self.http.matching(event);
        if targets.is_empty() {
            return Ok(Vec::new());
        }
        let payload = Payload::new(payload)?;
        let permits = targets
            .iter()
            .map(|_| self.permit())
            .collect::<Result<Vec<_>, _>>()?;
        let event: Arc<str> = Arc::from(event);
        Ok(targets
            .into_iter()
            .zip(permits)
            .map(|(endpoint, permit)| {
                self.enqueue(
                    endpoint,
                    event.clone(),
                    event_header.clone(),
                    payload.clone(),
                    None,
                    permit,
                )
            })
            .collect())
    }

    async fn list(&self) -> Result<Vec<Registration>, WebhookError> {
        self.http.list().await
    }

    async fn delivery_log(&self, id: &str, page: Page) -> Result<Vec<Delivery>, WebhookError> {
        let state = self.http.state.read().expect("webhook state lock poisoned");
        let mut entries = state
            .attempts
            .values()
            .filter(|attempt| attempt.result.webhook_id == id)
            .collect::<Vec<_>>();
        entries.sort_by_key(|attempt| Reverse(attempt.created_at.timestamp_millis()));
        Ok(entries
            .into_iter()
            .skip(page.offset.unwrap_or(0) as usize)
            .take(page.limit.unwrap_or(50) as usize)
            .map(|attempt| attempt.report())
            .collect())
    }

    async fn retry(&self, id: &str) -> Result<DeliveryResult, WebhookError> {
        let (attempt, endpoint) = self.http.attempt(id)?;
        let permit = self.permit()?;
        let event: Arc<str> = Arc::from(attempt.event.as_str());
        Ok(self.enqueue(
            endpoint,
            event,
            header_event(&attempt.event)?,
            attempt.payload.clone(),
            Some(attempt.stable_id.clone()),
            permit,
        ))
    }
}

struct Job {
    endpoint: Arc<Endpoint>,
    event: Arc<str>,
    event_header: HeaderValue,
    payload: Arc<Payload>,
    stable_id: Arc<str>,
    id: String,
    created_at: DateTime<Utc>,
}

impl Job {
    async fn run(self, http: &Http, base_delay: Duration, cap: Duration) {
        let mut delay = base_delay.min(cap);
        let mut outcome = WireOutcome::default();
        for attempt in 0..=self.endpoint.retries {
            let still_registered = http
                .state
                .read()
                .expect("webhook state lock poisoned")
                .registered
                .contains_key(&self.endpoint.id);
            if !still_registered {
                outcome = WireOutcome::default();
                break;
            }
            outcome = http
                .transmit(
                    &self.endpoint,
                    self.event_header.clone(),
                    &self.payload,
                    &self.stable_id,
                )
                .await
                .unwrap_or_default();
            if outcome.is_success() || attempt == self.endpoint.retries {
                break;
            }
            sleep(delay).await;
            delay = delay.saturating_mul(2).min(cap);
        }
        http.record(Attempt {
            result: outcome.report(&self.endpoint, self.id),
            event: self.event.to_string(),
            payload: self.payload,
            stable_id: self.stable_id,
            created_at: self.created_at,
        });
    }
}
