mod settings;
mod typescript;

pub use settings::{RedisOptions, register_redis_definitions};

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use molecule_api::{
    bond::Registry,
    cache::{Cache, CacheError, CacheFuture, Options},
    logger::{Console, Logger},
    process_lifecycle::Unregister,
    secrets::SecretValue,
};
use redis::aio::ConnectionManager;
use redis::{AsyncCommands, Script};
use serde_json::Value;

use crate::namespace;

const DETACH: &str = r#"
local function detach(data, index, tag_prefix)
    for _, tag in ipairs(redis.pcall('SMEMBERS', index)) do
        if string.sub(tag, 1, #tag_prefix) == tag_prefix then
            redis.pcall('SREM', tag, data)
        end
    end
    redis.call('DEL', index)
end
"#;

/// Redis-backed cache with isolated keys and atomic tag membership changes.
pub struct Redis {
    connection: Mutex<Option<ConnectionManager>>,
    namespace: String,
    typescript_compatible: bool,
    logger: Arc<dyn Logger>,
}

impl Redis {
    pub async fn open(url: &str, prefix: &str) -> Result<Self, CacheError> {
        Self::connect(
            RedisOptions {
                url: Some(SecretValue::new(url)),
                ..RedisOptions::default()
            },
            prefix,
        )
        .await
    }

    /// Open and verify a connection using explicit settings before environment defaults.
    pub async fn connect(options: RedisOptions, prefix: &str) -> Result<Self, CacheError> {
        Self::connect_namespace(options, namespace(prefix)?, false).await
    }

    /// Share entries and tag metadata with the TypeScript Redis bond using its exact key prefix.
    /// The prefix must be nonempty and should be unique to the application cache.
    /// Logical keys beginning with `_tag:` or `_tags:` are reserved for shared metadata.
    pub async fn connect_typescript(
        options: RedisOptions,
        key_prefix: &str,
    ) -> Result<Self, CacheError> {
        Self::connect_namespace(options, typescript_namespace(key_prefix)?, true).await
    }

    async fn connect_namespace(
        options: RedisOptions,
        namespace: String,
        typescript_compatible: bool,
    ) -> Result<Self, CacheError> {
        let connection =
            ConnectionManager::new_with_config(options.raw_client()?, options.manager())
                .await
                .map_err(|_| CacheError::Unavailable)?;
        Ok(Self {
            connection: Mutex::new(Some(connection)),
            namespace,
            typescript_compatible,
            logger: Arc::new(Console),
        })
    }

    /// Create a cache whose connection is opened by its first operation.
    pub fn lazy(options: RedisOptions, prefix: &str) -> Result<Self, CacheError> {
        Self::lazy_namespace(options, namespace(prefix)?, false)
    }

    /// Open the TypeScript key layout on the first cache operation.
    pub fn lazy_typescript(options: RedisOptions, key_prefix: &str) -> Result<Self, CacheError> {
        Self::lazy_namespace(options, typescript_namespace(key_prefix)?, true)
    }

    /// Resolve Redis settings from the application's configuration provider if present.
    pub fn lazy_in_registry(
        options: RedisOptions,
        prefix: &str,
        registry: &Registry,
    ) -> Result<Self, CacheError> {
        Self::lazy_with_client(
            options.raw_client_in_registry(registry)?,
            &options,
            namespace(prefix)?,
            false,
        )
    }

    /// Resolve TypeScript-compatible Redis settings from the application's configuration provider.
    pub fn lazy_typescript_in_registry(
        options: RedisOptions,
        key_prefix: &str,
        registry: &Registry,
    ) -> Result<Self, CacheError> {
        Self::lazy_with_client(
            options.raw_client_in_registry(registry)?,
            &options,
            typescript_namespace(key_prefix)?,
            true,
        )
    }

    fn lazy_namespace(
        options: RedisOptions,
        namespace: String,
        typescript_compatible: bool,
    ) -> Result<Self, CacheError> {
        Self::lazy_with_client(
            options.raw_client()?,
            &options,
            namespace,
            typescript_compatible,
        )
    }

    fn lazy_with_client(
        client: redis::Client,
        options: &RedisOptions,
        namespace: String,
        typescript_compatible: bool,
    ) -> Result<Self, CacheError> {
        tokio::runtime::Handle::try_current().map_err(|_| CacheError::Unavailable)?;
        let connection = ConnectionManager::new_lazy_with_config(client, options.manager())
            .map_err(|_| CacheError::Unavailable)?;
        Ok(Self {
            connection: Mutex::new(Some(connection)),
            namespace,
            typescript_compatible,
            logger: Arc::new(Console),
        })
    }

    /// Report unavailable reads through an application logger without including their keys or values.
    pub fn with_logger(mut self, logger: Arc<dyn Logger>) -> Self {
        self.logger = logger;
        self
    }

    /// Register an optional readiness probe and close this cache during application shutdown.
    pub fn register_lifecycle(self: &Arc<Self>, registry: &Registry) -> Option<[Unregister; 2]> {
        crate::lifecycle::register_cache(self, registry)
    }

    /// Queue readiness and shutdown if the application's lifecycle is bonded later.
    pub fn register_lifecycle_deferred(self: &Arc<Self>, registry: &Registry) -> [Unregister; 2] {
        crate::lifecycle::register_cache_deferred(self, registry)
    }

    fn connection(&self) -> Result<ConnectionManager, CacheError> {
        self.connection
            .lock()
            .expect("Redis connection lock poisoned")
            .clone()
            .ok_or(CacheError::Unavailable)
    }

    fn read_response<T, E>(&self, operation: &'static str, result: Result<T, E>) -> Option<T> {
        crate::cache_read(&*self.logger, "Redis cache read failed", operation, result)
    }

    fn data(&self, key: &str) -> String {
        let separator = if self.typescript_compatible {
            ""
        } else {
            "data:"
        };
        format!("{}{separator}{key}", self.namespace)
    }

    fn check_data_key(&self, key: &str) -> Result<(), CacheError> {
        if self.typescript_compatible && (key.starts_with("_tag:") || key.starts_with("_tags:")) {
            return Err(CacheError::InvalidNamespace);
        }
        Ok(())
    }

    fn index(&self, key: &str) -> String {
        format!("{}index:{key}", self.namespace)
    }

    fn tag(&self, tag: &str) -> String {
        let separator = if self.typescript_compatible {
            "_tag:"
        } else {
            "tag:"
        };
        format!("{}{separator}{tag}", self.namespace)
    }

    async fn delete_keys<'a>(
        &self,
        keys: impl IntoIterator<Item = &'a str>,
    ) -> Result<usize, CacheError> {
        let keys: Vec<_> = keys.into_iter().collect();
        if keys.is_empty() {
            return Ok(0);
        }
        for key in &keys {
            self.check_data_key(key)?;
        }
        let mut connection = self.connection()?;
        if self.typescript_compatible {
            return typescript::delete_many(&mut connection, &self.namespace, &keys).await;
        }
        let delete = Script::new(&format!(
            "{DETACH}{}",
            r#"
            local deleted = 0
            for i = 1, #KEYS, 2 do
                local data = KEYS[i]
                detach(data, KEYS[i + 1], ARGV[1])
                deleted = deleted + redis.call('DEL', data)
            end
            return deleted
            "#
        ));
        let mut call = delete.prepare_invoke();
        call.arg(self.tag(""));
        for key in keys {
            call.key(self.data(key)).key(self.index(key));
        }
        call.invoke_async(&mut connection)
            .await
            .map_err(|_| CacheError::Unavailable)
    }
}

fn typescript_namespace(prefix: &str) -> Result<String, CacheError> {
    if prefix.is_empty() {
        return Err(CacheError::InvalidNamespace);
    }
    Ok(prefix.to_owned())
}

impl Cache for Redis {
    fn get<'a>(&'a self, key: &'a str) -> CacheFuture<'a, Option<Value>> {
        Box::pin(async move {
            self.check_data_key(key)?;
            let Some(mut connection) = self.read_response("get", self.connection()) else {
                return Ok(None);
            };
            let value: Option<Vec<u8>> = self
                .read_response("get", connection.get(self.data(key)).await)
                .flatten();
            Ok(value.map(|value| decode(&value)))
        })
    }

    fn has<'a>(&'a self, key: &'a str) -> CacheFuture<'a, bool> {
        Box::pin(async move {
            self.check_data_key(key)?;
            let Some(mut connection) = self.read_response("has", self.connection()) else {
                return Ok(false);
            };
            Ok(self
                .read_response("has", connection.exists(self.data(key)).await)
                .unwrap_or(false))
        })
    }

    fn get_many<'a>(&'a self, keys: &'a [String]) -> CacheFuture<'a, BTreeMap<String, Value>> {
        Box::pin(async move {
            for key in keys {
                self.check_data_key(key)?;
            }
            if keys.is_empty() {
                return Ok(BTreeMap::new());
            }
            let Some(mut connection) = self.read_response("getMany", self.connection()) else {
                return Ok(BTreeMap::new());
            };
            let names = keys.iter().map(|key| self.data(key)).collect::<Vec<_>>();
            let values: Vec<Option<Vec<u8>>> = self
                .read_response("getMany", connection.mget(names).await)
                .unwrap_or_default();
            Ok(keys
                .iter()
                .zip(values)
                .filter_map(|(key, value)| Some((key.clone(), decode(&value?))))
                .collect())
        })
    }

    fn set<'a>(&'a self, key: &'a str, value: Value, options: Options) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            self.check_data_key(key)?;
            let mut connection = self.connection()?;
            let ttl = options
                .ttl
                .filter(|ttl| !ttl.is_zero())
                .map(|ttl| {
                    i64::try_from(ttl.as_millis().max(1)).map_err(|_| CacheError::InvalidExpiration)
                })
                .transpose()?
                .unwrap_or(0);
            let body = serde_json::to_vec(&value).map_err(|_| CacheError::InvalidEncoding)?;
            if self.typescript_compatible {
                return typescript::set(
                    &mut connection,
                    &self.namespace,
                    key,
                    ttl,
                    body,
                    &options.tags,
                )
                .await;
            }
            let lua = Script::new(&format!(
                "{DETACH}{}",
                r#"
                for i = 4, #ARGV do
                    local kind = redis.call('TYPE', ARGV[i]).ok
                    if kind ~= 'set' and kind ~= 'none' then
                        return redis.error_reply('WRONGTYPE cache tag key is not a set')
                    end
                end
                if ARGV[1] ~= '0' then
                    redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[1])
                else
                    redis.call('SET', KEYS[1], ARGV[2])
                end
                detach(KEYS[1], KEYS[2], ARGV[3])
                for i = 4, #ARGV do
                    redis.call('SADD', ARGV[i], KEYS[1])
                    redis.call('SADD', KEYS[2], ARGV[i])
                end
                if ARGV[1] ~= '0' then redis.call('PEXPIRE', KEYS[2], ARGV[1]) end
                return 1
            "#
            ));
            let mut call = lua.prepare_invoke();
            call.key(self.data(key))
                .key(self.index(key))
                .arg(ttl)
                .arg(body)
                .arg(self.tag(""));
            for tag in options.tags {
                call.arg(self.tag(&tag));
            }
            call.invoke_async::<()>(&mut connection)
                .await
                .map_err(|_| CacheError::Unavailable)
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> CacheFuture<'a, bool> {
        Box::pin(async move { Ok(self.delete_keys([key]).await? != 0) })
    }

    fn set_many<'a>(
        &'a self,
        entries: Vec<(String, Value)>,
        options: Options,
    ) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            for (key, _) in &entries {
                self.check_data_key(key)?;
            }
            for (key, value) in entries {
                self.set(&key, value, options.clone()).await?;
            }
            Ok(())
        })
    }

    fn delete_many<'a>(&'a self, keys: &'a [String]) -> CacheFuture<'a, usize> {
        Box::pin(self.delete_keys(keys.iter().map(String::as_str)))
    }

    fn invalidate_tag<'a>(&'a self, tag: &'a str) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            let mut connection = self.connection()?;
            if self.typescript_compatible {
                return typescript::invalidate(
                    &mut connection,
                    &self.namespace,
                    &self.tag(tag),
                    tag,
                )
                .await;
            }
            let invalidate = Script::new(&format!(
                "{DETACH}{}",
                r#"
                for _, data in ipairs(redis.call('SMEMBERS', KEYS[1])) do
                    if string.sub(data, 1, #ARGV[1]) == ARGV[1] then
                        local index = ARGV[2] .. string.sub(data, #ARGV[1] + 1)
                        if redis.pcall('SISMEMBER', index, KEYS[1]) == 1 then
                            detach(data, index, ARGV[3])
                            redis.call('DEL', data)
                        end
                    end
                end
                redis.call('DEL', KEYS[1])
                return 1
            "#
            ));
            invalidate
                .key(self.tag(tag))
                .arg(self.data(""))
                .arg(self.index(""))
                .arg(self.tag(""))
                .invoke_async::<()>(&mut connection)
                .await
                .map_err(|_| CacheError::Unavailable)
        })
    }

    fn clear(&self) -> CacheFuture<'_, ()> {
        Box::pin(async {
            let mut connection = self.connection()?;
            let mut pattern = String::with_capacity(self.namespace.len() + 1);
            for character in self.namespace.chars() {
                if matches!(character, '\\' | '*' | '?' | '[' | ']') {
                    pattern.push('\\');
                }
                pattern.push(character);
            }
            pattern.push('*');
            let mut cursor = 0;
            loop {
                let (next, keys): (u64, Vec<Vec<u8>>) = redis::cmd("SCAN")
                    .arg(cursor)
                    .arg("MATCH")
                    .arg(&pattern)
                    .arg("COUNT")
                    .arg(200)
                    .query_async(&mut connection)
                    .await
                    .map_err(|_| CacheError::Unavailable)?;
                let scoped: Vec<_> = keys
                    .iter()
                    .map(Vec::as_slice)
                    .filter(|key| key.starts_with(self.namespace.as_bytes()))
                    .collect();
                for keys in scoped.chunks(200) {
                    redis::cmd("UNLINK")
                        .arg(keys)
                        .exec_async(&mut connection)
                        .await
                        .map_err(|_| CacheError::Unavailable)?;
                }
                cursor = next;
                if cursor == 0 {
                    return Ok(());
                }
            }
        })
    }

    fn ping(&self) -> CacheFuture<'_, ()> {
        Box::pin(async {
            let mut connection = self.connection()?;
            redis::cmd("PING")
                .exec_async(&mut connection)
                .await
                .map_err(|_| CacheError::Unavailable)
        })
    }

    fn close(&self) -> CacheFuture<'_, ()> {
        Box::pin(async {
            let connection = self
                .connection
                .lock()
                .expect("Redis connection lock poisoned")
                .take();
            drop(connection);
            Ok(())
        })
    }
}

fn decode(value: &[u8]) -> Value {
    serde_json::from_slice(value)
        .unwrap_or_else(|_| String::from_utf8_lossy(value).into_owned().into())
}
