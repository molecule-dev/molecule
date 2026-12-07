use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::Duration;

use molecule_api::cache::{Cache, CacheError, CacheFuture, Options};
use redis::aio::{ConnectionManager, ConnectionManagerConfig};
use redis::{AsyncCommands, Script};
use serde_json::Value;

use crate::namespace;

const DETACH: &str = r#"
local function detach(data, index)
    for _, tag in ipairs(redis.call('SMEMBERS', index)) do
        redis.call('SREM', tag, data)
    end
    redis.call('DEL', index)
end
"#;

/// Redis-backed cache with isolated keys and atomic tag membership changes.
pub struct Redis {
    connection: Mutex<Option<ConnectionManager>>,
    namespace: String,
}

impl Redis {
    pub async fn open(url: &str, prefix: &str) -> Result<Self, CacheError> {
        let namespace = namespace(prefix)?;
        let client = redis::Client::open(url).map_err(|_| CacheError::Unavailable)?;
        let config = ConnectionManagerConfig::new()
            .set_connection_timeout(Some(Duration::from_secs(3)))
            .set_response_timeout(Some(Duration::from_secs(2)));
        let connection = ConnectionManager::new_with_config(client, config)
            .await
            .map_err(|_| CacheError::Unavailable)?;
        Ok(Self {
            connection: Mutex::new(Some(connection)),
            namespace,
        })
    }

    fn connection(&self) -> Result<ConnectionManager, CacheError> {
        self.connection
            .lock()
            .expect("Redis connection lock poisoned")
            .clone()
            .ok_or(CacheError::Unavailable)
    }

    fn data(&self, key: &str) -> String {
        format!("{}data:{key}", self.namespace)
    }

    fn index(&self, key: &str) -> String {
        format!("{}index:{key}", self.namespace)
    }

    fn tag(&self, tag: &str) -> String {
        format!("{}tag:{tag}", self.namespace)
    }
}

impl Cache for Redis {
    fn get<'a>(&'a self, key: &'a str) -> CacheFuture<'a, Option<Value>> {
        Box::pin(async move {
            let Ok(mut connection) = self.connection() else {
                return Ok(None);
            };
            let value: Option<Vec<u8>> = connection.get(self.data(key)).await.unwrap_or_default();
            Ok(value.and_then(|value| serde_json::from_slice(&value).ok()))
        })
    }

    fn get_many<'a>(&'a self, keys: &'a [String]) -> CacheFuture<'a, BTreeMap<String, Value>> {
        Box::pin(async move {
            let Ok(mut connection) = self.connection() else {
                return Ok(BTreeMap::new());
            };
            if keys.is_empty() {
                return Ok(BTreeMap::new());
            }
            let names = keys.iter().map(|key| self.data(key)).collect::<Vec<_>>();
            let values: Vec<Option<Vec<u8>>> = connection.mget(names).await.unwrap_or_default();
            Ok(keys
                .iter()
                .zip(values)
                .filter_map(|(key, value)| {
                    Some((key.clone(), serde_json::from_slice(&value?).ok()?))
                })
                .collect())
        })
    }

    fn set<'a>(&'a self, key: &'a str, value: Value, options: Options) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            let mut connection = self.connection()?;
            let ttl = options
                .ttl
                .filter(|ttl| !ttl.is_zero())
                .map(|ttl| {
                    u64::try_from(ttl.as_millis().max(1)).map_err(|_| CacheError::InvalidExpiration)
                })
                .transpose()?
                .unwrap_or(0);
            let body = serde_json::to_vec(&value).map_err(|_| CacheError::InvalidEncoding)?;
            let lua = Script::new(&format!(
                "{DETACH}{}",
                r#"
                detach(KEYS[1], KEYS[2])
                if ARGV[1] ~= '0' then
                    redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[1])
                else
                    redis.call('SET', KEYS[1], ARGV[2])
                end
                for i = 3, #ARGV do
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
                .arg(body);
            for tag in options.tags {
                call.arg(self.tag(&tag));
            }
            call.invoke_async::<()>(&mut connection)
                .await
                .map_err(|_| CacheError::Unavailable)
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> CacheFuture<'a, bool> {
        Box::pin(async move {
            let mut connection = self.connection()?;
            let delete = Script::new(&format!(
                "{DETACH}{}",
                "detach(KEYS[1], KEYS[2]); return redis.call('DEL', KEYS[1])"
            ));
            delete
                .key(self.data(key))
                .key(self.index(key))
                .invoke_async(&mut connection)
                .await
                .map_err(|_| CacheError::Unavailable)
        })
    }

    fn invalidate_tag<'a>(&'a self, tag: &'a str) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            let mut connection = self.connection()?;
            let invalidate = Script::new(&format!(
                "{DETACH}{}",
                r#"
                for _, data in ipairs(redis.call('SMEMBERS', KEYS[1])) do
                    if string.sub(data, 1, #ARGV[1]) == ARGV[1] then
                        local index = ARGV[2] .. string.sub(data, #ARGV[1] + 1)
                        if redis.call('SISMEMBER', index, KEYS[1]) == 1 then
                            detach(data, index)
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
                .invoke_async::<()>(&mut connection)
                .await
                .map_err(|_| CacheError::Unavailable)
        })
    }

    fn clear(&self) -> CacheFuture<'_, ()> {
        Box::pin(async {
            let mut connection = self.connection()?;
            let pattern = format!("{}*", self.namespace);
            let mut cursor = 0;
            loop {
                let (next, keys): (u64, Vec<String>) = redis::cmd("SCAN")
                    .arg(cursor)
                    .arg("MATCH")
                    .arg(&pattern)
                    .arg("COUNT")
                    .arg(200)
                    .query_async(&mut connection)
                    .await
                    .map_err(|_| CacheError::Unavailable)?;
                for keys in keys.chunks(200) {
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
