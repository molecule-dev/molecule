use std::num::{NonZeroU16, NonZeroU32};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use molecule_api::logger::{Console, Entry, Level, Logger};
use molecule_api::rate_limit::{Decision, Limit, Limiter, Options, Override, RateLimitError};
use molecule_api::secrets::SecretValue;
use redis::aio::{ConnectionManager, ConnectionManagerConfig};
use redis::{AsyncCommands, Client, IntoConnectionInfo, Script};
use serde_json::Map;
use uuid::Uuid;

use crate::{decision, end};

const MAX_ATOMIC_COST: u32 = 1_000;
const CONSUME: &str = r#"
    local cutoff = ARGV[1]
    local now = ARGV[2]
    local max = tonumber(ARGV[3])
    local cost = tonumber(ARGV[4])
    redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, cutoff)
    local count = redis.call('ZCARD', KEYS[1])
    if cost > max - count then return {0, count} end
    for i = 1, cost do
        redis.call('ZADD', KEYS[1], now, ARGV[6] .. ':' .. i)
    end
    redis.call('PEXPIRE', KEYS[1], ARGV[5])
    return {1, count + cost}
"#;

/// Admission behavior during Redis failures. Closed is the default.
#[derive(Clone, Copy, Debug, Default)]
pub enum FailMode {
    Open,
    #[default]
    Closed,
}

/// Connection and namespace settings for the Redis rate-limiter bond.
#[derive(Default)]
pub struct RedisOptions {
    pub url: Option<SecretValue>,
    pub host: Option<String>,
    pub port: Option<NonZeroU16>,
    pub password: Option<SecretValue>,
    pub database: Option<u32>,
    pub key_prefix: Option<String>,
    pub fail_mode: Option<FailMode>,
}

impl RedisOptions {
    fn client(
        &self,
        read: &impl Fn(&str) -> Option<SecretValue>,
    ) -> Result<Client, RateLimitError> {
        let url = self.url.clone().or_else(|| read("REDIS_URL"));
        if let Some(url) = url.filter(|url| !url.expose().is_empty()) {
            return Client::open(url.expose()).map_err(|_| RateLimitError::Unavailable);
        }
        let host = self
            .host
            .clone()
            .or_else(|| read("REDIS_HOST").map(|value| value.expose().to_owned()))
            .unwrap_or_else(|| "localhost".to_owned());
        let port = match self.port {
            Some(port) => port.get(),
            None => read("REDIS_PORT")
                .map(|value| value.expose().parse::<NonZeroU16>().map(NonZeroU16::get))
                .transpose()
                .map_err(|_| RateLimitError::Unavailable)?
                .unwrap_or(6379),
        };
        let connection = (host, port)
            .into_connection_info()
            .map_err(|_| RateLimitError::Unavailable)?;
        let mut settings = connection
            .redis_settings()
            .clone()
            .set_db(i64::from(self.database.unwrap_or_default()));
        if let Some(password) = self
            .password
            .clone()
            .or_else(|| read("REDIS_PASSWORD"))
            .filter(|password| !password.expose().is_empty())
        {
            settings = settings.set_password(password.expose());
        }
        Client::open(connection.set_redis_settings(settings))
            .map_err(|_| RateLimitError::Unavailable)
    }
}

/// Atomic Redis sliding-window limiter. Each instance has its own configuration.
pub struct Redis {
    connection: ConnectionManager,
    prefix: String,
    fail_mode: FailMode,
    options: RwLock<Options>,
    logger: Arc<dyn Logger>,
}

impl Redis {
    /// Connect to a Redis instance. The supplied prefix scopes every sorted-set key.
    pub async fn open(
        url: &str,
        prefix: &str,
        fail_mode: FailMode,
        options: Options,
    ) -> Result<Self, RateLimitError> {
        let client = Client::open(url).map_err(|_| RateLimitError::Unavailable)?;
        Self::open_client(client, prefix.to_owned(), fail_mode, options).await
    }

    /// Connect with explicit settings and Redis environment defaults.
    pub async fn connect(options: RedisOptions, limit: Options) -> Result<Self, RateLimitError> {
        Self::connect_with_settings(options, limit, |key| {
            std::env::var(key).ok().map(SecretValue::new)
        })
        .await
    }

    /// Resolve Redis settings from an application-owned source.
    pub async fn connect_with_settings(
        options: RedisOptions,
        limit: Options,
        read: impl Fn(&str) -> Option<SecretValue>,
    ) -> Result<Self, RateLimitError> {
        let (client, prefix, fail_mode) = Self::connection_settings(options, &read)?;
        Self::open_client(client, prefix, fail_mode, limit).await
    }

    /// Configure a limiter without dialing Redis until the first operation.
    /// An unavailable server is handled by the configured failure policy from the first decision.
    pub fn lazy_with_settings(
        options: RedisOptions,
        limit: Options,
        read: impl Fn(&str) -> Option<SecretValue>,
    ) -> Result<Self, RateLimitError> {
        let (client, prefix, fail_mode) = Self::connection_settings(options, &read)?;
        let connection = ConnectionManager::new_lazy_with_config(client, manager_config())
            .map_err(|_| RateLimitError::Unavailable)?;
        Ok(Self::from_manager(connection, prefix, fail_mode, limit))
    }

    fn connection_settings(
        options: RedisOptions,
        read: &impl Fn(&str) -> Option<SecretValue>,
    ) -> Result<(Client, String, FailMode), RateLimitError> {
        let client = options.client(read)?;
        let prefix = options.key_prefix.unwrap_or_else(|| "rl:".to_owned());
        let fail_mode = options.fail_mode.unwrap_or_else(|| {
            if read("REDIS_RATE_LIMIT_FAIL_MODE").is_some_and(|mode| mode.expose() == "open") {
                FailMode::Open
            } else {
                FailMode::Closed
            }
        });
        Ok((client, prefix, fail_mode))
    }

    async fn open_client(
        client: Client,
        prefix: String,
        fail_mode: FailMode,
        options: Options,
    ) -> Result<Self, RateLimitError> {
        let connection = ConnectionManager::new_with_config(client, manager_config())
            .await
            .map_err(|_| RateLimitError::Unavailable)?;
        Ok(Self::from_manager(connection, prefix, fail_mode, options))
    }

    fn from_manager(
        connection: ConnectionManager,
        prefix: String,
        fail_mode: FailMode,
        options: Options,
    ) -> Self {
        Self {
            connection,
            prefix,
            fail_mode,
            options: RwLock::new(options),
            logger: Arc::new(Console),
        }
    }

    /// Send backend error reports to the application's structured logger.
    pub fn with_logger(mut self, logger: Arc<dyn Logger>) -> Self {
        self.logger = logger;
        self
    }

    fn snapshot(&self, key: &str, overrides: Override) -> Result<(String, Limit), RateLimitError> {
        let options = self
            .options
            .read()
            .map_err(|_| RateLimitError::Unavailable)?;
        Ok((
            format!("{}{}", self.prefix, options.key(key)),
            overrides.apply(options.limit),
        ))
    }

    fn report(&self, level: Level, operation: &'static str) {
        let policy = match self.fail_mode {
            FailMode::Open => "open",
            FailMode::Closed => "closed",
        };
        self.logger.emit(Entry {
            level,
            message: "Redis rate limiter operation failed",
            fields: &Map::from_iter([
                ("operation".to_owned(), operation.into()),
                ("fail_mode".to_owned(), policy.into()),
            ]),
        });
    }

    async fn count_in_window(&self, key: &str, cutoff: i64) -> redis::RedisResult<u32> {
        let (_, count): (u64, u64) = redis::pipe()
            .cmd("ZREMRANGEBYSCORE")
            .arg(key)
            .arg(0)
            .arg(cutoff)
            .cmd("ZCARD")
            .arg(key)
            .query_async(&mut self.connection.clone())
            .await?;
        Ok(u32::try_from(count).unwrap_or(u32::MAX))
    }

    fn failure(
        &self,
        operation: &'static str,
        cost: u32,
        now: DateTime<Utc>,
        limit: Limit,
    ) -> Decision {
        self.report(Level::Error, operation);
        let count = match self.fail_mode {
            FailMode::Open => 0,
            FailMode::Closed => limit.max,
        };
        decision(
            count,
            cost <= limit.max - count,
            now,
            end(now, limit),
            limit,
        )
    }
}

fn manager_config() -> ConnectionManagerConfig {
    ConnectionManagerConfig::new()
        .set_connection_timeout(Some(Duration::from_secs(3)))
        .set_response_timeout(Some(Duration::from_secs(2)))
}

#[async_trait]
impl Limiter for Redis {
    async fn check(&self, key: &str) -> Result<Decision, RateLimitError> {
        let (key, limit) = self.snapshot(key, Override::default())?;
        let now = Utc::now();
        let cutoff = now.timestamp_millis() - i64::from(limit.window_ms.get());
        Ok(match self.count_in_window(&key, cutoff).await {
            Ok(count) => decision(count, count < limit.max, now, end(now, limit), limit),
            Err(_) => self.failure("check", 1, now, limit),
        })
    }

    async fn remaining(&self, key: &str) -> Result<u32, RateLimitError> {
        let (key, limit) = self.snapshot(key, Override::default())?;
        let now = Utc::now();
        let cutoff = now.timestamp_millis() - i64::from(limit.window_ms.get());
        Ok(match self.count_in_window(&key, cutoff).await {
            Ok(count) => limit.max.saturating_sub(count),
            Err(_) => self.failure("getRemaining", 1, now, limit).remaining,
        })
    }

    async fn consume(
        &self,
        key: &str,
        cost: NonZeroU32,
        overrides: Override,
    ) -> Result<Decision, RateLimitError> {
        let (key, limit) = self.snapshot(key, overrides)?;
        let cost = cost.get();
        if cost > MAX_ATOMIC_COST && cost <= limit.max {
            return Err(RateLimitError::InvalidCost);
        }
        let now = Utc::now();
        let cutoff = now.timestamp_millis() - i64::from(limit.window_ms.get());
        let reply: redis::RedisResult<(u8, u64)> = Script::new(CONSUME)
            .key(key)
            .arg(cutoff)
            .arg(now.timestamp_millis())
            .arg(limit.max)
            .arg(cost)
            .arg(limit.window_ms.get())
            .arg(Uuid::new_v4().to_string())
            .invoke_async(&mut self.connection.clone())
            .await;
        let (allowed, count) = match reply {
            Ok((0, count)) => (false, u32::try_from(count).unwrap_or(u32::MAX)),
            Ok((1, count)) if (u64::from(cost)..=u64::from(limit.max)).contains(&count) => {
                (true, count as u32)
            }
            _ => return Ok(self.failure("consume", cost, now, limit)),
        };
        Ok(decision(count, allowed, now, end(now, limit), limit))
    }

    async fn reset(&self, key: &str) -> Result<(), RateLimitError> {
        let (key, _) = self.snapshot(key, Override::default())?;
        self.connection
            .clone()
            .del::<_, ()>(key)
            .await
            .map_err(|_| {
                self.report(Level::Error, "reset");
                RateLimitError::Unavailable
            })
    }

    async fn refund(&self, key: &str, cost: u32) -> Result<(), RateLimitError> {
        if cost == 0 {
            return Ok(());
        }
        let (key, _) = self.snapshot(key, Override::default())?;
        let result = redis::cmd("ZREMRANGEBYRANK")
            .arg(key)
            .arg(-i64::from(cost))
            .arg(-1)
            .query_async::<()>(&mut self.connection.clone())
            .await;
        if result.is_err() {
            self.report(Level::Warn, "refund");
        }
        Ok(())
    }

    fn configure(&self, options: Options) {
        if let Ok(mut current) = self.options.write() {
            *current = options;
        }
    }
}
