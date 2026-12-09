//! Per-application HTTP proxy configuration for SDK clients.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use molecule_api::http::HttpError;
use reqwest::{Client, Proxy, Url, redirect::Policy};

use crate::{Fetch, Result};

/// A snapshot of the standard proxy variables and their npm equivalents.
pub struct Environment {
    http: Option<String>,
    https: Option<String>,
    fallback: Option<String>,
    exclusions: String,
}

impl Environment {
    pub fn from_env() -> Self {
        Self::read(|name| std::env::var(name).ok())
    }

    pub fn read(get: impl Fn(&str) -> Option<String>) -> Self {
        let value = |names: &[&str]| {
            names.iter().find_map(|name| {
                get(name)
                    .map(|value| value.trim().to_owned())
                    .filter(|value| !value.is_empty())
            })
        };
        Self {
            http: value(&[
                "npm_config_http_proxy",
                "NPM_CONFIG_HTTP_PROXY",
                "http_proxy",
                "HTTP_PROXY",
            ]),
            https: value(&[
                "npm_config_https_proxy",
                "NPM_CONFIG_HTTPS_PROXY",
                "https_proxy",
                "HTTPS_PROXY",
            ]),
            fallback: value(&[
                "npm_config_proxy",
                "NPM_CONFIG_PROXY",
                "all_proxy",
                "ALL_PROXY",
            ]),
            exclusions: value(&[
                "npm_config_no_proxy",
                "NPM_CONFIG_NO_PROXY",
                "no_proxy",
                "NO_PROXY",
            ])
            .unwrap_or_default(),
        }
    }

    pub fn proxy_for(&self, target: &Url) -> Result<Option<Url>> {
        let configured = match target.scheme() {
            "http" => &self.http,
            "https" => &self.https,
            _ => return Ok(None),
        };
        let Some(raw) = configured.as_ref().or(self.fallback.as_ref()) else {
            return Ok(None);
        };
        let host = target.host_str().ok_or(HttpError::InvalidRequest)?;
        let port = target
            .port_or_known_default()
            .ok_or(HttpError::InvalidRequest)?;
        if excluded(host, port, &self.exclusions) {
            return Ok(None);
        }
        let candidate = if raw.contains("://") {
            raw.clone()
        } else {
            format!("{}://{raw}", target.scheme())
        };
        let proxy = Url::parse(&candidate).map_err(|_| HttpError::InvalidConfiguration)?;
        if !matches!(proxy.scheme(), "http" | "https")
            || proxy.host().is_none()
            || !matches!(proxy.path(), "" | "/")
            || proxy.query().is_some()
            || proxy.fragment().is_some()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Some(proxy))
    }
}

fn excluded(host: &str, port: u16, exclusions: &str) -> bool {
    let host = host.trim_matches(['[', ']']).to_ascii_lowercase();
    exclusions
        .split(|character: char| character == ',' || character.is_ascii_whitespace())
        .filter(|value| !value.is_empty())
        .any(|value| {
            let value = value.to_ascii_lowercase();
            if value == "*" {
                return true;
            }
            let (pattern, only_port) = match value.rsplit_once(':') {
                Some((part, digits)) if !part.contains(':') || part.ends_with(']') => {
                    match digits.parse::<u16>() {
                        Ok(port) => (part, Some(port)),
                        Err(_) => (value.as_str(), None),
                    }
                }
                _ => (value.as_str(), None),
            };
            if only_port.is_some_and(|expected| expected != port) {
                return false;
            }
            let pattern = pattern.trim_matches(['[', ']']);
            if let Some(suffix) = pattern.strip_prefix('*') {
                host.ends_with(suffix)
            } else if pattern.starts_with('.') {
                host.ends_with(pattern)
            } else {
                host == pattern
            }
        })
}

#[derive(Eq, Hash, PartialEq)]
struct Key {
    proxy: Url,
    secure: bool,
    keep_alive: bool,
}

/// Memoize clients according to the proxy and transport selected for the target.
pub struct Agents {
    environment: Environment,
    timeout: Duration,
    cache: Mutex<HashMap<Key, Arc<Fetch>>>,
}

impl Agents {
    pub fn new(environment: Environment, timeout: Duration) -> Result<Self> {
        if timeout.is_zero() {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Self {
            environment,
            timeout,
            cache: Mutex::new(HashMap::new()),
        })
    }

    pub fn for_target(&self, target: &Url, keep_alive: bool) -> Result<Option<Arc<Fetch>>> {
        let Some(proxy) = self.environment.proxy_for(target)? else {
            return Ok(None);
        };
        let key = Key {
            proxy,
            secure: target.scheme() == "https",
            keep_alive,
        };
        let mut cache = self.cache.lock().map_err(|_| HttpError::Unavailable)?;
        if let Some(agent) = cache.get(&key) {
            return Ok(Some(agent.clone()));
        }
        let proxy = Proxy::all(key.proxy.as_str()).map_err(|_| HttpError::InvalidConfiguration)?;
        let mut builder = Client::builder()
            .no_proxy()
            .proxy(proxy)
            .timeout(self.timeout)
            .redirect(Policy::none());
        if !keep_alive {
            builder = builder.pool_max_idle_per_host(0);
        }
        let fetch = Arc::new(Fetch {
            client: builder
                .build()
                .map_err(|_| HttpError::InvalidConfiguration)?,
            timeout: self.timeout,
            redirects: 0,
        });
        cache.insert(key, fetch.clone());
        Ok(Some(fetch))
    }

    pub fn reset(&self) -> Result<()> {
        self.cache
            .lock()
            .map_err(|_| HttpError::Unavailable)?
            .clear();
        Ok(())
    }
}
