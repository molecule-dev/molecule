//! Redis-backed queues with atomic claims, leases and settlement.

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime},
};

use molecule_api::queue::{
    Attribute, Delivery, Disposition, Message, Queue, QueueError, QueueFuture, QueueName,
    QueueProvider, Receipt, ReceiveOptions,
};
use redis::{
    AsyncCommands, FromRedisValue, Script, ScriptInvocation,
    aio::{ConnectionManager, ConnectionManagerConfig},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::{sync::Mutex as AsyncMutex, time::Instant};
use uuid::Uuid;

const DEFAULT_LEASE: Duration = Duration::from_secs(30);
const MAX_LEASE: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_WAIT: Duration = Duration::from_secs(60);
const MAX_DELAY: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const MAX_PAYLOAD: usize = 1024 * 1024;

type Result<T> = std::result::Result<T, QueueError>;
type RedisDelivery = (String, Vec<u8>, u32);

struct Shared {
    connection: Mutex<Option<ConnectionManager>>,
    known: AsyncMutex<BTreeSet<QueueName>>,
    script: Script,
}

impl Shared {
    fn connection(&self) -> Result<ConnectionManager> {
        self.connection
            .lock()
            .expect("Redis queue connection lock")
            .clone()
            .ok_or(QueueError::Closed)
    }
}

/// A Redis queue provider scoped to a caller-chosen namespace.
///
/// The native format uses its own keys. Select a common namespace between Rust
/// instances that exchange messages.
pub struct RedisQueue {
    shared: Arc<Shared>,
    namespace: String,
}

impl RedisQueue {
    pub async fn open(url: &str, namespace: &str) -> Result<Self> {
        if namespace.is_empty()
            || namespace.len() > 96
            || !namespace
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_:-".contains(&byte))
        {
            return Err(QueueError::InvalidName);
        }
        let client = redis::Client::open(url).map_err(|_| QueueError::Unavailable)?;
        let config = ConnectionManagerConfig::new()
            .set_connection_timeout(Some(Duration::from_secs(3)))
            .set_response_timeout(Some(Duration::from_secs(2)));
        let connection = ConnectionManager::new_with_config(client, config)
            .await
            .map_err(|_| QueueError::Unavailable)?;
        Ok(Self {
            shared: Arc::new(Shared {
                connection: Mutex::new(Some(connection)),
                known: AsyncMutex::new(BTreeSet::new()),
                script: Script::new(include_str!("redis_queue.lua")),
            }),
            namespace: namespace.to_owned(),
        })
    }
}

struct Keys([String; 8]);

impl Keys {
    fn new(namespace: &str, name: &QueueName) -> Self {
        // Encode the queue name before using it in a Redis Cluster slot tag.
        let label = name
            .as_str()
            .bytes()
            .fold(String::new(), |mut encoded, byte| {
                use std::fmt::Write;
                write!(encoded, "{byte:02x}").expect("write to string");
                encoded
            });
        let tag = format!("{{molecule:queue:rust:v1:{namespace}:{label}}}");
        Self(
            [
                "generation",
                "sequence",
                "jobs",
                "ids",
                "available",
                "leased",
                "receipts",
                "attempts",
            ]
            .map(|suffix| format!("{tag}:{suffix}")),
        )
    }

    fn command<'a>(&self, shared: &'a Shared, action: &str) -> ScriptInvocation<'a> {
        let mut invocation = shared.script.prepare_invoke();
        for key in &self.0 {
            invocation.key(key);
        }
        invocation.arg(action);
        invocation
    }
}

async fn call<T: FromRedisValue>(shared: &Shared, operation: &ScriptInvocation<'_>) -> Result<T> {
    let mut connection = shared.connection()?;
    operation
        .invoke_async(&mut connection)
        .await
        .map_err(|_| QueueError::Unavailable)
}

impl QueueProvider for RedisQueue {
    fn queue(&self, name: QueueName) -> QueueFuture<'_, Arc<dyn Queue>> {
        Box::pin(async move {
            let mut known = self.shared.known.lock().await;
            let keys = Keys::new(&self.namespace, &name);
            let mut operation = keys.command(&self.shared, "open");
            operation.arg(Uuid::new_v4().to_string());
            let generation = call(&self.shared, &operation).await?;
            known.insert(name.clone());
            Ok(Arc::new(Handle {
                shared: self.shared.clone(),
                name,
                keys,
                generation,
            }) as Arc<dyn Queue>)
        })
    }

    fn list_queues(&self) -> QueueFuture<'_, Vec<QueueName>> {
        Box::pin(async move {
            self.shared.connection()?;
            Ok(self.shared.known.lock().await.iter().cloned().collect())
        })
    }

    fn delete_queue(&self, name: QueueName) -> QueueFuture<'_, ()> {
        Box::pin(async move {
            let mut known = self.shared.known.lock().await;
            let keys = Keys::new(&self.namespace, &name);
            call::<()>(&self.shared, &keys.command(&self.shared, "delete")).await?;
            known.remove(&name);
            Ok(())
        })
    }

    fn ping(&self) -> QueueFuture<'_, ()> {
        Box::pin(async move {
            let mut connection = self.shared.connection()?;
            let pong: String = connection
                .ping()
                .await
                .map_err(|_| QueueError::Unavailable)?;
            if pong == "PONG" {
                Ok(())
            } else {
                Err(QueueError::Unavailable)
            }
        })
    }

    fn close(&self) -> QueueFuture<'_, ()> {
        Box::pin(async move {
            self.shared
                .connection
                .lock()
                .expect("Redis queue connection lock")
                .take();
            self.shared.known.lock().await.clear();
            Ok(())
        })
    }
}

struct Handle {
    shared: Arc<Shared>,
    name: QueueName,
    keys: Keys,
    generation: String,
}

impl Handle {
    fn command(&self, action: &str) -> ScriptInvocation<'_> {
        let mut call = self.keys.command(&self.shared, action);
        call.arg(&self.generation);
        call
    }
}

#[derive(Deserialize, Serialize)]
struct Envelope {
    id: String,
    body: Value,
    attributes: BTreeMap<String, Attribute>,
    sent_millis: u64,
}

fn prepare_message(message: Message) -> Result<(String, Vec<u8>, u64)> {
    if message.group_id.is_some() || message.delay > MAX_DELAY {
        return Err(QueueError::UnsupportedOption);
    }
    let id = message
        .id
        .or(message.deduplication_id)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    if id.is_empty() || id.len() > 255 || id.chars().any(char::is_control) {
        return Err(QueueError::InvalidMessage);
    }
    let sent_millis = millis(
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_err(|_| QueueError::Unavailable)?,
    );
    let encoded = serde_json::to_vec(&Envelope {
        id: id.clone(),
        body: message.body,
        attributes: message.attributes,
        sent_millis,
    })
    .map_err(|_| QueueError::InvalidMessage)?;
    if encoded.len() > MAX_PAYLOAD {
        return Err(QueueError::InvalidMessage);
    }
    Ok((id, encoded, millis(message.delay)))
}

impl Queue for Handle {
    fn name(&self) -> &QueueName {
        &self.name
    }

    fn send(&self, message: Message) -> QueueFuture<'_, String> {
        Box::pin(async move {
            let (id, encoded, delay) = prepare_message(message)?;
            let mut operation = self.command("send");
            operation.arg(id).arg(encoded).arg(delay);
            call::<Option<String>>(&self.shared, &operation)
                .await?
                .ok_or(QueueError::Closed)
        })
    }

    fn send_batch(&self, messages: Vec<Message>) -> QueueFuture<'_, Vec<String>> {
        Box::pin(async move {
            if messages.is_empty() {
                return Ok(Vec::new());
            }
            let mut operation = self.command("send-batch");
            for message in messages {
                let (id, encoded, delay) = prepare_message(message)?;
                operation.arg(id).arg(encoded).arg(delay);
            }
            call::<Option<Vec<String>>>(&self.shared, &operation)
                .await?
                .ok_or(QueueError::Closed)
        })
    }

    fn receive(&self, options: ReceiveOptions) -> QueueFuture<'_, Vec<Delivery>> {
        Box::pin(async move {
            if options.max_messages == 0 {
                self.shared.connection()?;
                return Ok(Vec::new());
            }
            let lease = options.visibility_timeout.unwrap_or(DEFAULT_LEASE);
            if lease.is_zero()
                || lease > MAX_LEASE
                || options.wait > MAX_WAIT
                || options.max_messages > 100
            {
                return Err(QueueError::UnsupportedOption);
            }
            let deadline = Instant::now() + options.wait;
            loop {
                let token = Uuid::new_v4().to_string();
                let mut operation = self.command("receive");
                operation
                    .arg(options.max_messages)
                    .arg(millis(lease))
                    .arg(&token);
                let rows = call::<Option<Vec<RedisDelivery>>>(&self.shared, &operation)
                    .await?
                    .ok_or(QueueError::Closed)?;
                if !rows.is_empty() {
                    return rows
                        .into_iter()
                        .map(|(slot, bytes, tries)| {
                            let envelope: Envelope = serde_json::from_slice(&bytes)
                                .map_err(|_| QueueError::InvalidMessage)?;
                            let receipt = RedisReceipt {
                                shared: self.shared.clone(),
                                keys: Keys(self.keys.0.clone()),
                                generation: self.generation.clone(),
                                slot,
                                token: token.clone(),
                                id: envelope.id.clone(),
                            };
                            let message = Message {
                                attributes: envelope.attributes,
                                ..Message::new(envelope.body)
                            };
                            let sent = SystemTime::UNIX_EPOCH
                                .checked_add(Duration::from_millis(envelope.sent_millis));
                            Ok(Delivery::new(
                                message,
                                envelope.id,
                                Some(tries),
                                sent,
                                Box::new(receipt),
                            ))
                        })
                        .collect();
                }
                if Instant::now() >= deadline {
                    return Ok(Vec::new());
                }
                tokio::time::sleep_until(
                    (Instant::now() + Duration::from_millis(40)).min(deadline),
                )
                .await;
            }
        })
    }

    fn size(&self) -> QueueFuture<'_, usize> {
        Box::pin(async move {
            call::<Option<usize>>(&self.shared, &self.command("size"))
                .await?
                .ok_or(QueueError::Closed)
        })
    }

    fn purge(&self) -> QueueFuture<'_, ()> {
        Box::pin(async move {
            call::<Option<u32>>(&self.shared, &self.command("purge"))
                .await?
                .map(|_| ())
                .ok_or(QueueError::Closed)
        })
    }
}

struct RedisReceipt {
    shared: Arc<Shared>,
    keys: Keys,
    generation: String,
    slot: String,
    token: String,
    id: String,
}

impl RedisReceipt {
    fn settle(self, disposition: Disposition, retry_delay: Duration) -> QueueFuture<'static, ()> {
        Box::pin(async move {
            let action = match disposition {
                Disposition::Retry => "retry",
                Disposition::Ack | Disposition::Reject => "remove",
            };
            let mut operation = self.keys.command(&self.shared, "settle");
            operation
                .arg(&self.generation)
                .arg(&self.slot)
                .arg(&self.token)
                .arg(&self.id)
                .arg(action)
                .arg(millis(retry_delay));
            match call::<Option<u32>>(&self.shared, &operation).await? {
                Some(1) => Ok(()),
                _ => Err(QueueError::InvalidReceipt),
            }
        })
    }
}

impl Receipt for RedisReceipt {
    fn complete(self: Box<Self>, disposition: Disposition) -> QueueFuture<'static, ()> {
        (*self).settle(disposition, Duration::ZERO)
    }

    fn handler_failed(self: Box<Self>, receive_count: Option<u32>) -> QueueFuture<'static, ()> {
        match receive_count.unwrap_or(1) {
            1 => (*self).settle(Disposition::Retry, Duration::from_secs(1)),
            2 => (*self).settle(Disposition::Retry, Duration::from_secs(2)),
            _ => (*self).settle(Disposition::Reject, Duration::ZERO),
        }
    }
}

fn millis(duration: Duration) -> u64 {
    let nanos = duration.as_nanos();
    u64::try_from(nanos.div_ceil(1_000_000)).unwrap_or(u64::MAX)
}
