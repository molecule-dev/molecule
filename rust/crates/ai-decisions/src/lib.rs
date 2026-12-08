//! Providers that share the SystemOne decision protocol and typed answers.

mod hosted;
mod llm;
mod profiles;
mod wire;

pub use hosted::{Hosted, HostedOptions};
pub use llm::{ChatSource, Llm, LlmOptions, extract_json_object};
pub use profiles::LiquidTarget;

use std::{future::pending, time::Duration};

use async_trait::async_trait;
use http::{HeaderMap, Method, header};
use molecule_api::{
    ai_decisions::{DecisionError, DecisionsProvider, Input, Outcome},
    http::HttpError,
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use tokio::time::{sleep, timeout};
use url::Url;

use profiles::Profile;
use wire::{Request, Response, decode};

pub struct Config {
    pub endpoint: String,
    pub api_key: Option<String>,
    pub model: Option<String>,
    pub headers: HeaderMap,
    pub timeout: Duration,
    pub retries: u8,
}

impl Config {
    pub fn jev(api_key: String) -> Self {
        Self {
            endpoint: "https://api.typesafe.ai".to_owned(),
            api_key: Some(api_key),
            model: Some("jev-latest".to_owned()),
            headers: HeaderMap::new(),
            timeout: Duration::from_secs(25),
            retries: 3,
        }
    }

    pub fn laya() -> Self {
        Self {
            endpoint: "http://localhost:8000".to_owned(),
            api_key: None,
            model: None,
            headers: HeaderMap::new(),
            timeout: Duration::from_secs(25),
            retries: 3,
        }
    }
}

pub struct SystemOne {
    profile: Profile,
    client: ServiceClient,
    model: Option<String>,
    headers: HeaderMap,
    timeout: Duration,
    retries: u8,
}

impl SystemOne {
    pub fn jev(config: Config) -> Result<Self, DecisionError> {
        if config
            .api_key
            .as_deref()
            .is_none_or(|key| key.trim().is_empty())
        {
            return Err(DecisionError::MissingApiKey);
        }
        Self::new(Profile::standard("jev"), config)
    }

    pub fn laya(config: Config) -> Result<Self, DecisionError> {
        Self::new(Profile::standard("laya"), config)
    }

    fn new(profile: Profile, mut config: Config) -> Result<Self, DecisionError> {
        let url = Url::parse(&config.endpoint).map_err(|_| DecisionError::Configuration)?;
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
            timeout: config.timeout,
            retries: config.retries,
        })
    }

    async fn post(&self, body: Vec<u8>) -> Result<Response, DecisionError> {
        for attempt in 0..=self.retries {
            let request = self
                .client
                .request(Method::POST, self.profile.path)?
                .headers(self.headers.clone())
                .header(header::CONTENT_TYPE, "application/json")
                .body(body.clone());
            let response = send(request).await?;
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
