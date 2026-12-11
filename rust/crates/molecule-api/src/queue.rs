//! Queue provider, delivery receipt, and safe acknowledgment contracts.

use std::collections::BTreeMap;
use std::fmt;
use std::future::Future;
use std::num::NonZeroU32;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use futures_util::{StreamExt, stream::FuturesUnordered};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};
use crate::i18n::{TranslateOptions, translate};

/// The core queue category.
pub const QUEUE: Category<dyn QueueProvider> = Category::new("queue");

/// Send, receive, and subscribe through the queue provider in one application.
pub struct QueueClient<'a>(&'a Registry);

impl<'a> QueueClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(QUEUE);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn QueueProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(QUEUE, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(QUEUE)
    }

    pub fn provider(&self) -> Result<Arc<dyn QueueProvider>, QueueClientError> {
        self.0
            .require(QUEUE)
            .map_err(|source| QueueClientError::MissingProvider {
                message: translate(
                    self.0,
                    "queue.error.noProvider",
                    None,
                    TranslateOptions {
                        default_value: Some(
                            "Queue provider not configured. Call setProvider() first.",
                        ),
                        ..TranslateOptions::default()
                    },
                ),
                source,
            })
    }

    pub async fn queue(&self, name: QueueName) -> Result<Arc<dyn Queue>, QueueClientError> {
        Ok(self.provider()?.queue(name).await?)
    }

    pub async fn create_queue(
        &self,
        name: QueueName,
        options: CreateOptions,
    ) -> Result<Arc<dyn Queue>, QueueClientError> {
        Ok(self.provider()?.create_queue(name, options).await?)
    }

    pub async fn delete_queue(&self, name: QueueName) -> Result<(), QueueClientError> {
        Ok(self.provider()?.delete_queue(name).await?)
    }

    pub async fn list_queues(&self) -> Result<Vec<QueueName>, QueueClientError> {
        Ok(self.provider()?.list_queues().await?)
    }

    pub async fn ping(&self) -> Result<(), QueueClientError> {
        Ok(self.provider()?.ping().await?)
    }

    pub async fn close(&self) -> Result<(), QueueClientError> {
        Ok(self.provider()?.close().await?)
    }

    pub async fn send(
        &self,
        name: QueueName,
        message: Message,
    ) -> Result<String, QueueClientError> {
        Ok(self.queue(name).await?.send(message).await?)
    }

    pub async fn receive(
        &self,
        name: QueueName,
        options: ReceiveOptions,
    ) -> Result<Vec<Delivery>, QueueClientError> {
        Ok(self.queue(name).await?.receive(options).await?)
    }

    pub async fn subscribe(
        &self,
        name: QueueName,
        options: ReceiveOptions,
        handler: impl for<'b> Fn(&'b Delivery) -> QueueFuture<'b, ()> + Send + Sync + 'static,
    ) -> Result<Subscription, QueueClientError> {
        Ok(subscribe(self.queue(name).await?, options, handler))
    }

    pub async fn subscribe_with_config(
        &self,
        name: QueueName,
        options: ReceiveOptions,
        config: SubscribeConfig,
        handler: impl for<'b> Fn(&'b Delivery) -> QueueFuture<'b, ()> + Send + Sync + 'static,
    ) -> Result<Subscription, QueueClientError> {
        Ok(subscribe_with_config(
            self.queue(name).await?,
            options,
            config,
            handler,
        ))
    }
}

#[derive(Debug)]
pub enum QueueClientError {
    MissingProvider {
        message: String,
        source: MissingBond,
    },
    Queue(QueueError),
}

impl From<QueueError> for QueueClientError {
    fn from(error: QueueError) -> Self {
        Self::Queue(error)
    }
}

impl fmt::Display for QueueClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider { message, .. } => formatter.write_str(message),
            Self::Queue(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for QueueClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MissingProvider { source, .. } => Some(source),
            Self::Queue(error) => Some(error),
        }
    }
}

/// A queue name validated before handing it to a broker.
#[derive(Clone, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(try_from = "String")]
pub struct QueueName(String);

impl QueueName {
    pub fn new(name: impl Into<String>) -> Result<Self, QueueError> {
        let name = name.into();
        if name.is_empty() || name.len() > 255 || name.chars().any(char::is_control) {
            return Err(QueueError::InvalidName);
        }
        Ok(Self(name))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for QueueName {
    type Error = QueueError;

    fn try_from(name: String) -> Result<Self, Self::Error> {
        Self::new(name)
    }
}

/// Provider-independent scalar message metadata.
#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Attribute {
    Text(String),
    Number(serde_json::Number),
    Boolean(bool),
}

/// A message to be sent to a named queue.
#[derive(Clone)]
pub struct Message {
    pub id: Option<String>,
    pub body: Value,
    pub delay: Duration,
    pub attributes: BTreeMap<String, Attribute>,
    pub group_id: Option<String>,
    pub deduplication_id: Option<String>,
}

impl Message {
    pub fn new(body: Value) -> Self {
        Self {
            id: None,
            body,
            delay: Duration::ZERO,
            attributes: BTreeMap::new(),
            group_id: None,
            deduplication_id: None,
        }
    }
}

/// A receive operation's batch, lease and long-poll settings.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReceiveOptions {
    pub max_messages: usize,
    pub visibility_timeout: Option<Duration>,
    pub wait: Duration,
}

impl Default for ReceiveOptions {
    fn default() -> Self {
        Self {
            max_messages: 10,
            visibility_timeout: None,
            wait: Duration::ZERO,
        }
    }
}

/// Polling and error-backoff defaults for queue subscriptions.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SubscribeConfig {
    /// Long-poll wait applied when `ReceiveOptions::wait` is zero.
    pub default_wait: Duration,
    /// Delay before polling again when a receive returns no messages.
    pub empty_poll_delay: Duration,
    /// Delay before retrying after a transient receive error.
    pub error_backoff: Duration,
}

impl Default for SubscribeConfig {
    fn default() -> Self {
        Self {
            default_wait: Duration::from_secs(1),
            empty_poll_delay: Duration::from_millis(25),
            error_backoff: Duration::from_secs(1),
        }
    }
}

/// Optional queue provisioning settings. Providers reject options they cannot apply.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fifo: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visibility_timeout: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_retention_seconds: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_message_size: Option<NonZeroU32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dead_letter_queue: Option<DeadLetterQueue>,
}

/// Queue receiving the broker's exhausted deliveries.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeadLetterQueue {
    pub name: QueueName,
    pub max_receive_count: NonZeroU32,
}

/// Safe delivery errors that exclude queue payloads and broker credentials.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum QueueError {
    InvalidName,
    InvalidMessage,
    UnsupportedOption,
    Unavailable,
    Closed,
    InvalidReceipt,
}

impl fmt::Display for QueueError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidName => "invalid queue name",
            Self::InvalidMessage => "invalid queue message",
            Self::UnsupportedOption => "queue option is unavailable for this provider",
            Self::Unavailable => "queue backend unavailable",
            Self::Closed => "queue is closed",
            Self::InvalidReceipt => "queue delivery receipt is no longer active",
        })
    }
}

impl std::error::Error for QueueError {}

pub type QueueFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, QueueError>> + Send + 'a>>;

/// A delivery can be accepted, requeued or rejected to the broker's dead-letter policy.
#[derive(Clone, Copy)]
pub enum Disposition {
    Ack,
    Retry,
    Reject,
}

/// Provider-owned acknowledgement. The caller consumes a receipt exactly once.
pub trait Receipt: Send + Sync {
    fn complete(self: Box<Self>, disposition: Disposition) -> QueueFuture<'static, ()>;

    /// Settle an uncaught subscriber failure using the owning provider's retry policy.
    fn handler_failed(self: Box<Self>, receive_count: Option<u32>) -> QueueFuture<'static, ()> {
        let disposition = if receive_count.unwrap_or(1) < 2 {
            Disposition::Retry
        } else {
            Disposition::Reject
        };
        self.complete(disposition)
    }
}

/// A message and its one-use acknowledgement handle.
pub struct Delivery {
    pub id: String,
    pub body: Value,
    pub attributes: BTreeMap<String, Attribute>,
    pub receive_count: Option<u32>,
    pub sent_at: Option<SystemTime>,
    receipt: Box<dyn Receipt>,
}

impl Delivery {
    pub fn new(
        message: Message,
        id: String,
        receive_count: Option<u32>,
        sent_at: Option<SystemTime>,
        receipt: Box<dyn Receipt>,
    ) -> Self {
        Self {
            id,
            body: message.body,
            attributes: message.attributes,
            receive_count,
            sent_at,
            receipt,
        }
    }

    /// Confirm processing and remove this delivery from the queue.
    pub fn ack(self) -> QueueFuture<'static, ()> {
        self.receipt.complete(Disposition::Ack)
    }

    /// Release this delivery for another attempt.
    pub fn nack(self) -> QueueFuture<'static, ()> {
        self.receipt.complete(Disposition::Retry)
    }

    /// Reject a delivery without returning it to the active queue.
    pub fn reject(self) -> QueueFuture<'static, ()> {
        self.receipt.complete(Disposition::Reject)
    }

    fn handler_failed(self) -> QueueFuture<'static, ()> {
        self.receipt.handler_failed(self.receive_count)
    }
}

/// A swappable handle for a named queue.
pub trait Queue: Send + Sync {
    fn name(&self) -> &QueueName;
    fn send(&self, message: Message) -> QueueFuture<'_, String>;
    fn receive(&self, options: ReceiveOptions) -> QueueFuture<'_, Vec<Delivery>>;
    fn size(&self) -> QueueFuture<'_, usize>;
    fn purge(&self) -> QueueFuture<'_, ()>;

    fn send_batch(&self, messages: Vec<Message>) -> QueueFuture<'_, Vec<String>> {
        Box::pin(async move {
            let mut ids = Vec::with_capacity(messages.len());
            for message in messages {
                ids.push(self.send(message).await?);
            }
            Ok(ids)
        })
    }
}

/// A provider that can lease queue handles and report a broker round trip.
pub trait QueueProvider: Send + Sync {
    fn queue(&self, name: QueueName) -> QueueFuture<'_, Arc<dyn Queue>>;
    fn create_queue(
        &self,
        name: QueueName,
        options: CreateOptions,
    ) -> QueueFuture<'_, Arc<dyn Queue>> {
        if options == CreateOptions::default() {
            self.queue(name)
        } else {
            Box::pin(async { Err(QueueError::UnsupportedOption) })
        }
    }
    fn list_queues(&self) -> QueueFuture<'_, Vec<QueueName>> {
        Box::pin(async { Err(QueueError::UnsupportedOption) })
    }
    fn delete_queue(&self, _name: QueueName) -> QueueFuture<'_, ()> {
        Box::pin(async { Err(QueueError::UnsupportedOption) })
    }
    fn ping(&self) -> QueueFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
    fn close(&self) -> QueueFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

/// A task receiving and settling deliveries until stopped or the queue closes.
pub struct Subscription(tokio::task::JoinHandle<()>);

impl Subscription {
    pub async fn unsubscribe(mut self) {
        self.0.abort();
        let _joined = (&mut self.0).await;
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Handle up to `options.max_messages` deliveries concurrently, acknowledging
/// successful handlers and leaving retry limits to the active queue.
pub fn subscribe(
    queue: Arc<dyn Queue>,
    options: ReceiveOptions,
    handler: impl for<'a> Fn(&'a Delivery) -> QueueFuture<'a, ()> + Send + Sync + 'static,
) -> Subscription {
    subscribe_with_config(queue, options, SubscribeConfig::default(), handler)
}

/// Handle up to `options.max_messages` deliveries concurrently using explicit long-poll
/// and backoff settings.
pub fn subscribe_with_config(
    queue: Arc<dyn Queue>,
    mut options: ReceiveOptions,
    config: SubscribeConfig,
    handler: impl for<'a> Fn(&'a Delivery) -> QueueFuture<'a, ()> + Send + Sync + 'static,
) -> Subscription {
    if options.wait.is_zero() {
        options.wait = config.default_wait;
    }
    let task = tokio::spawn(async move {
        if options.max_messages == 0 {
            return;
        }
        let queue = queue.as_ref();
        let handler = &handler;
        let mut in_flight = FuturesUnordered::new();
        let mut receiving: Option<QueueFuture<'_, Vec<Delivery>>> = None;
        let mut retry_delay = Duration::ZERO;
        let mut closed = false;
        loop {
            if closed && in_flight.is_empty() {
                return;
            }
            let available = options.max_messages.saturating_sub(in_flight.len());
            if !closed && available > 0 && receiving.is_none() {
                let receive_options = ReceiveOptions {
                    max_messages: available,
                    ..options
                };
                // Keep the receive alive across handler completions. Cancelling a
                // broker request after it acquired leases may strand those deliveries.
                receiving = Some(Box::pin(async move {
                    if !retry_delay.is_zero() {
                        tokio::time::sleep(retry_delay).await;
                    }
                    queue.receive(receive_options).await
                }));
            }
            tokio::select! {
                Some(result) = in_flight.next(), if !in_flight.is_empty() => {
                    if matches!(result, Err(QueueError::Closed)) {
                        closed = true;
                        receiving = None;
                    }
                }
                received = async { receiving.as_mut().expect("receive is active").await }, if receiving.is_some() => {
                    receiving = None;
                    retry_delay = match received {
                        Ok(deliveries) if deliveries.is_empty() => config.empty_poll_delay,
                        Ok(deliveries) => {
                            for delivery in deliveries {
                                in_flight.push(async move {
                                    if handler(&delivery).await.is_ok() {
                                        delivery.ack().await
                                    } else {
                                        delivery.handler_failed().await
                                    }
                                });
                            }
                            Duration::ZERO
                        }
                        Err(QueueError::Closed) => {
                            closed = true;
                            Duration::ZERO
                        }
                        Err(_) => config.error_backoff,
                    };
                }
            }
        }
    });
    Subscription(task)
}
