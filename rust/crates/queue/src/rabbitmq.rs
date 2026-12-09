mod settings;

pub use settings::RabbitMqOptions;
use settings::Settings;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use lapin::acker::Acker;
use lapin::options::{
    BasicAckOptions, BasicGetOptions, BasicNackOptions, BasicPublishOptions, BasicQosOptions,
    ConfirmSelectOptions, QueueDeclareOptions, QueueDeleteOptions, QueuePurgeOptions,
};
use lapin::publisher_confirm::Confirmation;
use lapin::types::{AMQPValue, FieldTable};
use lapin::{BasicProperties, Channel, Connection, ConnectionProperties};
use molecule_api::{
    bond::Registry,
    process_lifecycle::{Check, Hook, LifecycleClient, Unregister},
    queue::{
        Attribute, Delivery, Disposition, Message, Queue, QueueError, QueueFuture, QueueName,
        QueueProvider, Receipt, ReceiveOptions,
    },
    secrets::SecretValue,
};
use serde_json::{Number, Value};
use tokio::time::{Instant, sleep, timeout};
use uuid::Uuid;

/// RabbitMQ queues using durable delivery and publisher confirmations.
pub struct RabbitMq {
    settings: Settings,
    state: tokio::sync::Mutex<Broker>,
}

#[derive(Default)]
struct Broker {
    closed: bool,
    connection: Option<Connection>,
    queues: BTreeMap<QueueName, Arc<RabbitQueue>>,
}

impl RabbitMq {
    pub async fn open(url: &str) -> Result<Self, QueueError> {
        let settings = Settings::with_url(SecretValue::new(url), None, Duration::from_secs(8))?;
        let provider = Self::new(settings);
        provider.ping().await?;
        Ok(provider)
    }

    /// Configure a broker without opening a connection at application startup.
    pub fn lazy(options: RabbitMqOptions, registry: &Registry) -> Result<Self, QueueError> {
        Ok(Self::new(Settings::from_registry(options, registry)?))
    }

    fn new(settings: Settings) -> Self {
        Self {
            settings,
            state: tokio::sync::Mutex::new(Broker::default()),
        }
    }

    async fn connect<'a>(&self, state: &'a mut Broker) -> Result<&'a Connection, QueueError> {
        if state.closed {
            return Err(QueueError::Closed);
        }
        if state.connection.is_none() {
            let connection = timeout(
                self.settings.connect_timeout,
                Connection::connect(self.settings.url.expose(), ConnectionProperties::default()),
            )
            .await
            .map_err(|_| QueueError::Unavailable)?
            .map_err(|_| QueueError::Unavailable)?;
            state.connection = Some(connection);
        }
        state.connection.as_ref().ok_or(QueueError::Unavailable)
    }

    /// Register the noncritical broker probe and the ordered shutdown with the application's lifecycle.
    pub fn register_lifecycle(self: &Arc<Self>, registry: &Registry) -> [Unregister; 2] {
        let lifecycle = LifecycleClient::new(registry);
        let check_broker = Arc::downgrade(self);
        let shutdown_broker = check_broker.clone();
        let check = lifecycle.register_readiness_check(Check {
            name: "queue".into(),
            critical: false,
            timeout: Some(Duration::from_secs(1)),
            run: Arc::new(move || {
                let broker = check_broker.upgrade();
                Box::pin(async move {
                    match broker {
                        Some(broker) => broker.ping().await.is_ok(),
                        None => true,
                    }
                    .into()
                })
            }),
        });
        let shutdown = lifecycle.register_shutdown_hook(Hook {
            name: "queue".into(),
            order: 10,
            timeout: Some(Duration::from_secs(10)),
            run: Arc::new(move |_| {
                let broker = shutdown_broker.upgrade();
                Box::pin(async move {
                    if let Some(broker) = broker {
                        broker.close().await.map_err(|error| error.to_string())?;
                    }
                    Ok(())
                })
            }),
        });
        [check, shutdown]
    }
}

impl QueueProvider for RabbitMq {
    fn queue(&self, name: QueueName) -> QueueFuture<'_, Arc<dyn Queue>> {
        Box::pin(async move {
            let mut broker = self.state.lock().await;
            if let Some(queue) = broker.queues.get(&name) {
                return Ok(queue.clone() as Arc<dyn Queue>);
            }
            let connection = self.connect(&mut broker).await?;
            let channel = connection
                .create_channel()
                .await
                .map_err(|_| QueueError::Unavailable)?;
            if let Some(prefetch) = self.settings.prefetch {
                channel
                    .basic_qos(prefetch.get(), BasicQosOptions::default())
                    .await
                    .map_err(|_| QueueError::Unavailable)?;
            }
            channel
                .confirm_select(ConfirmSelectOptions::default())
                .await
                .map_err(|_| QueueError::Unavailable)?;
            declare(&channel, name.as_str(), FieldTable::default()).await?;
            let queue = Arc::new(RabbitQueue {
                name: name.clone(),
                channel,
                wait_queues: Mutex::default(),
            });
            broker.queues.insert(name, queue.clone());
            Ok(queue as Arc<dyn Queue>)
        })
    }

    fn list_queues(&self) -> QueueFuture<'_, Vec<QueueName>> {
        Box::pin(async { Ok(self.state.lock().await.queues.keys().cloned().collect()) })
    }

    fn delete_queue(&self, name: QueueName) -> QueueFuture<'_, ()> {
        Box::pin(async move {
            let mut broker = self.state.lock().await;
            if let Some(queue) = broker.queues.get(&name) {
                let waits = queue
                    .wait_queues
                    .lock()
                    .expect("RabbitMQ delay queue lock poisoned")
                    .clone();
                for name in waits {
                    queue
                        .channel
                        .queue_delete(&name, QueueDeleteOptions::default())
                        .await
                        .map_err(|_| QueueError::Unavailable)?;
                }
                queue
                    .channel
                    .queue_delete(name.as_str(), QueueDeleteOptions::default())
                    .await
                    .map_err(|_| QueueError::Unavailable)?;
                queue
                    .channel
                    .close(200, "queue removed")
                    .await
                    .map_err(|_| QueueError::Unavailable)?;
                broker.queues.remove(&name);
            }
            Ok(())
        })
    }

    fn ping(&self) -> QueueFuture<'_, ()> {
        Box::pin(async {
            let mut broker = self.state.lock().await;
            let connection = self.connect(&mut broker).await?;
            let channel = connection
                .create_channel()
                .await
                .map_err(|_| QueueError::Unavailable)?;
            channel
                .close(200, "readiness check")
                .await
                .map_err(|_| QueueError::Unavailable)
        })
    }

    fn close(&self) -> QueueFuture<'_, ()> {
        Box::pin(async {
            let mut broker = self.state.lock().await;
            broker.closed = true;
            broker.queues.clear();
            if let Some(connection) = broker.connection.take() {
                connection
                    .close(200, "provider closed")
                    .await
                    .map_err(|_| QueueError::Unavailable)?;
            }
            Ok(())
        })
    }
}

struct RabbitQueue {
    name: QueueName,
    channel: Channel,
    wait_queues: Mutex<BTreeSet<String>>,
}

async fn declare(
    channel: &Channel,
    name: &str,
    arguments: FieldTable,
) -> Result<lapin::Queue, QueueError> {
    channel
        .queue_declare(
            name,
            QueueDeclareOptions {
                durable: true,
                ..QueueDeclareOptions::default()
            },
            arguments,
        )
        .await
        .map_err(|_| QueueError::Unavailable)
}

impl RabbitQueue {
    async fn publish_to(&self, delay: Duration) -> Result<String, QueueError> {
        if delay.is_zero() {
            return Ok(self.name.as_str().to_owned());
        }
        let millis =
            u32::try_from(delay.as_millis().max(1)).map_err(|_| QueueError::InvalidMessage)?;
        let wait = format!("{}.delay.{millis}", self.name.as_str());
        if wait.len() > 255 {
            return Err(QueueError::InvalidName);
        }
        let mut arguments = FieldTable::default();
        arguments.insert("x-message-ttl".into(), AMQPValue::LongUInt(millis));
        arguments.insert(
            "x-dead-letter-exchange".into(),
            AMQPValue::LongString("".into()),
        );
        arguments.insert(
            "x-dead-letter-routing-key".into(),
            AMQPValue::LongString(self.name.as_str().into()),
        );
        declare(&self.channel, &wait, arguments).await?;
        self.wait_queues
            .lock()
            .expect("RabbitMQ delay queue lock poisoned")
            .insert(wait.clone());
        Ok(wait)
    }
}

impl Queue for RabbitQueue {
    fn name(&self) -> &QueueName {
        &self.name
    }

    fn send(&self, message: Message) -> QueueFuture<'_, String> {
        Box::pin(async move {
            let id = message
                .id
                .clone()
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            if id.len() > 255 {
                return Err(QueueError::InvalidMessage);
            }
            let mut headers = FieldTable::default();
            for (key, value) in message.attributes {
                if key.len() > 255 {
                    return Err(QueueError::InvalidMessage);
                }
                headers.insert(key.into(), write_attribute(value)?);
            }
            let seconds = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map_err(|_| QueueError::InvalidMessage)?
                .as_secs();
            let properties = BasicProperties::default()
                .with_delivery_mode(2)
                .with_message_id(id.as_str().into())
                .with_content_type("application/json".into())
                .with_timestamp(seconds)
                .with_headers(headers);
            let wire = serde_json::to_vec(&message.body).map_err(|_| QueueError::InvalidMessage)?;
            let queue = self.publish_to(message.delay).await?;
            let confirm = self
                .channel
                .basic_publish(
                    "",
                    &queue,
                    BasicPublishOptions {
                        mandatory: true,
                        ..BasicPublishOptions::default()
                    },
                    &wire,
                    properties,
                )
                .await
                .map_err(|_| QueueError::Unavailable)?
                .await
                .map_err(|_| QueueError::Unavailable)?;
            if !matches!(confirm, Confirmation::Ack(None)) {
                return Err(QueueError::Unavailable);
            }
            Ok(id)
        })
    }

    fn receive(&self, options: ReceiveOptions) -> QueueFuture<'_, Vec<Delivery>> {
        Box::pin(async move {
            let mut received = Vec::new();
            let deadline = Instant::now()
                .checked_add(options.wait)
                .ok_or(QueueError::InvalidMessage)?;
            while received.len() < options.max_messages {
                let message = self
                    .channel
                    .basic_get(self.name.as_str(), BasicGetOptions::default())
                    .await
                    .map_err(|_| QueueError::Unavailable)?;
                if let Some(message) = message {
                    let message = message.delivery;
                    let body = serde_json::from_slice(&message.data).unwrap_or_else(|_| {
                        Value::String(String::from_utf8_lossy(&message.data).into_owned())
                    });
                    let mut data = Message::new(body);
                    if let Some(headers) = message.properties.headers() {
                        data.attributes = headers
                            .inner()
                            .iter()
                            .filter_map(|(name, value)| {
                                Some((name.as_str().to_owned(), read_attribute(value)?))
                            })
                            .collect();
                    }
                    let id = message
                        .properties
                        .message_id()
                        .as_ref()
                        .map(ToString::to_string)
                        .unwrap_or_else(|| message.delivery_tag.to_string());
                    let timestamp = message.properties.timestamp().and_then(|seconds| {
                        SystemTime::UNIX_EPOCH.checked_add(Duration::from_secs(seconds))
                    });
                    let count = if message.redelivered { 2 } else { 1 };
                    received.push(Delivery::new(
                        data,
                        id,
                        Some(count),
                        timestamp,
                        Box::new(RabbitReceipt(Some(message.acker))),
                    ));
                } else if !received.is_empty() || Instant::now() >= deadline {
                    break;
                } else {
                    sleep(
                        Duration::from_millis(25)
                            .min(deadline.saturating_duration_since(Instant::now())),
                    )
                    .await;
                }
            }
            Ok(received)
        })
    }

    fn size(&self) -> QueueFuture<'_, usize> {
        Box::pin(async {
            Ok(
                declare(&self.channel, self.name.as_str(), FieldTable::default())
                    .await?
                    .message_count() as usize,
            )
        })
    }

    fn purge(&self) -> QueueFuture<'_, ()> {
        Box::pin(async {
            self.channel
                .queue_purge(self.name.as_str(), QueuePurgeOptions::default())
                .await
                .map(|_| ())
                .map_err(|_| QueueError::Unavailable)
        })
    }
}

struct RabbitReceipt(Option<Acker>);

impl Receipt for RabbitReceipt {
    fn complete(mut self: Box<Self>, disposition: Disposition) -> QueueFuture<'static, ()> {
        Box::pin(async move {
            let acker = self.0.take().ok_or(QueueError::InvalidReceipt)?;
            let settled = match disposition {
                Disposition::Ack => acker.ack(BasicAckOptions::default()).await,
                Disposition::Retry | Disposition::Reject => {
                    acker
                        .nack(BasicNackOptions {
                            requeue: matches!(disposition, Disposition::Retry),
                            ..BasicNackOptions::default()
                        })
                        .await
                }
            }
            .map_err(|_| QueueError::InvalidReceipt)?;
            if settled {
                Ok(())
            } else {
                Err(QueueError::InvalidReceipt)
            }
        })
    }
}

impl Drop for RabbitReceipt {
    fn drop(&mut self) {
        if let Some(acker) = self.0.take() {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    // If the channel closed, RabbitMQ already owns redelivery of its unacked messages.
                    let _requeue = acker
                        .nack(BasicNackOptions {
                            requeue: true,
                            ..BasicNackOptions::default()
                        })
                        .await;
                });
            }
        }
    }
}

fn write_attribute(attribute: Attribute) -> Result<AMQPValue, QueueError> {
    Ok(match attribute {
        Attribute::Text(value) => AMQPValue::LongString(value.into()),
        Attribute::Boolean(value) => AMQPValue::Boolean(value),
        Attribute::Number(value) => match value.as_i64() {
            Some(integer) => AMQPValue::LongLongInt(integer),
            None => AMQPValue::Double(value.as_f64().ok_or(QueueError::InvalidMessage)?),
        },
    })
}

fn read_attribute(attribute: &AMQPValue) -> Option<Attribute> {
    match attribute {
        AMQPValue::LongString(value) => Some(Attribute::Text(value.to_string())),
        AMQPValue::ShortString(value) => Some(Attribute::Text(value.to_string())),
        AMQPValue::Boolean(value) => Some(Attribute::Boolean(*value)),
        AMQPValue::LongLongInt(value) => Some(Attribute::Number((*value).into())),
        AMQPValue::LongInt(value) => Some(Attribute::Number((*value).into())),
        AMQPValue::LongUInt(value) => Some(Attribute::Number((*value).into())),
        AMQPValue::Double(value) => Number::from_f64(*value).map(Attribute::Number),
        _ => None,
    }
}
