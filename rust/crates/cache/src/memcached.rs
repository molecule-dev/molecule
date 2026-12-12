mod settings;
mod typescript;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use memcache::{Client, CommandError, MemcacheError};
use molecule_api::{
    bond::Registry,
    cache::{Cache, CacheError, CacheFuture, Options},
    config::CONFIG,
    logger::{Console, Logger},
    process_lifecycle::Unregister,
    secrets::{SecretValue, environment},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::{cache_read, namespace};
use settings::Settings;
pub use settings::{MemcachedOptions, register_memcached_definitions};

const GET_BATCH_SIZE: usize = 128;

#[derive(Serialize, Deserialize)]
struct Entry {
    value: Value,
    tags: Vec<(String, String)>,
}

/// A Memcached cache whose clear and tag operations change namespace generations.
/// Old values remain subject to normal expiry and server eviction.
pub struct Memcached {
    client: Mutex<Connection>,
    namespace: Namespace,
    logger: Arc<dyn Logger>,
}

#[derive(Clone)]
enum Namespace {
    Native(String),
    Typescript(Arc<typescript::Namespace>),
}

enum Connection {
    Pending(Settings),
    Ready(Connected),
    Closed,
}

#[derive(Clone)]
enum Connected {
    Native(Client, String),
    Typescript(Arc<typescript::Clients>, Arc<typescript::Namespace>),
}

impl Memcached {
    /// Connect to the given Memcached servers with bounded socket timeouts.
    pub async fn open(servers: Vec<String>, prefix: &str) -> Result<Self, CacheError> {
        Self::connect(
            MemcachedOptions {
                servers: Some(servers.into_iter().map(SecretValue::new).collect()),
                ..MemcachedOptions::default()
            },
            prefix,
        )
        .await
    }

    pub async fn connect(options: MemcachedOptions, prefix: &str) -> Result<Self, CacheError> {
        let provider = Self::lazy(options, prefix)?;
        provider.client().await?;
        Ok(provider)
    }

    /// Resolve the cache settings and wait for the first operation to connect.
    pub fn lazy(options: MemcachedOptions, prefix: &str) -> Result<Self, CacheError> {
        Self::lazy_with_settings(options, prefix, environment)
    }

    /// Resolve the endpoint from the application's configuration provider if it has one.
    pub fn lazy_in_registry(
        options: MemcachedOptions,
        prefix: &str,
        registry: &Registry,
    ) -> Result<Self, CacheError> {
        match registry.get(CONFIG) {
            Some(config) => Self::lazy_with_settings(options, prefix, |key| config.get(key)),
            None => Self::lazy(options, prefix),
        }
    }

    /// Share data, version counters and tag logs with the TypeScript Memcached bond.
    /// Use binary connections and the default TypeScript hash ring for a host:port list.
    /// Logical keys beginning with `_tag:` or `_tags:` are reserved.
    pub fn lazy_typescript(
        options: MemcachedOptions,
        key_prefix: &str,
        registry: &Registry,
    ) -> Result<Self, CacheError> {
        let settings = match registry.get(CONFIG) {
            Some(config) => options.resolve(|key| config.get(key)),
            None => options.resolve(environment),
        }?;
        settings.require_shared_layout_support()?;
        let namespace = Arc::new(typescript::Namespace::new(key_prefix)?);
        Ok(Self::with_namespace(
            settings,
            Namespace::Typescript(namespace),
        ))
    }

    fn lazy_with_settings(
        options: MemcachedOptions,
        prefix: &str,
        read: impl Fn(&str) -> Option<SecretValue>,
    ) -> Result<Self, CacheError> {
        let namespace = Namespace::Native(namespace(prefix)?);
        Ok(Self::with_namespace(options.resolve(read)?, namespace))
    }

    fn with_namespace(settings: Settings, namespace: Namespace) -> Self {
        Self {
            namespace,
            client: Mutex::new(Connection::Pending(settings)),
            logger: Arc::new(Console),
        }
    }

    /// Route read failures through a logger while keeping key names and values private.
    pub fn with_logger(mut self, logger: Arc<dyn Logger>) -> Self {
        self.logger = logger;
        self
    }

    pub fn register_lifecycle(self: &Arc<Self>, registry: &Registry) -> Option<[Unregister; 2]> {
        crate::lifecycle::register_cache(self, registry)
    }

    /// Register the readiness and shutdown hooks before the lifecycle provider is installed.
    pub fn register_lifecycle_deferred(self: &Arc<Self>, registry: &Registry) -> [Unregister; 2] {
        crate::lifecycle::register_cache_deferred(self, registry)
    }

    async fn read_entries(&self, keys: Vec<String>) -> Result<BTreeMap<String, Value>, CacheError> {
        if keys.is_empty() {
            return Ok(BTreeMap::new());
        }
        self.run(move |connection| match connection {
            Connected::Native(client, namespace) => read_entries(&client, &namespace, keys),
            Connected::Typescript(clients, namespace) => namespace.read(&clients, keys),
        })
        .await
    }

    async fn client(&self) -> Result<Connected, CacheError> {
        let mut state = self.client.lock().await;
        let settings = match &*state {
            Connection::Ready(client) => return Ok(client.clone()),
            Connection::Closed => return Err(CacheError::Unavailable),
            Connection::Pending(settings) => settings.clone(),
        };
        let namespace = self.namespace.clone();
        let ready = tokio::task::spawn_blocking(move || match namespace {
            Namespace::Native(namespace) => Ok(Connected::Native(settings.connect()?, namespace)),
            Namespace::Typescript(namespace) => Ok(Connected::Typescript(
                Arc::new(settings.connect_typescript()?),
                namespace,
            )),
        })
        .await
        .map_err(|_| CacheError::Unavailable)??;
        *state = Connection::Ready(ready.clone());
        Ok(ready)
    }

    async fn run<T: Send + 'static>(
        &self,
        operation: impl FnOnce(Connected) -> Result<T, CacheError> + Send + 'static,
    ) -> Result<T, CacheError> {
        let client = self.client().await?;
        tokio::task::spawn_blocking(move || operation(client))
            .await
            .map_err(|_| CacheError::Unavailable)?
    }
}

impl Cache for Memcached {
    fn get<'a>(&'a self, key: &'a str) -> CacheFuture<'a, Option<Value>> {
        Box::pin(async move {
            let result = self.read_entries(vec![key.to_owned()]).await;
            Ok(
                cache_read(&*self.logger, "Memcached cache read failed", "get", result)
                    .and_then(|mut values| values.remove(key)),
            )
        })
    }

    fn has<'a>(&'a self, key: &'a str) -> CacheFuture<'a, bool> {
        Box::pin(async move {
            Ok(self
                .read_entries(vec![key.to_owned()])
                .await
                .is_ok_and(|values| values.contains_key(key)))
        })
    }

    fn get_many<'a>(&'a self, keys: &'a [String]) -> CacheFuture<'a, BTreeMap<String, Value>> {
        Box::pin(async move {
            let result = self.read_entries(keys.to_vec()).await;
            Ok(cache_read(
                &*self.logger,
                "Memcached cache read failed",
                "get_many",
                result,
            )
            .unwrap_or_default())
        })
    }

    fn set<'a>(&'a self, key: &'a str, value: Value, options: Options) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            let key = key.to_owned();
            self.run(move |connection| {
                let ttl = expiration(options.ttl)?;
                let (client, namespace) = match connection {
                    Connected::Native(client, namespace) => (client, namespace),
                    Connected::Typescript(clients, namespace) => {
                        return namespace.set(&clients, &key, &value, &options.tags, ttl);
                    }
                };
                let key = digest(&key);
                let epoch = generation(&client, &format!("{namespace}epoch"))?;
                let tags = options
                    .tags
                    .iter()
                    .map(|tag| {
                        let key = format!("{namespace}{epoch}:tag:{}", digest(tag));
                        let active = generation(&client, &key)?;
                        Ok((key, active))
                    })
                    .collect::<Result<_, CacheError>>()?;
                let body = serde_json::to_vec(&Entry { value, tags })
                    .map_err(|_| CacheError::InvalidEncoding)?;
                client
                    .set(
                        &format!("{namespace}{epoch}:data:{key}"),
                        body.as_slice(),
                        ttl,
                    )
                    .map_err(|_| CacheError::Unavailable)
            })
            .await
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> CacheFuture<'a, bool> {
        Box::pin(async move {
            let key = key.to_owned();
            let result = self
                .run(move |connection| {
                    let (client, namespace) = match connection {
                        Connected::Native(client, namespace) => (client, namespace),
                        Connected::Typescript(clients, namespace) => {
                            return namespace.delete(&clients, &key);
                        }
                    };
                    let key = digest(&key);
                    let epoch = generation(&client, &format!("{namespace}epoch"))?;
                    client
                        .delete(&format!("{namespace}{epoch}:data:{key}"))
                        .map_err(|_| CacheError::Unavailable)
                })
                .await;
            if matches!(self.namespace, Namespace::Typescript(_)) {
                return Ok(
                    cache_read(&*self.logger, "Memcached delete failed", "delete", result)
                        .unwrap_or(false),
                );
            }
            result
        })
    }

    fn invalidate_tag<'a>(&'a self, tag: &'a str) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            let tag = tag.to_owned();
            let result = self
                .run(move |connection| {
                    let (client, namespace) = match connection {
                        Connected::Native(client, namespace) => (client, namespace),
                        Connected::Typescript(clients, namespace) => {
                            return namespace.invalidate(&clients, &tag);
                        }
                    };
                    let tag = digest(&tag);
                    let epoch = generation(&client, &format!("{namespace}epoch"))?;
                    client
                        .set(
                            &format!("{namespace}{epoch}:tag:{tag}"),
                            Uuid::new_v4().to_string().as_str(),
                            0,
                        )
                        .map_err(|_| CacheError::Unavailable)
                })
                .await;
            if matches!(self.namespace, Namespace::Typescript(_)) {
                cache_read(
                    &*self.logger,
                    "Memcached tag invalidation failed",
                    "invalidate_tag",
                    result,
                );
                return Ok(());
            }
            result
        })
    }

    fn clear(&self) -> CacheFuture<'_, ()> {
        Box::pin(async {
            self.run(|connection| {
                let (client, namespace) = match connection {
                    Connected::Native(client, namespace) => (client, namespace),
                    Connected::Typescript(clients, namespace) => return namespace.clear(&clients),
                };
                client
                    .set(
                        &format!("{namespace}epoch"),
                        Uuid::new_v4().to_string().as_str(),
                        0,
                    )
                    .map_err(|_| CacheError::Unavailable)
            })
            .await
        })
    }

    fn ping(&self) -> CacheFuture<'_, ()> {
        Box::pin(async {
            self.run(|connection| match connection {
                Connected::Native(client, _) => client
                    .version()
                    .map(|_| ())
                    .map_err(|_| CacheError::Unavailable),
                Connected::Typescript(clients, _) => clients.ping(),
            })
            .await
        })
    }

    fn close(&self) -> CacheFuture<'_, ()> {
        Box::pin(async {
            *self.client.lock().await = Connection::Closed;
            Ok(())
        })
    }
}

fn read_entries(
    client: &Client,
    namespace: &str,
    input: Vec<String>,
) -> Result<BTreeMap<String, Value>, CacheError> {
    let epoch = client
        .get::<String>(&format!("{namespace}epoch"))
        .map_err(|_| CacheError::Unavailable)?;
    let Some(epoch) = epoch.filter(|epoch| Uuid::parse_str(epoch).is_ok()) else {
        return Ok(BTreeMap::new());
    };
    let keys = input
        .into_iter()
        .map(|key| {
            let storage = format!("{namespace}{epoch}:data:{}", digest(&key));
            (key, storage)
        })
        .collect::<BTreeMap<_, _>>();
    let tag_namespace = format!("{namespace}{epoch}:tag:");
    let mut raw = HashMap::new();
    let storage_keys = keys.values().map(String::as_str).collect::<Vec<_>>();
    for batch in storage_keys.chunks(GET_BATCH_SIZE) {
        raw.extend(
            client
                .gets::<Vec<u8>>(batch)
                .map_err(|_| CacheError::Unavailable)?,
        );
    }
    let entries = keys
        .into_iter()
        .filter_map(|(key, storage)| {
            let entry: Entry = serde_json::from_slice(raw.get(&storage)?).ok()?;
            entry
                .tags
                .iter()
                .all(|(tag, _)| tag.starts_with(&tag_namespace))
                .then_some((key, entry))
        })
        .collect::<Vec<_>>();
    let tags = entries
        .iter()
        .flat_map(|(_, entry)| entry.tags.iter().map(|(name, _)| name.as_str()))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let mut active = HashMap::new();
    for batch in tags.chunks(GET_BATCH_SIZE) {
        active.extend(
            client
                .gets::<String>(batch)
                .map_err(|_| CacheError::Unavailable)?,
        );
    }
    Ok(entries
        .into_iter()
        .filter_map(|(key, entry)| {
            let valid = entry
                .tags
                .iter()
                .all(|(tag, generation)| active.get(tag) == Some(generation));
            valid.then_some((key, entry.value))
        })
        .collect())
}

fn digest(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

fn generation(client: &Client, key: &str) -> Result<String, CacheError> {
    if let Some(value) = client
        .get::<String>(key)
        .map_err(|_| CacheError::Unavailable)?
    {
        Uuid::parse_str(&value).map_err(|_| CacheError::InvalidEncoding)?;
        return Ok(value);
    }
    let next = Uuid::new_v4().to_string();
    match client.add(key, next.as_str(), 0) {
        Ok(()) => Ok(next),
        Err(MemcacheError::CommandError(CommandError::KeyExists)) => {
            let value = client
                .get::<String>(key)
                .map_err(|_| CacheError::Unavailable)?
                .ok_or(CacheError::Unavailable)?;
            Uuid::parse_str(&value).map_err(|_| CacheError::InvalidEncoding)?;
            Ok(value)
        }
        Err(_) => Err(CacheError::Unavailable),
    }
}

fn expiration(ttl: Option<Duration>) -> Result<u32, CacheError> {
    let Some(ttl) = ttl else {
        return Ok(0);
    };
    let seconds = ttl
        .as_secs()
        .saturating_add(u64::from(ttl.subsec_nanos() > 0));
    let expiration = if seconds <= 30 * 24 * 60 * 60 {
        seconds
    } else {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| CacheError::InvalidExpiration)?
            .as_secs()
            .checked_add(seconds)
            .ok_or(CacheError::InvalidExpiration)?
    };
    u32::try_from(expiration).map_err(|_| CacheError::InvalidExpiration)
}
