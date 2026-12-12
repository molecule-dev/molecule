use std::{num::NonZeroU16, time::Duration};

use molecule_api::{
    bond::Registry,
    cache::CacheError,
    config::CONFIG,
    secrets::{Definition, Definitions, SecretValue, environment},
};
use redis::{Client, IntoConnectionInfo, aio::ConnectionManagerConfig};

/// Publish the optional connection URL in the application's secret configuration report.
pub fn register_redis_definitions(definitions: &Definitions) {
    const LOCAL_URL: &str = "redis://localhost:6379";
    let mut definition = Definition::required(
        "REDIS_URL",
        "Redis connection URL — Redis connection string (redis:// or rediss:// for TLS). molecule.dev runs a Redis inside your app's container automatically (dev and production) — set this only to use an external/managed Redis; locally, the Docker Compose default works. Provisioned automatically in molecule.dev sandboxes.",
    );
    definition.required = false;
    definition.example = Some(LOCAL_URL.to_owned());
    definition.default = Some(SecretValue::new(LOCAL_URL));
    definitions.register(definition);
}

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
        self.raw_client_with(environment)
    }

    /// Create a raw Redis client resolving ambient defaults from the application's config bond.
    pub fn raw_client_in_registry(&self, registry: &Registry) -> Result<Client, CacheError> {
        match registry.get(CONFIG) {
            Some(config) => self.raw_client_with(|key| config.get(key)),
            None => self.raw_client(),
        }
    }

    pub fn raw_client_with(
        &self,
        read: impl Fn(&str) -> Option<SecretValue>,
    ) -> Result<Client, CacheError> {
        if let Some(url) = &self.url {
            return Client::open(url.expose()).map_err(|_| CacheError::Unavailable);
        }
        let explicit = self.host.is_some()
            || self.port.is_some()
            || self.password.is_some()
            || self.database.is_some();
        if !explicit
            && let Some(url) = read("REDIS_URL").filter(|url| !url.expose().trim().is_empty())
        {
            return Client::open(url.expose().trim()).map_err(|_| CacheError::Unavailable);
        }
        let host = self
            .host
            .clone()
            .or_else(|| {
                read("REDIS_HOST")
                    .map(|value| value.expose().trim().to_owned())
                    .filter(|value| !value.is_empty())
            })
            .unwrap_or_else(|| "localhost".to_owned());
        let port = match (
            self.port,
            read("REDIS_PORT").filter(|value| !value.expose().trim().is_empty()),
        ) {
            (Some(port), _) => port.get(),
            (None, Some(port)) => port
                .expose()
                .trim()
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
        let ambient = read("REDIS_PASSWORD");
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
