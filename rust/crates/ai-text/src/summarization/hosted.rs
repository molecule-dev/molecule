//! Hosted summarization through the Molecule services gateway.

use std::time::Duration;

use async_trait::async_trait;
use http::{Method, header::AUTHORIZATION};
use molecule_api::http::HttpError;
use molecule_api_http::{
    ServiceClient,
    hosted_services::{DEFAULT_SERVICES_URL, is_service_key, secure_services_endpoint},
    json, send,
};
use serde::{Deserialize, Serialize};
use url::Url;

use super::{SummarizeInput, SummarizeResult, Summarizer, SummaryFormat};
use crate::TextError;

pub const MAX_TEXT_CHARS: usize = 100_000;
pub const MAX_WORDS: u32 = 500;
pub const MAX_LENGTH: u32 = 1000;
pub const MAX_SENTENCES: usize = 10;
pub const MAX_ATTEMPTS: u16 = 5;
pub const MAX_FOCUS_CHARS: usize = 2000;

pub struct HostedConfig {
    pub endpoint: String,
    pub timeout: Duration,
}

impl Default for HostedConfig {
    fn default() -> Self {
        Self {
            endpoint: DEFAULT_SERVICES_URL.to_owned(),
            timeout: Duration::from_secs(60),
        }
    }
}

pub struct Hosted {
    client: ServiceClient,
    authenticated: bool,
}

impl Hosted {
    pub fn new(key: Option<&str>, config: HostedConfig) -> Result<Self, HttpError> {
        let endpoint = Url::parse(&config.endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_services_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        let credential = key
            .filter(|key| !key.is_empty())
            .map(|key| (AUTHORIZATION, format!("Bearer {key}")));
        let authenticated = credential.is_some();
        let client = ServiceClient::new(endpoint.as_str(), credential, config.timeout)?;
        Ok(Self {
            client,
            authenticated,
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let config = HostedConfig {
            endpoint: std::env::var("MOLECULE_SERVICES_URL")
                .unwrap_or_else(|_| DEFAULT_SERVICES_URL.to_owned()),
            ..HostedConfig::default()
        };
        Self::new(std::env::var("MOLECULE_API_KEY").ok().as_deref(), config)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Request<'a> {
    text: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_length: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_words: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sentences: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempts: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    format: Option<SummaryFormat>,
    #[serde(skip_serializing_if = "Option::is_none")]
    focus: Option<&'a str>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refusal {
    error_key: Option<String>,
}

#[async_trait]
impl Summarizer for Hosted {
    fn name(&self) -> &str {
        "molecule"
    }

    async fn summarize(&self, input: SummarizeInput) -> Result<SummarizeResult, TextError> {
        validate(&input)?;
        if !self.authenticated {
            return Err(service(401, "hostedServices.error.tokenInvalid"));
        }
        let request = Request {
            text: &input.text,
            max_length: input.max_length,
            max_words: input.max_words,
            sentences: input.sentences,
            attempts: input.attempts,
            format: input.format,
            focus: input.focus.as_deref(),
        };
        let request = self
            .client
            .request(Method::POST, &["summarization", "summarize"])
            .map_err(TextError::Transport)?
            .json(&request);
        let operation = async {
            let response = send(request).await.map_err(TextError::Transport)?;
            let status = response.status().as_u16();
            if !(200..300).contains(&status) {
                let error_key = json::<Refusal>(response)
                    .await
                    .ok()
                    .and_then(|reply| reply.error_key)
                    .filter(|key| is_service_key(key));
                return Err(TextError::Service { status, error_key });
            }
            json(response)
                .await
                .map_err(|_| service(status, "hostedServices.error.invalidResponse"))
        };
        tokio::select! {
            biased;
            () = input.cancellation.cancelled() => Err(TextError::Cancelled),
            result = operation => result,
        }
    }
}

fn validate(input: &SummarizeInput) -> Result<(), TextError> {
    if input.text.encode_utf16().count() > MAX_TEXT_CHARS {
        return Err(service(413, "hostedServices.error.inputTooLarge"));
    }
    if input.text.is_empty()
        || input
            .max_length
            .is_some_and(|value| !(1..=MAX_LENGTH).contains(&value))
        || input
            .max_words
            .is_some_and(|value| !(1..=MAX_WORDS).contains(&value))
        || input
            .sentences
            .is_some_and(|value| !(1..=MAX_SENTENCES).contains(&value))
        || input
            .attempts
            .is_some_and(|value| !(1..=MAX_ATTEMPTS).contains(&value))
        || input
            .focus
            .as_ref()
            .is_some_and(|focus| focus.encode_utf16().count() > MAX_FOCUS_CHARS)
    {
        return Err(service(400, "hostedServices.error.invalidInput"));
    }
    Ok(())
}

fn service(status: u16, key: &str) -> TextError {
    TextError::Service {
        status,
        error_key: Some(key.to_owned()),
    }
}
