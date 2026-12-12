//! Doppler vault access with a bounded cache and fail-closed authorization.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use http::{
    Method,
    header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE},
};
use molecule_api::analytics::{BondFailure, BondFailures};
use molecule_api::http::HttpError;
use molecule_api::logger::{Console, Entry, Level, Logger};
use molecule_api::secrets::{
    Definition, Definitions, SecretError, SecretValue, SecretValues, SecretsProvider, environment,
};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{Incoming, ServiceClient, accepted, json, send};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::Mutex;
use url::Url;

pub struct Config {
    pub base_url: String,
    pub project: Option<String>,
    pub config: Option<String>,
    pub cache_ttl: Duration,
    pub timeout: Duration,
    pub fallback_to_environment: Option<bool>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            base_url: "https://api.doppler.com/v3".to_owned(),
            project: None,
            config: None,
            cache_ttl: Duration::from_secs(60),
            timeout: Duration::from_secs(10),
            fallback_to_environment: None,
        }
    }
}

type Vault = BTreeMap<String, SecretValue>;

struct Cache {
    fetched_at: Instant,
    values: Arc<Vault>,
}

#[derive(Default)]
struct State {
    cache: Option<Cache>,
    denied: Option<HttpError>,
}

pub struct Doppler {
    client: ServiceClient,
    authenticated: bool,
    config: Config,
    fallback: bool,
    logger: Arc<dyn Logger>,
    failures: Option<Arc<BondFailures>>,
    state: Mutex<State>,
}

impl Doppler {
    pub fn new(token: Option<&str>, config: Config) -> Result<Self, HttpError> {
        let endpoint = Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        let header = token
            .filter(|value| !value.is_empty())
            .map(|value| (AUTHORIZATION, format!("Bearer {value}")));
        let authenticated = header.is_some();
        let client = ServiceClient::new(endpoint.as_str(), header, config.timeout)?;
        let fallback = config
            .fallback_to_environment
            .unwrap_or_else(fallback_from_environment);
        Ok(Self {
            client,
            authenticated,
            config,
            fallback,
            logger: Arc::new(Console),
            failures: None,
            state: Mutex::default(),
        })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let token = environment("DOPPLER_TOKEN");
        Self::new(
            token.as_ref().map(SecretValue::expose),
            Config {
                project: std::env::var("DOPPLER_PROJECT").ok(),
                config: std::env::var("DOPPLER_CONFIG").ok(),
                ..Config::default()
            },
        )
    }

    pub fn with_logger(mut self, logger: Arc<dyn Logger>) -> Self {
        self.logger = logger;
        self
    }

    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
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
            let bond = "secrets-doppler";
            let error_name = match error {
                SecretError::Http(HttpError::Rejected(401 | 403)) => "DopplerAccessDenied",
                SecretError::Http(HttpError::Rejected(status)) => {
                    failures.track_http(bond, operation, "Http", *status);
                    return;
                }
                SecretError::Http(HttpError::InvalidConfiguration) => "DopplerNotConfigured",
                SecretError::Http(HttpError::InvalidRequest) => "InvalidDopplerRequest",
                SecretError::Http(HttpError::InvalidResponse) => "InvalidDopplerResponse",
                _ => "DopplerUnavailable",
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

    /// Register the vault credential's setup metadata without reading its value.
    pub fn register_definition(definitions: &Definitions) {
        let mut definition = Definition::required(
            "DOPPLER_TOKEN",
            "Doppler service token — Create a service token for your project config (Project → Access → Service Tokens).",
        );
        definition.help_url = Some("https://dashboard.doppler.com/".to_owned());
        definition.example = Some("dp.st....".to_owned());
        definitions.register(definition);
    }

    /// Authenticate a metadata-only request and return the number of names, excluding values.
    pub async fn names_count(&self) -> Result<usize, SecretError> {
        let mut state = self.state.lock().await;
        let response = self
            .read(&["configs", "config", "secrets", "names"], false)
            .await;
        let response = self.authorize(&mut state, response)?;
        let body: Names = json(response).await?;
        Ok(body.names.len())
    }

    fn authorize<T>(
        &self,
        state: &mut State,
        result: Result<T, HttpError>,
    ) -> Result<T, SecretError> {
        match result {
            Ok(value) => {
                state.denied = None;
                Ok(value)
            }
            Err(error @ HttpError::Rejected(401 | 403)) => {
                state.cache = None;
                state.denied = Some(error);
                Err(error.into())
            }
            Err(error) => Err(state.denied.unwrap_or(error).into()),
        }
    }

    async fn read(&self, segments: &[&str], download: bool) -> Result<Incoming, HttpError> {
        if !self.authenticated {
            return Err(HttpError::InvalidConfiguration);
        }
        let mut query = Vec::new();
        if download {
            query.push(("format", "json"));
        }
        if let Some(project) = &self.config.project {
            query.push(("project", project.as_str()));
        }
        if let Some(config) = &self.config.config {
            query.push(("config", config.as_str()));
        }
        let request = self
            .client
            .request(Method::GET, segments)?
            .header(ACCEPT, "application/json")
            .header(CONTENT_TYPE, "application/json")
            .query(&query);
        accepted(send(request).await?)
    }

    async fn download(&self, state: &mut State, refresh: bool) -> Result<Arc<Vault>, SecretError> {
        if let Some(cache) = state
            .cache
            .as_ref()
            .filter(|cache| !refresh && cache.fetched_at.elapsed() < self.config.cache_ttl)
        {
            return Ok(Arc::clone(&cache.values));
        }
        let response = self
            .read(&["configs", "config", "secrets", "download"], true)
            .await;
        let response = self.authorize(state, response)?;
        let values: BTreeMap<String, String> = json(response).await?;
        let values = Arc::new(
            values
                .into_iter()
                .map(|(key, value)| (key, SecretValue::new(value)))
                .collect(),
        );
        state.cache = Some(Cache {
            fetched_at: Instant::now(),
            values: Arc::clone(&values),
        });
        Ok(values)
    }

    async fn update(&self, key: &str, value: &str) -> Result<(), SecretError> {
        if key.is_empty() {
            return Err(HttpError::InvalidRequest.into());
        }
        let mut state = self.state.lock().await;
        if !self.authenticated {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let patch = Patch {
            project: self.config.project.as_deref(),
            config: self.config.config.as_deref(),
            secrets: BTreeMap::from([(key, value)]),
        };
        let request = self
            .client
            .request(Method::POST, &["configs", "config", "secrets"])?
            .json(&patch);
        let response = send(request).await.and_then(accepted);
        self.authorize(&mut state, response)?;
        state.cache = None;
        Ok(())
    }

    fn log_lookup(&self, error: &SecretError, fallback: bool) {
        let fields = Map::from_iter([("error".to_owned(), Value::String(error.to_string()))]);
        let message = if fallback {
            "Doppler lookup failed. Using the process environment."
        } else {
            "Doppler lookup failed."
        };
        self.logger.emit(Entry {
            level: Level::Error,
            message,
            fields: &fields,
        });
    }

    async fn read_keys(
        &self,
        keys: &[String],
        operation: &'static str,
    ) -> Result<SecretValues, SecretError> {
        if keys.is_empty() {
            return Ok(SecretValues::new());
        }
        let mut state = self.state.lock().await;
        match self.observe(operation, self.download(&mut state, false).await) {
            Ok(values) => Ok(keys
                .iter()
                .map(|key| (key.clone(), values.get(key).cloned()))
                .collect()),
            Err(error) => {
                let fallback = (self.fallback && state.denied.is_none()).then(|| {
                    keys.iter()
                        .map(|key| (key.clone(), environment(key)))
                        .collect()
                });
                // Release the provider mutex before invoking an application's logger.
                drop(state);
                self.log_lookup(&error, fallback.is_some());
                fallback.ok_or(error)
            }
        }
    }
}

#[derive(Deserialize)]
struct Names {
    names: Vec<String>,
}

#[derive(Serialize)]
struct Patch<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    project: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    config: Option<&'a str>,
    secrets: BTreeMap<&'a str, &'a str>,
}

#[async_trait]
impl SecretsProvider for Doppler {
    fn name(&self) -> &'static str {
        "doppler"
    }

    async fn get(&self, key: &str) -> Result<Option<SecretValue>, SecretError> {
        let mut values = self.read_keys(&[key.to_owned()], "get").await?;
        Ok(values.remove(key).flatten())
    }

    async fn get_many(&self, keys: &[String]) -> Result<SecretValues, SecretError> {
        self.read_keys(keys, "getMany").await
    }

    async fn is_available(&self) -> bool {
        let mut state = self.state.lock().await;
        self.observe("isAvailable", self.download(&mut state, true).await)
            .is_ok()
    }

    async fn set(&self, key: &str, value: &SecretValue) -> Result<(), SecretError> {
        self.observe("set", self.update(key, value.expose()).await)
    }

    async fn delete(&self, key: &str) -> Result<(), SecretError> {
        self.observe("delete", self.update(key, "").await)
    }
}

fn fallback_from_environment() -> bool {
    std::env::var("DOPPLER_FALLBACK_TO_ENV")
        .ok()
        .is_none_or(|value| {
            !matches!(
                value.to_ascii_lowercase().as_str(),
                "false" | "0" | "no" | "off"
            )
        })
}
