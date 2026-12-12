use std::{net::Ipv6Addr, num::NonZeroU16, time::Duration};

use memcache::{Client, ClientBuilder};
use molecule_api::{
    cache::CacheError,
    secrets::{Definition, Definitions, SecretValue},
};

use super::typescript::Clients;

/// Publish the optional Memcached servers setting in the application's secret configuration report.
pub fn register_memcached_definitions(definitions: &Definitions) {
    const LOCAL_SERVERS: &str = "localhost:11211";
    let mut definition = Definition::required(
        "MEMCACHED_SERVERS",
        "Memcached servers — Comma-separated host:port list of memcached servers. molecule.dev runs a Memcached inside your app's container automatically (dev and production) — set this only to use an external/managed instance. Provisioned automatically in molecule.dev sandboxes.",
    );
    definition.required = false;
    definition.example = Some(LOCAL_SERVERS.to_owned());
    definition.default = Some(SecretValue::new(LOCAL_SERVERS));
    definitions.register(definition);
}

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
        if self.servers.len() > 1 {
            self.servers
                .iter()
                .try_for_each(|server| typescript_ring_label(server.expose().trim()).map(|_| ()))?;
        } else if self.servers[0]
            .expose()
            .split_once('?')
            .is_some_and(|(_, query)| query.split('&').any(|option| option == "protocol=ascii"))
        {
            return Err(CacheError::InvalidNamespace);
        }
        Ok(())
    }

    pub(super) fn connect(self) -> Result<Client, CacheError> {
        let mut builder = self.builder();
        for server in &self.servers {
            builder = add_server(builder, server.expose().trim())?;
        }
        builder.build().map_err(|_| CacheError::Unavailable)
    }

    pub(super) fn connect_typescript(self) -> Result<Clients, CacheError> {
        if self.servers.len() == 1 {
            return self.connect().map(Clients::single);
        }
        let mut labels = Vec::with_capacity(self.servers.len());
        let mut clients = Vec::with_capacity(self.servers.len());
        for server in &self.servers {
            let address = server.expose().trim();
            labels.push(typescript_ring_label(address)?);
            let client = add_server(self.builder(), address)?
                .build()
                .map_err(|_| CacheError::Unavailable)?;
            clients.push(client);
        }
        Ok(Clients::sharded(clients, &labels))
    }

    fn builder(&self) -> ClientBuilder {
        Client::builder()
            .with_connection_timeout(self.connection_timeout)
            .with_read_timeout(self.read_timeout)
            .with_write_timeout(self.write_timeout)
    }
}

fn add_server(builder: ClientBuilder, raw: &str) -> Result<ClientBuilder, CacheError> {
    let url = if raw.contains("://") {
        SecretValue::new(raw)
    } else {
        SecretValue::new(format!("memcache://{raw}"))
    };
    builder
        .add_server(url.expose())
        .map_err(|_| CacheError::Unavailable)
}

fn typescript_ring_label(address: &str) -> Result<&str, CacheError> {
    let (host, port) = address
        .split_once(':')
        .ok_or(CacheError::InvalidNamespace)?;
    if host.is_empty()
        || !host
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
        || !port.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(CacheError::InvalidNamespace);
    }
    let port = port
        .parse::<NonZeroU16>()
        .map_err(|_| CacheError::InvalidNamespace)?;
    // The Node client's default Ketama configuration hashes the host alone on port 11211.
    Ok(if port.get() == 11211 { host } else { address })
}
fn address(
    host: Option<String>,
    port: Option<NonZeroU16>,
    read: &impl Fn(&str) -> Option<SecretValue>,
) -> Result<SecretValue, CacheError> {
    let host = host
        .or_else(|| {
            read("MEMCACHED_HOST")
                .map(|value| value.expose().trim().to_owned())
                .filter(|value| !value.is_empty())
        })
        .unwrap_or_else(|| "localhost".to_owned());
    let port = match port {
        Some(port) => port.get(),
        None => read("MEMCACHED_PORT")
            .filter(|value| !value.expose().trim().is_empty())
            .map(|value| {
                value
                    .expose()
                    .trim()
                    .parse::<NonZeroU16>()
                    .map(NonZeroU16::get)
            })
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
