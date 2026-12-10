//! Scoped Molecule managed vault access with a per-key, denial-aware cache.

use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use async_trait::async_trait;
use http::{
    HeaderValue, Method,
    header::{AUTHORIZATION, CONTENT_TYPE},
};
use indexmap::IndexMap;
use molecule_api::{
    analytics::{BondFailure, BondFailures},
    http::HttpError,
    logger::{Console, Entry, Level, Logger},
    secrets::{
        Definition, Definitions, SecretError, SecretValue, SecretValues, SecretsProvider,
        environment,
    },
};
use molecule_api_http::{ServiceClient, json, send};
use reqwest::{RequestBuilder, Response, Url};
use serde_json::{Map, Value, json};
use tokio::sync::Mutex;

pub const DEFAULT_VAULT_URL: &str = "https://api.molecule.dev/v1/vault";
const CACHE_LIMIT: usize = 1024;

pub struct Options {
    pub vault_url: String,
    pub cache_ttl: Duration,
    pub timeout: Duration,
    pub stale_while_error: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            vault_url: DEFAULT_VAULT_URL.to_owned(),
            cache_ttl: Duration::from_secs(60),
            timeout: Duration::from_secs(10),
            stale_while_error: true,
        }
    }
}

pub type Environment = Arc<dyn Fn(&str) -> Option<SecretValue> + Send + Sync>;

pub struct Vault {
    client: ServiceClient,
    authenticated: bool,
    app: Option<HeaderValue>,
    options: Options,
    state: Mutex<State>,
    fallback: Environment,
    failures: Option<Arc<BondFailures>>,
    logger: Arc<dyn Logger>,
}

#[derive(Default)]
struct State {
    cache: IndexMap<String, Cached>,
    denial: Option<u16>,
}

struct Cached {
    value: Option<SecretValue>,
    written: Instant,
}

impl Vault {
    pub fn new(
        token: Option<&SecretValue>,
        app_id: Option<&str>,
        options: Options,
    ) -> Result<Self, SecretError> {
        Self::with_environment(token, app_id, options, Arc::new(environment))
    }

    pub fn with_environment(
        token: Option<&SecretValue>,
        app_id: Option<&str>,
        options: Options,
        fallback: Environment,
    ) -> Result<Self, SecretError> {
        let endpoint =
            Url::parse(&options.vault_url).map_err(|_| HttpError::InvalidConfiguration)?;
        let loopback = endpoint.host_str().is_some_and(|name| {
            name == "localhost"
                || name
                    .trim_matches(['[', ']'])
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
        });
        if endpoint.scheme() != "https" && !(endpoint.scheme() == "http" && loopback) {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let credential = token
            .filter(|token| !token.expose().is_empty())
            .map(|token| (AUTHORIZATION, format!("Bearer {}", token.expose())));
        let authenticated = credential.is_some();
        let client = ServiceClient::new(endpoint.as_str(), credential, options.timeout)?;
        let app = app_id
            .filter(|app| !app.is_empty())
            .map(|app| {
                let mut value =
                    HeaderValue::from_str(app).map_err(|_| HttpError::InvalidConfiguration)?;
                value.set_sensitive(true);
                Ok::<_, HttpError>(value)
            })
            .transpose()?;
        Ok(Self {
            client,
            authenticated,
            app,
            options,
            state: Mutex::new(State::default()),
            fallback,
            failures: None,
            logger: Arc::new(Console),
        })
    }

    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
        self
    }

    pub fn with_logger(mut self, logger: Arc<dyn Logger>) -> Self {
        self.logger = logger;
        self
    }

    fn observe<T>(
        &self,
        operation: &'static str,
        result: Result<T, SecretError>,
    ) -> Result<T, SecretError> {
        result.inspect_err(|error| {
            let Some(failures) = &self.failures else {
                return;
            };
            let bond = "secrets-molecule";
            let error_name = match error {
                SecretError::Http(HttpError::Rejected(401 | 403)) => "VaultAccessDenied",
                SecretError::Http(HttpError::Rejected(status)) => {
                    failures.track_http(bond, operation, "Http", *status);
                    return;
                }
                SecretError::Http(HttpError::InvalidConfiguration) => "VaultNotConfigured",
                SecretError::Http(HttpError::InvalidRequest) => "InvalidVaultRequest",
                SecretError::Http(HttpError::InvalidResponse) => "InvalidVaultResponse",
                _ => "VaultUnavailable",
            };
            failures.track(BondFailure {
                bond,
                operation,
                error_name,
                message: None,
                detail: None,
            });
        })
    }

    pub fn from_env() -> Result<Self, SecretError> {
        let mut options = Options::default();
        if let Ok(endpoint) = std::env::var("MOLECULE_VAULT_URL") {
            options.vault_url = endpoint;
        }
        Self::new(
            environment("MOLECULE_VAULT_TOKEN").as_ref(),
            std::env::var("MOLECULE_APP_ID").ok().as_deref(),
            options,
        )
    }

    fn request(&self, method: Method, path: &[&str]) -> Result<RequestBuilder, SecretError> {
        if !self.authenticated {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let mut request = self
            .client
            .request(method, path)?
            .header(CONTENT_TYPE, "application/json");
        if let Some(app) = &self.app {
            request = request.header("x-molecule-app-id", app.clone());
        }
        Ok(request)
    }

    async fn send(
        &self,
        request: RequestBuilder,
        state: &mut State,
    ) -> Result<Response, SecretError> {
        let response = send(request).await?;
        let status = response.status().as_u16();
        if matches!(status, 401 | 403) {
            state.cache.clear();
            state.denial = Some(status);
        }
        if !response.status().is_success() {
            return Err(HttpError::Rejected(status).into());
        }
        state.denial = None;
        Ok(response)
    }

    async fn keys(&self, state: &mut State, keys: &[String]) -> Result<SecretValues, SecretError> {
        let request = self
            .request(Method::GET, &["secrets"])?
            .query(&[("keys", keys.join(","))]);
        let reply: Map<String, Value> = json(self.send(request, state).await?).await?;
        keys.iter()
            .map(|key| {
                let value = match reply.get(key) {
                    None => None,
                    Some(Value::String(value)) => Some(SecretValue::new(value)),
                    Some(_) => return Err(HttpError::InvalidResponse.into()),
                };
                Ok((key.clone(), value))
            })
            .collect()
    }

    async fn update(
        &self,
        method: Method,
        key: &str,
        value: Option<&SecretValue>,
    ) -> Result<(), SecretError> {
        if key.is_empty() || matches!(key, "." | "..") || key.contains('\0') {
            return Err(HttpError::InvalidRequest.into());
        }
        let mut state = self.state.lock().await;
        let mut request = self.request(method, &["secrets", key])?;
        if let Some(value) = value {
            request = request.json(&json!({"value":value.expose()}));
        }
        self.send(request, &mut state).await?;
        state.cache.clear();
        Ok(())
    }
    async fn read_keys(
        &self,
        keys: &[String],
        operation: &'static str,
    ) -> Result<SecretValues, SecretError> {
        if keys.is_empty() {
            return Ok(SecretValues::new());
        }
        if keys
            .iter()
            .any(|key| key.is_empty() || key.contains([',', '\0']))
        {
            return Err(HttpError::InvalidRequest.into());
        }
        let mut state = self.state.lock().await;
        if keys.iter().all(|key| {
            state
                .cache
                .get(key)
                .is_some_and(|entry| entry.written.elapsed() < self.options.cache_ttl)
        }) {
            return Ok(keys
                .iter()
                .map(|key| (key.clone(), state.cache[key].value.clone()))
                .collect());
        }
        match self.observe(operation, self.keys(&mut state, keys).await) {
            Ok(values) => {
                let written = Instant::now();
                for (key, value) in &values {
                    state.cache.shift_remove(key);
                    state.cache.insert(
                        key.clone(),
                        Cached {
                            value: value.clone(),
                            written,
                        },
                    );
                    if state.cache.len() > CACHE_LIMIT {
                        state.cache.shift_remove_index(0);
                    }
                }
                Ok(values)
            }
            Err(_) if state.denial.is_some() => {
                Err(HttpError::Rejected(state.denial.expect("denial is present")).into())
            }
            Err(_) => {
                let serve_stale = self.options.stale_while_error
                    && keys.iter().any(|key| state.cache.contains_key(key));
                let values = keys
                    .iter()
                    .map(|key| {
                        let value = if serve_stale {
                            state
                                .cache
                                .get(key)
                                .map(|entry| entry.value.clone())
                                .unwrap_or_else(|| (self.fallback)(key))
                        } else {
                            (self.fallback)(key)
                        };
                        (key.clone(), value)
                    })
                    .collect();
                drop(state);
                self.logger.emit(Entry {
                    level: Level::Warn,
                    message: if serve_stale {
                        "Molecule vault lookup failed. Using cached secrets."
                    } else {
                        "Molecule vault lookup failed. Using the configured environment."
                    },
                    fields: &Map::new(),
                });
                Ok(values)
            }
        }
    }

    async fn probe(&self) -> Result<Response, SecretError> {
        let request = self.request(Method::GET, &["secrets"])?;
        let mut state = self.state.lock().await;
        self.send(request, &mut state).await
    }
}

#[async_trait]
impl SecretsProvider for Vault {
    fn name(&self) -> &'static str {
        "molecule"
    }

    async fn get(&self, key: &str) -> Result<Option<SecretValue>, SecretError> {
        let mut values = self.read_keys(&[key.to_owned()], "get").await?;
        Ok(values.remove(key).flatten())
    }

    async fn get_many(&self, keys: &[String]) -> Result<SecretValues, SecretError> {
        self.read_keys(keys, "getMany").await
    }

    async fn is_available(&self) -> bool {
        self.observe("isAvailable", self.probe().await).is_ok()
    }

    async fn set(&self, key: &str, value: &SecretValue) -> Result<(), SecretError> {
        self.observe("set", self.update(Method::PUT, key, Some(value)).await)
    }

    async fn delete(&self, key: &str) -> Result<(), SecretError> {
        self.observe("delete", self.update(Method::DELETE, key, None).await)
    }
}

pub fn register_secrets(definitions: &Definitions) {
    definitions.register(Definition::required(
        "MOLECULE_VAULT_TOKEN",
        "molecule.dev vault token Provisioned automatically in molecule.dev sandboxes.",
    ));
    definitions.register(Definition::required(
        "MOLECULE_APP_ID",
        "molecule.dev app ID Provisioned automatically in molecule.dev sandboxes.",
    ));
    let mut endpoint = Definition::required(
        "MOLECULE_VAULT_URL",
        "molecule.dev vault URL Provisioned automatically in molecule.dev sandboxes.",
    );
    endpoint.required = false;
    endpoint.default = Some(SecretValue::new(DEFAULT_VAULT_URL));
    definitions.register(endpoint);
}
