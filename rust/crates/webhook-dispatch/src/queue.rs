use std::{num::NonZeroUsize, sync::Arc, time::Duration};

use async_trait::async_trait;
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

use super::{Endpoint, Http, Options, Payload, WireOutcome, header_event};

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
    options: QueueOptions,
}

impl Queue {
    pub fn new(http: Options, queue: QueueOptions) -> Result<Self, WebhookError> {
        if queue.max_jobs.get() > Semaphore::MAX_PERMITS {
            return Err(WebhookError::InvalidInput);
        }
        Ok(Self {
            http: Arc::new(Http::new(http)?),
            pending: Arc::new(Semaphore::new(queue.max_jobs.get())),
            options: queue,
        })
    }

    pub fn standard() -> Result<Self, WebhookError> {
        Self::new(
            Options {
                retries: 5,
                max_concurrent: std::num::NonZeroU16::new(10).unwrap(),
                ..Options::default()
            },
            QueueOptions::default(),
        )
    }

    fn permit(&self) -> Result<OwnedSemaphorePermit, WebhookError> {
        self.pending
            .clone()
            .try_acquire_owned()
            .map_err(|_| WebhookError::Unavailable)
    }

    fn spawn(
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
        let execution = Job {
            endpoint,
            event,
            event_header,
            payload,
            stable_id,
            id,
        };
        let base_delay = self.options.base_delay;
        let max_delay = self.options.max_delay;
        let http = self.http.clone();
        tokio::spawn(async move {
            let _permit = permit;
            execution.run(&http, base_delay, max_delay).await;
        });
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
                self.spawn(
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
        self.http.delivery_log(id, page).await
    }

    async fn retry(&self, id: &str) -> Result<DeliveryResult, WebhookError> {
        let (attempt, endpoint) = self.http.attempt(id)?;
        let permit = self.permit()?;
        let event: Arc<str> = Arc::from(attempt.event.as_str());
        Ok(self.spawn(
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
        http.record(
            &self.endpoint,
            &self.event,
            self.payload,
            self.stable_id,
            self.id,
            outcome,
        );
    }
}
