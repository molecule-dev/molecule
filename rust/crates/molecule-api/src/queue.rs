//! Queue provider, delivery receipt, and safe acknowledgment contracts.

use std::collections::BTreeMap;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::bond::Category;

/// The core queue category.
pub const QUEUE: Category<dyn QueueProvider> = Category::new("queue");

/// A queue name validated before handing it to a broker.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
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
#[derive(Clone, Copy)]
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
    fn list_queues(&self) -> QueueFuture<'_, Vec<QueueName>>;
    fn delete_queue(&self, name: QueueName) -> QueueFuture<'_, ()>;
    fn ping(&self) -> QueueFuture<'_, ()>;
    fn close(&self) -> QueueFuture<'_, ()>;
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

/// Run a handler for new deliveries. Completing the handler successfully
/// acknowledges the message. Retries are bounded by the delivery count.
pub fn subscribe(
    queue: Arc<dyn Queue>,
    mut options: ReceiveOptions,
    handler: impl for<'a> Fn(&'a Delivery) -> QueueFuture<'a, ()> + Send + Sync + 'static,
) -> Subscription {
    if options.wait.is_zero() {
        options.wait = Duration::from_secs(1);
    }
    let task = tokio::spawn(async move {
        loop {
            match queue.receive(options).await {
                Ok(deliveries) if deliveries.is_empty() => {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                Ok(deliveries) => {
                    for delivery in deliveries {
                        let result = if handler(&delivery).await.is_ok() {
                            delivery.ack().await
                        } else if delivery.receive_count.unwrap_or(1) < 2 {
                            delivery.nack().await
                        } else {
                            delivery.reject().await
                        };
                        if matches!(result, Err(QueueError::Closed)) {
                            return;
                        }
                    }
                }
                Err(QueueError::Closed) => return,
                Err(_) => tokio::time::sleep(Duration::from_secs(1)).await,
            }
        }
    });
    Subscription(task)
}
