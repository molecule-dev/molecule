//! Redis-backed queues with atomic claims, leases and settlement.

use std::{
    collections::{BTreeMap, BTreeSet},
    num::NonZeroU16,
    sync::Arc,
    time::{Duration, SystemTime},
};

use molecule_api::{
    bond::Registry,
    config::CONFIG,
    process_lifecycle::{Check, Hook, LifecycleClient, Unregister},
    queue::{
        Attribute, Delivery, Disposition, Message, Queue, QueueError, QueueFuture, QueueName,
        QueueProvider, Receipt, ReceiveOptions,
    },
    secrets::{Definition, Definitions, SecretValue},
};
use redis::{
    AsyncCommands, FromRedisValue, Script, ScriptInvocation,
    aio::{ConnectionManager, ConnectionManagerConfig},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::{sync::Mutex as AsyncMutex, time::Instant};
use url::Url;
use uuid::Uuid;

/// Default Redis key prefix matching `@molecule/api-queue-redis`.
pub const DEFAULT_REDIS_PREFIX: &str = "molecule:queue:";

const DEFAULT_LEASE: Duration = Duration::from_secs(30);
const MAX_LEASE: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_WAIT: Duration = Duration::from_secs(60);
const MAX_DELAY: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const MAX_PAYLOAD: usize = 1024 * 1024;
const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const DEFAULT_RESPONSE_TIMEOUT: Duration = Duration::from_secs(2);

type Result<T> = std::result::Result<T, QueueError>;
type RedisDelivery = (String, Vec<u8>, u32);

/// Optional Redis connection and namespace overrides.
///
/// Mirrors `@molecule/api-queue-redis` `RedisQueueOptions` without exposing secrets in diagnostics.
#[derive(Clone, Debug, Default)]
pub struct RedisQueueOptions {
    pub url: Option<SecretValue>,
    pub host: Option<String>,
    pub port: Option<NonZeroU16>,
    pub password: Option<SecretValue>,
    pub prefix: Option<String>,
    pub connect_timeout: Option<Duration>,
    pub response_timeout: Option<Duration>,
}

struct RedisSettings {
    url: SecretValue,
    connect_timeout: Duration,
    response_timeout: Duration,
}

impl RedisSettings {
    fn from_registry(options: RedisQueueOptions, registry: &Registry) -> Result<(Self, String)> {
        if let Some(provider) = registry.get(CONFIG) {
            Self::resolve(options, |name| provider.get(name))
        } else {
            Self::resolve(options, |name| {
                std::env::var(name).ok().map(SecretValue::new)
            })
        }
    }

    fn resolve(
        options: RedisQueueOptions,
        read: impl Fn(&str) -> Option<SecretValue>,
    ) -> Result<(Self, String)> {
        let connect_timeout = options.connect_timeout.unwrap_or(DEFAULT_CONNECT_TIMEOUT);
        let response_timeout = options.response_timeout.unwrap_or(DEFAULT_RESPONSE_TIMEOUT);
        if connect_timeout.is_zero() || response_timeout.is_zero() {
            return Err(QueueError::UnsupportedOption);
        }
        let namespace = options
            .prefix
            .unwrap_or_else(|| DEFAULT_REDIS_PREFIX.to_owned());
        validate_namespace(&namespace)?;

        let url = match options
            .url
            .filter(|value| !value.expose().is_empty())
            .or_else(|| read("REDIS_URL").filter(|value| !value.expose().is_empty()))
        {
            Some(url) => url,
            None => {
                let mut parsed = Url::parse("redis://localhost:6379").expect("fixed Redis URL");
                let host = options.host.unwrap_or_else(|| {
                    read("REDIS_HOST")
                        .filter(|value| !value.expose().is_empty())
                        .map_or_else(|| "localhost".to_owned(), |value| value.expose().to_owned())
                });
                let port = match (
                    options.port,
                    read("REDIS_PORT").filter(|value| !value.expose().is_empty()),
                ) {
                    (Some(port), _) => port.get(),
                    (None, Some(value)) => value
                        .expose()
                        .parse::<NonZeroU16>()
                        .map_err(|_| QueueError::UnsupportedOption)?
                        .get(),
                    (None, None) => 6379,
                };
                let password = options
                    .password
                    .filter(|value| !value.expose().is_empty())
                    .or_else(|| read("REDIS_PASSWORD").filter(|value| !value.expose().is_empty()));
                parsed
                    .set_host(Some(&host))
                    .map_err(|_| QueueError::UnsupportedOption)?;
                parsed
                    .set_port(Some(port))
                    .map_err(|_| QueueError::UnsupportedOption)?;
                if let Some(password) = password {
                    parsed
                        .set_password(Some(password.expose()))
                        .map_err(|_| QueueError::UnsupportedOption)?;
                }
                SecretValue::new(parsed.to_string())
            }
        };

        let parsed = Url::parse(url.expose()).map_err(|_| QueueError::UnsupportedOption)?;
        if !matches!(parsed.scheme(), "redis" | "rediss")
            || parsed.host().is_none()
            || parsed.fragment().is_some()
        {
            return Err(QueueError::UnsupportedOption);
        }

        Ok((
            Self {
                url,
                connect_timeout,
                response_timeout,
            },
            namespace,
        ))
    }

    async fn connect(&self) -> Result<ConnectionManager> {
        let client = redis::Client::open(self.url.expose()).map_err(|_| QueueError::Unavailable)?;
        let config = ConnectionManagerConfig::new()
            .set_connection_timeout(Some(self.connect_timeout))
            .set_response_timeout(Some(self.response_timeout));
        ConnectionManager::new_with_config(client, config)
            .await
            .map_err(|_| QueueError::Unavailable)
    }
}

fn validate_namespace(namespace: &str) -> Result<()> {
    if namespace.is_empty()
        || namespace.len() > 96
        || !namespace
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_:-".contains(&byte))
    {
        return Err(QueueError::InvalidName);
    }
    Ok(())
}

enum ConnectionState {
    Pending(RedisSettings),
    Connected(ConnectionManager),
    Closed,
}

struct Shared {
    connection: AsyncMutex<ConnectionState>,
    known: AsyncMutex<BTreeSet<QueueName>>,
    script: Script,
}

impl Shared {
    async fn connection(&self) -> Result<ConnectionManager> {
        let mut guard = self.connection.lock().await;
        match &*guard {
            ConnectionState::Connected(conn) => Ok(conn.clone()),
            ConnectionState::Closed => Err(QueueError::Closed),
            ConnectionState::Pending(settings) => {
                let conn = settings.connect().await?;
                *guard = ConnectionState::Connected(conn.clone());
                Ok(conn)
            }
        }
    }

    async fn is_closed(&self) -> bool {
        matches!(*self.connection.lock().await, ConnectionState::Closed)
    }

    async fn is_connected(&self) -> bool {
        matches!(*self.connection.lock().await, ConnectionState::Connected(_))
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
    /// Return the Redis queue secret definitions matching `@molecule/api-queue-redis`.
    pub fn secret_definitions() -> Vec<Definition> {
        let mut definition = Definition::required(
            "REDIS_URL",
            "Redis connection URL — Redis connection string (redis:// or rediss:// for TLS). molecule.dev runs a Redis inside your app's container automatically (dev and production) — set this only to use an external/managed Redis; locally, the Docker Compose default works. Provisioned automatically in molecule.dev sandboxes.",
        );
        definition.required = false;
        definition.example = Some("redis://localhost:6379".into());
        definition.default = Some(SecretValue::new("redis://localhost:6379"));
        vec![definition]
    }

    /// Register Redis queue secret definitions with the runtime secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        for definition in Self::secret_definitions() {
            definitions.register(definition);
        }
    }

    pub async fn open(url: &str, namespace: &str) -> Result<Self> {
        validate_namespace(namespace)?;
        let settings = RedisSettings {
            url: SecretValue::new(url),
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            response_timeout: DEFAULT_RESPONSE_TIMEOUT,
        };
        let connection = settings.connect().await?;
        Ok(Self {
            shared: Arc::new(Shared {
                connection: AsyncMutex::new(ConnectionState::Connected(connection)),
                known: AsyncMutex::new(BTreeSet::new()),
                script: Script::new(include_str!("redis_queue.lua")),
            }),
            namespace: namespace.to_owned(),
        })
    }

    /// Configure a Redis queue provider without opening a connection at application startup.
    pub fn lazy(options: RedisQueueOptions, registry: &Registry) -> Result<Self> {
        let (settings, namespace) = RedisSettings::from_registry(options, registry)?;
        Ok(Self {
            shared: Arc::new(Shared {
                connection: AsyncMutex::new(ConnectionState::Pending(settings)),
                known: AsyncMutex::new(BTreeSet::new()),
                script: Script::new(include_str!("redis_queue.lua")),
            }),
            namespace,
        })
    }

    /// Namespace / key prefix used by this provider.
    pub fn namespace(&self) -> &str {
        &self.namespace
    }

    /// Register the noncritical Redis readiness probe and ordered shutdown hook with process lifecycle.
    pub fn register_lifecycle(self: &Arc<Self>, registry: &Registry) -> [Unregister; 2] {
        let lifecycle = LifecycleClient::new(registry);
        let check_provider = Arc::downgrade(self);
        let shutdown_provider = check_provider.clone();
        let check = lifecycle.register_readiness_check(Check {
            name: "queue".into(),
            critical: false,
            timeout: Some(Duration::from_secs(1)),
            run: Arc::new(move || {
                let provider = check_provider.upgrade();
                Box::pin(async move {
                    match provider {
                        Some(provider) => provider.ping().await.is_ok(),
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
                let provider = shutdown_provider.upgrade();
                Box::pin(async move {
                    if let Some(provider) = provider
                        && provider.shared.is_connected().await
                    {
                        provider.close().await.map_err(|error| error.to_string())?;
                    }
                    Ok(())
                })
            }),
        });
        [check, shutdown]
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
    let mut connection = shared.connection().await?;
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
            if self.shared.is_closed().await {
                return Err(QueueError::Closed);
            }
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
            let mut connection = self.shared.connection().await?;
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
            *self.shared.connection.lock().await = ConnectionState::Closed;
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
                self.shared.connection().await?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redis_settings_resolve_explicit_url_and_individual_fields() {
        let preferred = SecretValue::new("rediss://cache.example.com:6380/2");
        let (settings, ns) = RedisSettings::resolve(
            RedisQueueOptions {
                url: Some(preferred.clone()),
                prefix: Some("custom:queue:".to_owned()),
                ..RedisQueueOptions::default()
            },
            |_| panic!("explicit URL must skip ambient lookups"),
        )
        .unwrap();
        assert_eq!(settings.url.expose(), preferred.expose());
        assert_eq!(ns, "custom:queue:");

        let (settings, ns) = RedisSettings::resolve(
            RedisQueueOptions {
                host: Some("127.0.0.1".to_owned()),
                password: Some(SecretValue::new("p@ss:word")),
                ..RedisQueueOptions::default()
            },
            |key| match key {
                "REDIS_URL" => Some(SecretValue::new("")),
                "REDIS_PORT" => Some(SecretValue::new("6381")),
                _ => None,
            },
        )
        .unwrap();
        assert_eq!(ns, DEFAULT_REDIS_PREFIX);
        let parsed = Url::parse(settings.url.expose()).unwrap();
        assert_eq!(parsed.scheme(), "redis");
        assert_eq!(parsed.host_str(), Some("127.0.0.1"));
        assert_eq!(parsed.port(), Some(6381));
        assert_eq!(parsed.password(), Some("p%40ss%3Aword"));
        assert!(!format!("{:?}", settings.url).contains("p%40ss%3Aword"));

        assert_eq!(
            RedisSettings::resolve(
                RedisQueueOptions {
                    url: Some(SecretValue::new("http://localhost:6379")),
                    ..RedisQueueOptions::default()
                },
                |_| None,
            )
            .err(),
            Some(QueueError::UnsupportedOption)
        );
        assert_eq!(
            RedisSettings::resolve(
                RedisQueueOptions {
                    prefix: Some("invalid prefix!".to_owned()),
                    ..RedisQueueOptions::default()
                },
                |_| None,
            )
            .err(),
            Some(QueueError::InvalidName)
        );
    }
}
