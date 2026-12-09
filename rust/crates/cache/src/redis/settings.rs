use std::{num::NonZeroU16, time::Duration};

use molecule_api::{cache::CacheError, secrets::SecretValue};
use redis::{Client, IntoConnectionInfo, aio::ConnectionManagerConfig};

/// Redis connection settings. Explicit addresses override ambient connection variables.
#[derive(Clone, Default)]
pub struct RedisOptions {
    pub url: Option<SecretValue>,
    pub host: Option<String>,
    pub port: Option<NonZeroU16>,
    pub password: Option<SecretValue>,
    pub database: Option<u32>,
    pub command_timeout: Option<Duration>,
    pub connection_timeout: Option<Duration>,
    pub connection_retries: Option<usize>,
}

impl RedisOptions {
    /// Create a raw Redis client without opening a connection.
    pub fn raw_client(&self) -> Result<Client, CacheError> {
        if let Some(url) = &self.url {
            return Client::open(url.expose()).map_err(|_| CacheError::Unavailable);
        }
        let explicit = self.host.is_some()
            || self.port.is_some()
            || self.password.is_some()
            || self.database.is_some();
        if !explicit
            && let Some(url) = std::env::var("REDIS_URL")
                .ok()
                .filter(|url| !url.is_empty())
        {
            return Client::open(url).map_err(|_| CacheError::Unavailable);
        }
        let host = self
            .host
            .clone()
            .or_else(|| std::env::var("REDIS_HOST").ok())
            .unwrap_or_else(|| "localhost".to_owned());
        let port = match (self.port, std::env::var("REDIS_PORT").ok()) {
            (Some(port), _) => port.get(),
            (None, Some(port)) => port
                .parse::<NonZeroU16>()
                .map_err(|_| CacheError::Unavailable)?
                .get(),
            (None, None) => 6379,
        };
        let config = (host, port)
            .into_connection_info()
            .map_err(|_| CacheError::Unavailable)?;
        let mut auth = config
            .redis_settings()
            .clone()
            .set_db(i64::from(self.database.unwrap_or_default()));
        let ambient = std::env::var("REDIS_PASSWORD").ok().map(SecretValue::new);
        if let Some(password) = self
            .password
            .as_ref()
            .or(ambient.as_ref())
            .filter(|password| !password.expose().is_empty())
        {
            auth = auth.set_password(password.expose());
        }
        Client::open(config.set_redis_settings(auth)).map_err(|_| CacheError::Unavailable)
    }

    pub(super) fn manager(&self) -> ConnectionManagerConfig {
        let mut manager = ConnectionManagerConfig::new()
            .set_connection_timeout(Some(
                self.connection_timeout.unwrap_or(Duration::from_secs(3)),
            ))
            .set_response_timeout(Some(self.command_timeout.unwrap_or(Duration::from_secs(2))));
        if let Some(retries) = self.connection_retries {
            manager = manager.set_number_of_retries(retries);
        }
        manager
    }
}
