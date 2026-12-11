//! Hosted summarization through the Molecule services gateway.

use std::time::Duration;

use async_trait::async_trait;
use molecule_api::{http::HttpError, secrets::Definitions};
use molecule_api_http::hosted_services::{
    DEFAULT_SERVICES_URL, GatewayConfig, HostedClient, project_key_definition,
};
use serde::Serialize;
use serde_json::Value;

use super::{SummarizeInput, SummarizeResult, Summarizer, SummaryFormat};
use crate::TextError;

pub const MAX_TEXT_CHARS: usize = 100_000;
pub const MAX_WORDS: u32 = 500;
pub const MAX_LENGTH: u32 = 1000;
pub const MAX_SENTENCES: usize = 10;
pub const MAX_ATTEMPTS: u16 = 5;
pub const MAX_FOCUS_CHARS: usize = 2000;
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const INVALID_RESPONSE: &str = "hostedServices.error.invalidResponse";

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
    client: HostedClient,
}

impl Hosted {
    pub fn new(key: Option<&str>, config: HostedConfig) -> Result<Self, HttpError> {
        let client = HostedClient::new(
            key,
            GatewayConfig {
                services_url: config.endpoint,
                timeout: config.timeout,
            },
        )?;
        Ok(Self { client })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let config = HostedConfig {
            endpoint: std::env::var("MOLECULE_SERVICES_URL")
                .unwrap_or_else(|_| DEFAULT_SERVICES_URL.to_owned()),
            ..HostedConfig::default()
        };
        Self::new(std::env::var("MOLECULE_API_KEY").ok().as_deref(), config)
    }

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(project_key_definition());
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

#[async_trait]
impl Summarizer for Hosted {
    fn name(&self) -> &str {
        "molecule"
    }

    async fn summarize(&self, input: SummarizeInput) -> Result<SummarizeResult, TextError> {
        validate(&input)?;
        if !self.client.has_project_key() {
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
        let operation = async {
            let response: Value = self
                .client
                .post_with_error_key_filter(
                    "summarization",
                    "summarize",
                    &request,
                    "hostedServices.error.tokenInvalid",
                    MAX_RESPONSE_BYTES,
                    is_public_key,
                )
                .await
                .map_err(|error| TextError::Service {
                    status: match error.kind {
                        HttpError::Rejected(status) => status,
                        _ => 502,
                    },
                    error_key: error.error_key,
                    retry_after_seconds: error.retry_after_seconds,
                })?;
            if !response.is_object() {
                return Err(service(502, "hostedServices.error.upstreamFailed"));
            }
            serde_json::from_value(response).map_err(|_| service(502, INVALID_RESPONSE))
        };
        tokio::select! {
            biased;
            () = input.cancellation.cancelled() => Err(TextError::Cancelled),
            result = operation => result,
        }
    }
}

fn is_public_key(key: &str) -> bool {
    matches!(
        key,
        "hostedServices.error.invalidInput"
            | "hostedServices.error.inputTooLarge"
            | "hostedServices.error.tokenInvalid"
            | INVALID_RESPONSE
            | "hostedServices.error.allowance"
            | "broker.error.budgetExceeded"
            | "broker.error.rateLimited"
            | "broker.error.disabled"
            | "broker.error.scopeInsufficient"
    )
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
        retry_after_seconds: None,
    }
}
