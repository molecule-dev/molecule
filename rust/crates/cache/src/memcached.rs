use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use memcache::{Client, CommandError, MemcacheError};
use molecule_api::cache::{Cache, CacheError, CacheFuture, Options};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::namespace;

#[derive(Serialize, Deserialize)]
struct Entry {
    value: Value,
    tags: Vec<(String, String)>,
}

/// A Memcached cache whose clear and tag operations change namespace generations.
/// Old values remain subject to normal expiry and server eviction.
pub struct Memcached {
    client: Mutex<Option<Client>>,
    namespace: String,
}

impl Memcached {
    /// Connect to the given Memcached servers with bounded socket timeouts.
    pub async fn open(servers: Vec<String>, prefix: &str) -> Result<Self, CacheError> {
        let namespace = namespace(prefix)?;
        let client = tokio::task::spawn_blocking(move || {
            let mut builder = Client::builder()
                .with_connection_timeout(Duration::from_secs(3))
                .with_read_timeout(Duration::from_secs(2))
                .with_write_timeout(Duration::from_secs(2));
            for server in servers {
                builder = builder
                    .add_server(server.as_str())
                    .map_err(|_| CacheError::Unavailable)?;
            }
            builder.build().map_err(|_| CacheError::Unavailable)
        })
        .await
        .map_err(|_| CacheError::Unavailable)??;
        Ok(Self {
            client: Mutex::new(Some(client)),
            namespace,
        })
    }

    async fn run<T: Send + 'static>(
        &self,
        operation: impl FnOnce(Client, String) -> Result<T, CacheError> + Send + 'static,
    ) -> Result<T, CacheError> {
        let client = self
            .client
            .lock()
            .expect("Memcached connection lock poisoned")
            .clone()
            .ok_or(CacheError::Unavailable)?;
        let namespace = self.namespace.clone();
        tokio::task::spawn_blocking(move || operation(client, namespace))
            .await
            .map_err(|_| CacheError::Unavailable)?
    }
}

impl Cache for Memcached {
    fn get<'a>(&'a self, key: &'a str) -> CacheFuture<'a, Option<Value>> {
        Box::pin(async move {
            let key = digest(key);
            let found = self
                .run(move |client, namespace| {
                    let epoch: Option<String> = client
                        .get(&format!("{namespace}epoch"))
                        .map_err(|_| CacheError::Unavailable)?;
                    let Some(epoch) = epoch.filter(|epoch| Uuid::parse_str(epoch).is_ok()) else {
                        return Ok(None);
                    };
                    let Some(raw) = client
                        .get::<Vec<u8>>(&format!("{namespace}{epoch}:data:{key}"))
                        .map_err(|_| CacheError::Unavailable)?
                    else {
                        return Ok(None);
                    };
                    let entry: Entry =
                        serde_json::from_slice(&raw).map_err(|_| CacheError::InvalidEncoding)?;
                    if entry.tags.is_empty() {
                        return Ok(Some(entry.value));
                    }
                    let tag_namespace = format!("{namespace}{epoch}:tag:");
                    if entry
                        .tags
                        .iter()
                        .any(|(key, _)| !key.starts_with(&tag_namespace))
                    {
                        return Ok(None);
                    }
                    let tags = entry
                        .tags
                        .iter()
                        .map(|(key, _)| key.as_str())
                        .collect::<Vec<_>>();
                    let active = client
                        .gets::<String>(&tags)
                        .map_err(|_| CacheError::Unavailable)?;
                    Ok(entry
                        .tags
                        .iter()
                        .all(|(key, expected)| active.get(key) == Some(expected))
                        .then_some(entry.value))
                })
                .await
                .unwrap_or_default();
            Ok(found)
        })
    }

    fn set<'a>(&'a self, key: &'a str, value: Value, options: Options) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            let key = digest(key);
            self.run(move |client, namespace| {
                let ttl = expiration(options.ttl)?;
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
            let key = digest(key);
            self.run(move |client, namespace| {
                let epoch = generation(&client, &format!("{namespace}epoch"))?;
                client
                    .delete(&format!("{namespace}{epoch}:data:{key}"))
                    .map_err(|_| CacheError::Unavailable)
            })
            .await
        })
    }

    fn invalidate_tag<'a>(&'a self, tag: &'a str) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            let tag = digest(tag);
            self.run(move |client, namespace| {
                let epoch = generation(&client, &format!("{namespace}epoch"))?;
                client
                    .set(
                        &format!("{namespace}{epoch}:tag:{tag}"),
                        Uuid::new_v4().to_string().as_str(),
                        0,
                    )
                    .map_err(|_| CacheError::Unavailable)
            })
            .await
        })
    }

    fn clear(&self) -> CacheFuture<'_, ()> {
        Box::pin(async {
            self.run(|client, namespace| {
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
            self.run(|client, _| {
                client
                    .version()
                    .map(|_| ())
                    .map_err(|_| CacheError::Unavailable)
            })
            .await
        })
    }

    fn close(&self) -> CacheFuture<'_, ()> {
        Box::pin(async {
            let client = self
                .client
                .lock()
                .expect("Memcached connection lock poisoned")
                .take();
            drop(client);
            Ok(())
        })
    }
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
