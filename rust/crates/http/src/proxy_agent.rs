//! Per-application HTTP proxy configuration for SDK clients.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, RwLock},
    time::Duration,
};

use molecule_api::{config::ConfigProvider, http::HttpError};
use reqwest::{Client, Proxy, Url, redirect::Policy};

use crate::{Fetch, Result};

/// A snapshot of the standard proxy variables.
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
            names
                .iter()
                .find_map(|name| get(name).filter(|value| !value.is_empty()))
        };
        Self {
            http: value(&["http_proxy", "HTTP_PROXY"]),
            https: value(&["https_proxy", "HTTPS_PROXY"]),
            fallback: value(&["all_proxy", "ALL_PROXY"]),
            exclusions: value(&["no_proxy", "NO_PROXY"]).unwrap_or_default(),
        }
    }

    pub fn proxy_for(&self, target: &Url) -> Result<Option<Url>> {
        let (configured, default_port) = match target.scheme() {
            "http" => (&self.http, 80),
            "https" => (&self.https, 443),
            _ => return Ok(None),
        };
        let Some(raw) = configured.as_ref().or(self.fallback.as_ref()) else {
            return Ok(None);
        };
        let host = target.host_str().ok_or(HttpError::InvalidRequest)?;
        let port = target
            .port()
            .filter(|port| *port != 0)
            .unwrap_or(default_port);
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
    exclusions
        .split(|character| {
            matches!(
                character,
                ',' | '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}'
                    | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}'
                    | '\u{205f}' | '\u{3000}' | '\u{feff}'
            )
        })
        .filter(|value| !value.is_empty())
        .any(|value| {
            let value = value.to_lowercase();
            if value == "*" {
                return true;
            }
            let mut pattern = value.as_str();
            if let Some((name, digits)) = value.rsplit_once(':').filter(|(name, digits)| {
                !name.is_empty()
                    && !digits.is_empty()
                    && digits.bytes().all(|byte| byte.is_ascii_digit())
            }) {
                let significant = digits.trim_start_matches('0');
                if !significant.is_empty() && significant.parse::<u16>().ok() != Some(port) {
                    return false;
                }
                pattern = name;
            }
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
    proxy_for: Box<ProxyResolver>,
    timeout: Duration,
    cache: Mutex<HashMap<Key, Arc<Fetch>>>,
}

type ProxyResolver = dyn Fn(&Url) -> Result<Option<Url>> + Send + Sync;

/// The single transport to pass to an SDK when a target is proxied.
#[derive(Clone)]
pub enum SdkAgent {
    Http(Arc<Fetch>),
    Https(Arc<Fetch>),
}

impl SdkAgent {
    pub fn as_fetch(&self) -> &Arc<Fetch> {
        match self {
            Self::Http(fetch) | Self::Https(fetch) => fetch,
        }
    }

    pub fn into_inner(self) -> Arc<Fetch> {
        match self {
            Self::Http(fetch) | Self::Https(fetch) => fetch,
        }
    }
}

impl Agents {
    pub fn new(environment: Environment, timeout: Duration) -> Result<Self> {
        Self::with_resolver(move |target| environment.proxy_for(target), timeout)
    }

    /// Resolve proxy settings from the process environment at each lookup.
    pub fn from_env(timeout: Duration) -> Result<Self> {
        Self::with_resolver(|target| Environment::from_env().proxy_for(target), timeout)
    }

    /// Resolve the application's proxy configuration at each lookup.
    pub fn with_config(config: Arc<dyn ConfigProvider>, timeout: Duration) -> Result<Self> {
        Self::with_resolver(
            move |target| {
                Environment::read(|name| config.get(name).map(|value| value.expose().to_owned()))
                    .proxy_for(target)
            },
            timeout,
        )
    }

    fn with_resolver(
        proxy_for: impl Fn(&Url) -> Result<Option<Url>> + Send + Sync + 'static,
        timeout: Duration,
    ) -> Result<Self> {
        if timeout.is_zero() {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Self {
            proxy_for: Box::new(proxy_for),
            timeout,
            cache: Mutex::new(HashMap::new()),
        })
    }

    /// Resolve the proxy URL for a target using this application's current configuration.
    pub fn proxy_url(&self, target: &Url) -> Result<Option<Url>> {
        (self.proxy_for)(target)
    }

    /// Resolve the proxy URL for a string target, returning `Ok(None)` for non-absolute URLs.
    pub fn proxy_url_str(&self, target: &str) -> Result<Option<Url>> {
        let Ok(parsed) = Url::parse(target) else {
            return Ok(None);
        };
        self.proxy_url(&parsed)
    }

    pub fn should_proxy(&self, target: &Url) -> Result<bool> {
        self.proxy_url(target).map(|proxy| proxy.is_some())
    }

    /// Report whether a string target would use a proxy, returning `Ok(false)` for non-absolute URLs.
    pub fn should_proxy_str(&self, target: &str) -> Result<bool> {
        self.proxy_url_str(target).map(|proxy| proxy.is_some())
    }

    /// Select the matching SDK transport. `None` leaves the SDK's default in place.
    pub fn for_sdk(&self, target: &Url, keep_alive: bool) -> Result<Option<SdkAgent>> {
        let transport = if target.scheme() == "https" {
            SdkAgent::Https
        } else {
            SdkAgent::Http
        };
        self.for_target(target, keep_alive)
            .map(|agent| agent.map(transport))
    }

    /// Select the matching SDK transport for a string target, returning `Ok(None)` for non-absolute URLs.
    pub fn for_sdk_str(&self, target: &str, keep_alive: bool) -> Result<Option<SdkAgent>> {
        let Ok(parsed) = Url::parse(target) else {
            return Ok(None);
        };
        self.for_sdk(&parsed, keep_alive)
    }

    pub fn for_target(&self, target: &Url, keep_alive: bool) -> Result<Option<Arc<Fetch>>> {
        let Some(proxy) = self.proxy_url(target)? else {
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
        let fetch = Arc::new(Fetch {
            client: RwLock::new(self.build_client(&key)?),
            timeout: self.timeout,
            redirects: 0,
            content_mode: crate::ContentMode::Raw,
            restrict_redirect_origin: false,
            default_json_content_type: false,
        });
        cache.insert(key, fetch.clone());
        Ok(Some(fetch))
    }

    /// Resolve a cached proxied transport for a string target, returning `Ok(None)` for non-absolute URLs.
    pub fn for_target_str(&self, target: &str, keep_alive: bool) -> Result<Option<Arc<Fetch>>> {
        let Ok(parsed) = Url::parse(target) else {
            return Ok(None);
        };
        self.for_target(&parsed, keep_alive)
    }

    /// Drop idle sockets even if an SDK still holds a previously returned client.
    pub fn reset(&self) -> Result<()> {
        let mut cache = self.cache.lock().map_err(|_| HttpError::Unavailable)?;
        let new_clients = cache
            .iter()
            .map(|(key, agent)| Ok((agent, self.build_client(key)?)))
            .collect::<Result<Vec<_>>>()?;
        for (agent, client) in new_clients {
            *agent.client.write().map_err(|_| HttpError::Unavailable)? = client;
        }
        cache.clear();
        Ok(())
    }

    fn build_client(&self, key: &Key) -> Result<Client> {
        let proxy = Proxy::all(key.proxy.as_str()).map_err(|_| HttpError::InvalidConfiguration)?;
        let mut builder = Client::builder()
            .no_proxy()
            .proxy(proxy)
            .timeout(self.timeout)
            .redirect(Policy::none());
        if !key.keep_alive {
            builder = builder.pool_max_idle_per_host(0);
        }
        builder.build().map_err(|_| HttpError::InvalidConfiguration)
    }
}
