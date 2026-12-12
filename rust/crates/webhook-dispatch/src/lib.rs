//! Outbound webhook delivery and stable retry identities.

mod network;
mod queue;

use std::{
    num::{NonZeroU16, NonZeroUsize},
    sync::{Arc, RwLock},
    time::{Duration, Instant},
};

use async_trait::async_trait;
use bytes::Bytes;
use chrono::{DateTime, Utc};
use futures_util::future::join_all;
use http::{HeaderMap, HeaderName, HeaderValue, header::CONTENT_TYPE};
use indexmap::IndexMap;
use molecule_api::{
    secrets::SecretValue,
    webhook::{
        Delivery, DeliveryResult, Page, Registration, RegistrationOptions, WebhookError,
        WebhookProvider,
    },
};
use reqwest::{Client, Url};
use ring::hmac;
use serde_json::Value;
use tokio::{sync::Semaphore, time::sleep};
use uuid::Uuid;

pub use molecule_api_http::outbound::{is_private_host, is_public_address};
pub use network::Destinations;
pub use queue::{JobStatus, Queue, QueueOptions};

const WEBHOOK_EVENT: HeaderName = HeaderName::from_static("x-webhook-event");
const WEBHOOK_DELIVERY: HeaderName = HeaderName::from_static("x-webhook-delivery-id");
const MAX_PAYLOAD_BYTES: usize = 1024 * 1024;
const MAX_RETRIES: u16 = 32;

pub struct Options {
    pub timeout: Duration,
    pub retries: u16,
    pub retry_delay: Duration,
    pub signature_header: HeaderName,
    pub max_attempt_records: NonZeroUsize,
    pub max_concurrent: NonZeroU16,
    pub destinations: Destinations,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            timeout: Duration::from_secs(30),
            retries: 3,
            retry_delay: Duration::from_secs(1),
            signature_header: HeaderName::from_static("x-webhook-signature"),
            max_attempt_records: NonZeroUsize::new(4096).unwrap(),
            max_concurrent: NonZeroU16::new(16).unwrap(),
            destinations: Destinations::Public,
        }
    }
}

pub struct Http {
    client: Client,
    options: Options,
    state: RwLock<State>,
    concurrent: Semaphore,
}

#[derive(Default)]
struct State {
    registered: IndexMap<String, Arc<Endpoint>>,
    attempts: IndexMap<String, Arc<Attempt>>,
}

struct Endpoint {
    id: String,
    url: Url,
    raw_url: String,
    events: Vec<String>,
    secret: SecretValue,
    retries: u16,
    headers: HeaderMap,
    created_at: chrono::DateTime<Utc>,
}

impl Endpoint {
    fn public(&self) -> Registration {
        Registration {
            id: self.id.clone(),
            url: self.raw_url.clone(),
            events: self.events.clone(),
            secret: self.secret.expose().to_owned(),
            active: true,
            created_at: self.created_at,
        }
    }
}

struct Attempt {
    result: DeliveryResult,
    event: String,
    payload: Arc<Payload>,
    stable_id: Arc<str>,
    created_at: DateTime<Utc>,
}

impl Attempt {
    fn report(&self) -> Delivery {
        Delivery {
            id: self.result.delivery_id.clone(),
            webhook_id: self.result.webhook_id.clone(),
            event: self.event.clone(),
            payload: self.payload.value.clone(),
            status: self.result.status,
            success: self.result.success,
            duration: self.result.duration,
            created_at: self.created_at,
        }
    }
}

struct Payload {
    value: Value,
    bytes: Bytes,
}

impl Payload {
    fn new(value: &Value) -> Result<Arc<Self>, WebhookError> {
        let bytes = serde_json::to_vec(value).map_err(|_| WebhookError::InvalidInput)?;
        if bytes.len() > MAX_PAYLOAD_BYTES {
            return Err(WebhookError::InvalidInput);
        }
        Ok(Arc::new(Self {
            value: value.clone(),
            bytes: bytes.into(),
        }))
    }
}

impl Http {
    pub fn new(options: Options) -> Result<Self, WebhookError> {
        if options.timeout.is_zero()
            || options.retries > MAX_RETRIES
            || reserved(&options.signature_header)
        {
            return Err(WebhookError::InvalidInput);
        }
        let client = options.destinations.client(options.timeout)?;
        Ok(Self {
            client,
            concurrent: Semaphore::new(usize::from(options.max_concurrent.get())),
            options,
            state: RwLock::new(State::default()),
        })
    }

    async fn transmit(
        &self,
        endpoint: &Endpoint,
        event_header: HeaderValue,
        payload: &Payload,
        stable_id: &str,
    ) -> Result<WireOutcome, WebhookError> {
        let _permit = self
            .concurrent
            .acquire()
            .await
            .map_err(|_| WebhookError::Unavailable)?;
        let mut headers = endpoint.headers.clone();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(WEBHOOK_EVENT, event_header);
        headers.insert(
            WEBHOOK_DELIVERY,
            HeaderValue::from_str(stable_id).map_err(|_| WebhookError::InvalidInput)?,
        );
        let key = hmac::Key::new(hmac::HMAC_SHA256, endpoint.secret.expose().as_bytes());
        let signed = hmac::sign(&key, &payload.bytes);
        let mut signed = HeaderValue::from_str(&hex::encode(signed.as_ref()))
            .map_err(|_| WebhookError::InvalidInput)?;
        signed.set_sensitive(true);
        headers.insert(self.options.signature_header.clone(), signed);
        let start = Instant::now();
        let status = self
            .client
            .post(endpoint.url.clone())
            .headers(headers)
            .body(payload.bytes.clone())
            .send()
            .await
            .map_or(0, |res| res.status().as_u16());
        let duration = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
        Ok(WireOutcome { status, duration })
    }

    fn record(&self, attempt: Attempt) -> DeliveryResult {
        let result = attempt.result.clone();
        let mut state = self.state.write().expect("webhook state lock poisoned");
        state
            .attempts
            .insert(result.delivery_id.clone(), Arc::new(attempt));
        if state.attempts.len() > self.options.max_attempt_records.get() {
            state.attempts.shift_remove_index(0);
        }
        result
    }

    async fn deliver(
        &self,
        endpoint: &Endpoint,
        event: &str,
        event_header: HeaderValue,
        payload: Arc<Payload>,
        stable_id: Arc<str>,
    ) -> Result<DeliveryResult, WebhookError> {
        let outcome = self
            .transmit(endpoint, event_header, &payload, &stable_id)
            .await?;
        Ok(self.record(Attempt {
            result: outcome.report(endpoint, Uuid::new_v4().to_string()),
            event: event.to_owned(),
            payload,
            stable_id,
            created_at: Utc::now(),
        }))
    }

    fn matching(&self, event: &str) -> Vec<Arc<Endpoint>> {
        self.state
            .read()
            .expect("webhook state lock poisoned")
            .registered
            .values()
            .filter(|entry| entry.events.iter().any(|name| name == event))
            .cloned()
            .collect()
    }

    fn attempt(&self, id: &str) -> Result<(Arc<Attempt>, Arc<Endpoint>), WebhookError> {
        let state = self.state.read().expect("webhook state lock poisoned");
        let attempt = state
            .attempts
            .get(id)
            .cloned()
            .ok_or(WebhookError::MissingDelivery)?;
        let endpoint = state
            .registered
            .get(&attempt.result.webhook_id)
            .cloned()
            .ok_or(WebhookError::InvalidInput)?;
        Ok((attempt, endpoint))
    }

    async fn deliver_with_retries(
        &self,
        endpoint: &Endpoint,
        event: &str,
        event_header: HeaderValue,
        payload: &Arc<Payload>,
    ) -> Result<DeliveryResult, WebhookError> {
        let stable_id: Arc<str> = Uuid::new_v4().to_string().into();
        let mut report = self
            .deliver(
                endpoint,
                event,
                event_header.clone(),
                payload.clone(),
                stable_id.clone(),
            )
            .await?;
        for _ in 0..endpoint.retries {
            if report.success {
                break;
            }
            sleep(self.options.retry_delay).await;
            report = self
                .deliver(
                    endpoint,
                    event,
                    event_header.clone(),
                    payload.clone(),
                    stable_id.clone(),
                )
                .await?;
        }
        Ok(report)
    }
}

#[async_trait]
impl WebhookProvider for Http {
    async fn register(
        &self,
        url: &str,
        events: Vec<String>,
        options: RegistrationOptions,
    ) -> Result<Registration, WebhookError> {
        let raw_url = url.to_owned();
        let url = self.options.destinations.endpoint(url)?;
        let retries = options.retry_count.unwrap_or(self.options.retries);
        if retries > MAX_RETRIES || events.iter().any(|event| header_event(event).is_err()) {
            return Err(WebhookError::InvalidInput);
        }
        let mut headers = HeaderMap::new();
        for (name, value) in options.headers {
            let name =
                HeaderName::from_bytes(name.as_bytes()).map_err(|_| WebhookError::InvalidInput)?;
            if reserved(&name) || name == self.options.signature_header {
                return Err(WebhookError::InvalidInput);
            }
            let mut value =
                HeaderValue::from_str(&value).map_err(|_| WebhookError::InvalidInput)?;
            value.set_sensitive(true);
            headers.insert(name, value);
        }
        let secret = options.secret.unwrap_or_else(|| Uuid::new_v4().to_string());
        if secret.is_empty() {
            return Err(WebhookError::InvalidInput);
        }
        let endpoint = Arc::new(Endpoint {
            id: Uuid::new_v4().to_string(),
            url,
            raw_url,
            events,
            secret: SecretValue::new(secret),
            retries,
            headers,
            created_at: Utc::now(),
        });
        let answer = endpoint.public();
        self.state
            .write()
            .expect("webhook state lock poisoned")
            .registered
            .insert(endpoint.id.clone(), endpoint);
        Ok(answer)
    }

    async fn unregister(&self, webhook_id: &str) -> Result<(), WebhookError> {
        self.state
            .write()
            .expect("webhook state lock poisoned")
            .registered
            .shift_remove(webhook_id)
            .map(|_| ())
            .ok_or(WebhookError::InvalidInput)
    }

    async fn dispatch(
        &self,
        event: &str,
        payload: &Value,
    ) -> Result<Vec<DeliveryResult>, WebhookError> {
        let event_header = header_event(event)?;
        let matching = self.matching(event);
        if matching.is_empty() {
            return Ok(Vec::new());
        }
        let payload = Payload::new(payload)?;
        join_all(
            matching.iter().map(|entry| {
                self.deliver_with_retries(entry, event, event_header.clone(), &payload)
            }),
        )
        .await
        .into_iter()
        .collect()
    }

    async fn list(&self) -> Result<Vec<Registration>, WebhookError> {
        Ok(self
            .state
            .read()
            .expect("webhook state lock poisoned")
            .registered
            .values()
            .map(|row| row.public())
            .collect())
    }

    async fn delivery_log(
        &self,
        webhook_id: &str,
        page: Page,
    ) -> Result<Vec<Delivery>, WebhookError> {
        let state = self.state.read().expect("webhook state lock poisoned");
        let mut entries = state
            .attempts
            .values()
            .rev()
            .filter(|attempt| attempt.result.webhook_id == webhook_id)
            .collect::<Vec<_>>();
        entries.sort_by_key(|attempt| std::cmp::Reverse(attempt.created_at));
        Ok(entries
            .into_iter()
            .skip(page.offset.unwrap_or(0) as usize)
            .take(page.limit.unwrap_or(50) as usize)
            .map(|attempt| attempt.report())
            .collect())
    }

    async fn retry(&self, delivery_id: &str) -> Result<DeliveryResult, WebhookError> {
        let (attempt, endpoint) = self.attempt(delivery_id)?;
        let event = &attempt.event;
        self.deliver(
            &endpoint,
            event,
            header_event(event)?,
            attempt.payload.clone(),
            attempt.stable_id.clone(),
        )
        .await
    }
}

#[derive(Default)]
struct WireOutcome {
    status: u16,
    duration: u64,
}

impl WireOutcome {
    fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }

    fn report(&self, endpoint: &Endpoint, id: String) -> DeliveryResult {
        DeliveryResult {
            webhook_id: endpoint.id.clone(),
            delivery_id: id,
            status: self.status,
            success: self.is_success(),
            duration: self.duration,
        }
    }
}

fn reserved(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "host"
            | "connection"
            | "content-length"
            | "transfer-encoding"
            | "content-type"
            | "x-webhook-event"
            | "x-webhook-delivery-id"
    )
}

fn header_event(event: &str) -> Result<HeaderValue, WebhookError> {
    if event.is_empty() || event.len() > 256 {
        return Err(WebhookError::InvalidInput);
    }
    HeaderValue::from_str(event).map_err(|_| WebhookError::InvalidInput)
}
