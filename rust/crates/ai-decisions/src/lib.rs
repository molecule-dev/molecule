//! Providers that share the SystemOne decision protocol and typed answers.

mod hosted;
mod llm;
mod profiles;
mod wire;

pub use hosted::{Hosted, HostedOptions};
pub use llm::{ChatSource, Llm, LlmOptions, extract_json_object};
pub use profiles::{
    DEFAULT_INTERN_DECISION_URL, DEFAULT_JEFF_MAX_OPTIONS, DEFAULT_JEFF_MODEL, DEFAULT_JEFF_URL,
    DEFAULT_KEV_MAX_OPTIONS, DEFAULT_KEV_MODEL, DEFAULT_KEV_TIMEOUT, DEFAULT_KEV_URL,
    DEFAULT_LIQUID_D1_MODEL, DEFAULT_LIQUID_D1_TIMEOUT, DEFAULT_LIQUID_D1_URL,
    HOSTED_LIQUID_D1_PATH, LiquidD1, LiquidD1Config, LiquidTarget, SELF_HOSTED_D1_PATH,
};

use std::{
    future::{Future, pending},
    pin::Pin,
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use http::{HeaderMap, Method, header};
use molecule_api::{
    ai_decisions::{DecisionError, DecisionsProvider, Input, Outcome},
    http::HttpError,
    secrets::{Definition, Definitions},
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use tokio::time::{sleep, timeout};
use url::Url;

use profiles::Profile;
use wire::{Request, Response, decode};

pub const DEFAULT_JEV_URL: &str = "https://api.typesafe.ai";
pub const DEFAULT_JEV_MODEL: &str = "jev-latest";
pub const DEFAULT_LAYA_URL: &str = "http://localhost:8000";

/// Async hook that resolves per-attempt request headers (merged over defaults).
pub type HeadersProvider = Arc<
    dyn Fn() -> Pin<Box<dyn Future<Output = Result<HeaderMap, DecisionError>> + Send>>
        + Send
        + Sync,
>;

pub struct Config {
    pub endpoint: String,
    pub api_key: Option<String>,
    pub model: Option<String>,
    pub headers: HeaderMap,
    pub headers_provider: Option<HeadersProvider>,
    pub timeout: Duration,
    pub retries: u8,
}

impl Config {
    pub fn jev(api_key: String) -> Self {
        Self {
            endpoint: DEFAULT_JEV_URL.to_owned(),
            api_key: Some(api_key),
            model: Some(DEFAULT_JEV_MODEL.to_owned()),
            headers: HeaderMap::new(),
            headers_provider: None,
            timeout: Duration::from_secs(25),
            retries: 3,
        }
    }

    pub fn laya() -> Self {
        Self {
            endpoint: DEFAULT_LAYA_URL.to_owned(),
            api_key: None,
            model: None,
            headers: HeaderMap::new(),
            headers_provider: None,
            timeout: Duration::from_secs(25),
            retries: 3,
        }
    }

    /// Attach a per-attempt header hook resolved before each request (including retries)
    /// and merged over default headers.
    pub fn with_headers_provider<F, Fut>(mut self, provider: F) -> Self
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<HeaderMap, DecisionError>> + Send + 'static,
    {
        self.headers_provider = Some(Arc::new(move || Box::pin(provider())));
        self
    }
}

pub struct SystemOne {
    profile: Profile,
    client: ServiceClient,
    model: Option<String>,
    headers: HeaderMap,
    headers_provider: Option<HeadersProvider>,
    timeout: Duration,
    retries: u8,
}

impl SystemOne {
    pub fn register_jev_secrets(definitions: &Definitions) {
        let mut key = Definition::required(
            "TYPESAFE_API_KEY",
            "TypeSafe API key — Create an API key in your TypeSafe AI account; it is sent as a bearer token to the Jev API.",
        );
        key.help_url = Some("https://docs.typesafe.ai/api".to_owned());
        key.example = Some("ts-...".to_owned());
        definitions.register(key);
    }

    pub fn register_laya_secrets(definitions: &Definitions) {
        let mut url = Definition::required(
            "LAYA_URL",
            "Laya server URL — The base URL of your laya-serve host (pip install \"laya[serve]\" && laya-serve, or the Docker image). Defaults to http://localhost:8000.",
        );
        url.required = false;
        url.help_url =
            Some("https://github.com/NandhaKishorM/laya/blob/main/docs/http-api.md".to_owned());
        url.example = Some(DEFAULT_LAYA_URL.to_owned());
        definitions.register(url);

        let mut key = Definition::required(
            "LAYA_API_KEY",
            "Laya server API key — The bearer token your laya-serve host requires, if you set LAYA_API_KEY on the server.",
        );
        key.required = false;
        key.help_url =
            Some("https://github.com/NandhaKishorM/laya/blob/main/docs/http-api.md".to_owned());
        key.example = Some("a-long-random-string".to_owned());
        definitions.register(key);
    }

    pub fn jev_from_env() -> Result<Self, DecisionError> {
        let endpoint =
            configured_env("TYPESAFE_BASE_URL").unwrap_or_else(|| DEFAULT_JEV_URL.to_owned());
        let api_key = configured_env("TYPESAFE_API_KEY").unwrap_or_default();
        Self::jev(Config {
            endpoint,
            ..Config::jev(api_key)
        })
    }

    pub fn laya_from_env() -> Result<Self, DecisionError> {
        let mut config = Config::laya();
        if let Some(endpoint) = configured_env("LAYA_URL") {
            config.endpoint = endpoint;
        }
        config.api_key = configured_env("LAYA_API_KEY");
        Self::laya(config)
    }

    pub fn jev(config: Config) -> Result<Self, DecisionError> {
        if config
            .api_key
            .as_deref()
            .is_none_or(|key| key.trim().is_empty())
        {
            return Err(DecisionError::MissingApiKey);
        }
        Self::new(Profile::jev(), config)
    }

    pub fn laya(config: Config) -> Result<Self, DecisionError> {
        Self::new(Profile::laya(), config)
    }

    fn new(profile: Profile, mut config: Config) -> Result<Self, DecisionError> {
        let endpoint = config.endpoint.trim_end_matches('/');
        let url = Url::parse(endpoint).map_err(|_| DecisionError::Configuration)?;
        if !secure_endpoint(&url)
            || config.retries > 6
            || config.headers.contains_key(header::AUTHORIZATION)
        {
            return Err(DecisionError::Configuration);
        }
        for (_, value) in config.headers.iter_mut() {
            value.set_sensitive(true);
        }
        let credential = config
            .api_key
            .filter(|key| !key.trim().is_empty())
            .map(|key| (header::AUTHORIZATION, format!("Bearer {key}")));
        let client = ServiceClient::new(url.as_str(), credential, config.timeout)?;
        Ok(Self {
            profile,
            client,
            model: config.model,
            headers: config.headers,
            headers_provider: config.headers_provider,
            timeout: config.timeout,
            retries: config.retries,
        })
    }

    async fn post(&self, body: Vec<u8>) -> Result<Response, DecisionError> {
        for attempt in 0..=self.retries {
            let mut request = self
                .client
                .request(Method::POST, self.profile.path)?
                .header(header::CONTENT_TYPE, "application/json")
                .headers(self.headers.clone());
            if let Some(provider) = &self.headers_provider {
                let mut dynamic = (provider)().await?;
                for (_, value) in dynamic.iter_mut() {
                    value.set_sensitive(true);
                }
                request = request.headers(dynamic);
            }
            let response = send(request.body(body.clone())).await?;
            let status = response.status().as_u16();
            if attempt < self.retries && matches!(status, 429 | 502 | 503 | 504 | 529) {
                let wait = response
                    .headers()
                    .get(header::RETRY_AFTER)
                    .and_then(|header| header.to_str().ok())
                    .and_then(|header| header.parse::<f64>().ok())
                    .filter(|value| value.is_finite() && *value > 0.0)
                    .map_or_else(
                        || Duration::from_millis(250 << attempt),
                        |value| Duration::from_secs_f64(value.min(10.0)),
                    );
                drop(response);
                sleep(wait).await;
                continue;
            }
            return Ok(json(accepted(response)?).await?);
        }
        Err(DecisionError::Http(HttpError::Unavailable))
    }
}

pub(crate) fn configured_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
}

#[async_trait]
impl DecisionsProvider for SystemOne {
    fn name(&self) -> &str {
        self.profile.name
    }

    async fn decide(&self, input: Input) -> Result<Outcome, DecisionError> {
        let request = Request::from_input(&input, self.model.as_deref(), &self.profile)?;
        let body = serde_json::to_vec(&request).map_err(|_| DecisionError::RequestTooLarge)?;
        if body.len() > self.profile.max_request_bytes {
            return Err(DecisionError::RequestTooLarge);
        }
        let cancelled = async {
            if let Some(token) = &input.cancellation {
                token.cancelled().await;
            } else {
                pending::<()>().await;
            }
        };
        let response = tokio::select! {
            biased;
            () = cancelled => return Err(DecisionError::Cancelled),
            result = timeout(self.timeout, self.post(body)) => result.map_err(|_| HttpError::TimedOut)??,
        };
        decode(&input.questions, response, input.min_confidence)
    }
}
