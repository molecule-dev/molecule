use std::{net::Ipv6Addr, num::NonZeroU16, time::Duration};

use memcache::Client;
use molecule_api::{cache::CacheError, secrets::SecretValue};

/// Explicit servers take precedence over a host and port, which override the ambient server list.
#[derive(Clone, Default)]
pub struct MemcachedOptions {
    pub servers: Option<Vec<SecretValue>>,
    pub host: Option<String>,
    pub port: Option<NonZeroU16>,
    pub connection_timeout: Option<Duration>,
    pub read_timeout: Option<Duration>,
    pub write_timeout: Option<Duration>,
}

#[derive(Clone)]
pub(super) struct Settings {
    servers: Vec<SecretValue>,
    connection_timeout: Duration,
    read_timeout: Duration,
    write_timeout: Duration,
}

impl MemcachedOptions {
    pub(super) fn resolve(
        self,
        read: impl Fn(&str) -> Option<SecretValue>,
    ) -> Result<Settings, CacheError> {
        let explicit_target = self.host.is_some() || self.port.is_some();
        let servers = match self.servers {
            Some(servers) => servers,
            None if !explicit_target => {
                match read("MEMCACHED_SERVERS").filter(|value| !value.expose().trim().is_empty()) {
                    Some(servers) => servers.expose().split(',').map(SecretValue::new).collect(),
                    None => vec![address(self.host, self.port, &read)?],
                }
            }
            None => vec![address(self.host, self.port, &read)?],
        };
        if servers.is_empty() || servers.iter().any(|value| value.expose().trim().is_empty()) {
            return Err(CacheError::Unavailable);
        }
        Ok(Settings {
            servers,
            connection_timeout: self.connection_timeout.unwrap_or(Duration::from_secs(3)),
            read_timeout: self.read_timeout.unwrap_or(Duration::from_secs(2)),
            write_timeout: self.write_timeout.unwrap_or(Duration::from_secs(2)),
        })
    }
}

impl Settings {
    pub(super) fn require_shared_layout_support(&self) -> Result<(), CacheError> {
        if self.servers.len() != 1
            || self.servers.iter().any(|server| {
                server.expose().split_once('?').is_some_and(|(_, query)| {
                    query.split('&').any(|option| option == "protocol=ascii")
                })
            })
        {
            return Err(CacheError::InvalidNamespace);
        }
        Ok(())
    }

    pub(super) fn connect(self) -> Result<Client, CacheError> {
        let mut builder = Client::builder()
            .with_connection_timeout(self.connection_timeout)
            .with_read_timeout(self.read_timeout)
            .with_write_timeout(self.write_timeout);
        for server in &self.servers {
            let raw = server.expose().trim();
            let url = if raw.contains("://") {
                SecretValue::new(raw)
            } else {
                SecretValue::new(format!("memcache://{raw}"))
            };
            builder = builder
                .add_server(url.expose())
                .map_err(|_| CacheError::Unavailable)?;
        }
        builder.build().map_err(|_| CacheError::Unavailable)
    }
}

fn address(
    host: Option<String>,
    port: Option<NonZeroU16>,
    read: &impl Fn(&str) -> Option<SecretValue>,
) -> Result<SecretValue, CacheError> {
    let host = host
        .or_else(|| read("MEMCACHED_HOST").map(|value| value.expose().to_owned()))
        .unwrap_or_else(|| "localhost".to_owned());
    let port = match port {
        Some(port) => port.get(),
        None => read("MEMCACHED_PORT")
            .map(|value| value.expose().parse::<NonZeroU16>().map(NonZeroU16::get))
            .transpose()
            .map_err(|_| CacheError::Unavailable)?
            .unwrap_or(11211),
    };
    let host = host.trim();
    if host.is_empty() {
        return Err(CacheError::Unavailable);
    }
    let endpoint = if host.parse::<Ipv6Addr>().is_ok() {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    Ok(SecretValue::new(endpoint))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memcached_resolves_explicit_and_ambient_server_options_in_order() {
        let ambient = |key: &str| match key {
            "MEMCACHED_SERVERS" => Some(SecretValue::new(
                "rust-cache-first:11211,rust-cache-second:11212",
            )),
            "MEMCACHED_HOST" => Some(SecretValue::new("rust-cache-host")),
            "MEMCACHED_PORT" => Some(SecretValue::new("11213")),
            _ => None,
        };
        let locations = |options: MemcachedOptions| {
            options
                .resolve(ambient)
                .unwrap()
                .servers
                .into_iter()
                .map(|value| value.expose().to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            locations(MemcachedOptions::default()),
            ["rust-cache-first:11211", "rust-cache-second:11212"]
        );
        assert_eq!(
            locations(MemcachedOptions {
                host: Some("::1".into()),
                ..MemcachedOptions::default()
            }),
            ["[::1]:11213"]
        );
        assert_eq!(
            locations(MemcachedOptions {
                port: NonZeroU16::new(11214),
                ..MemcachedOptions::default()
            }),
            ["rust-cache-host:11214"]
        );
        assert_eq!(
            locations(MemcachedOptions {
                servers: Some(vec![SecretValue::new("rust-cache-explicit:11216")]),
                host: Some("ignored".into()),
                ..MemcachedOptions::default()
            }),
            ["rust-cache-explicit:11216"]
        );
    }
}
