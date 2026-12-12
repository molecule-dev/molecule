//! Document extraction through the Molecule services gateway.

use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    document_text::{
        Document, DocumentTextError, DocumentTextProvider, Extraction, MAX_PAGES, MAX_TEXT_CHARS,
        Options,
    },
    http::HttpError,
    secrets::{Definitions, environment},
};
use molecule_api_http::hosted_services::{GatewayConfig, HostedClient, project_key_definition};
use serde::Serialize;
use serde_json::Value;

pub use molecule_api_http::hosted_services::DEFAULT_SERVICES_URL;

const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const MISSING_KEY: &str = "hostedServices.error.tokenInvalid";

fn is_public_key(key: &str) -> bool {
    matches!(
        key,
        "hostedServices.error.invalidInput"
            | "hostedServices.error.inputTooLarge"
            | "hostedServices.error.tokenInvalid"
            | "hostedServices.error.invalidResponse"
            | "broker.error.capacityPaused"
            | "broker.error.budgetExceeded"
            | "broker.error.rateLimited"
            | "broker.error.disabled"
            | "broker.error.scopeInsufficient"
    )
}

pub struct HostedOptions {
    pub endpoint: String,
    pub timeout: Duration,
}

impl Default for HostedOptions {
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
    pub fn new(key: Option<&str>, options: HostedOptions) -> Result<Self, DocumentTextError> {
        let client = HostedClient::new(
            key,
            GatewayConfig {
                services_url: options.endpoint.trim_end_matches('/').to_owned(),
                timeout: options.timeout,
            },
        )?;
        Ok(Self { client })
    }

    pub fn from_env() -> Result<Self, DocumentTextError> {
        let options = HostedOptions {
            endpoint: std::env::var("MOLECULE_SERVICES_URL")
                .unwrap_or_else(|_| DEFAULT_SERVICES_URL.to_owned()),
            ..HostedOptions::default()
        };
        let key = environment("MOLECULE_API_KEY");
        Self::new(key.as_ref().map(|value| value.expose()), options)
    }

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(project_key_definition());
    }
}

#[async_trait]
impl DocumentTextProvider for Hosted {
    async fn extract(
        &self,
        input: Document<'_>,
        options: Options,
    ) -> Result<Extraction, DocumentTextError> {
        input.validate().map_err(|error| match error {
            DocumentTextError::TooLarge => service(413, "hostedServices.error.inputTooLarge"),
            _ => service(400, "hostedServices.error.invalidInput"),
        })?;
        if !self.client.has_project_key() {
            return Err(service(401, MISSING_KEY));
        }
        let extraction_options = RequestOptions {
            password: input.password,
            max_pages: options.max_pages.map(|limit| limit.get()),
            include_pages: options.include_pages,
        };
        let request = Request {
            pdf: STANDARD.encode(input.data),
            options: (!extraction_options.is_empty()).then_some(extraction_options),
        };
        let response: Value = self
            .client
            .post_with_error_key_filter(
                "pdf",
                "to-text",
                &request,
                MISSING_KEY,
                MAX_RESPONSE_BYTES,
                is_public_key,
            )
            .await
            .map_err(|failure| DocumentTextError::Service {
                status: match failure.kind {
                    HttpError::Rejected(status) => status,
                    _ => 502,
                },
                key: failure.error_key,
                retry_after_seconds: failure.retry_after_seconds,
            })?;
        let result: Extraction = serde_json::from_value(response)
            .map_err(|_| service(502, "hostedServices.error.upstreamFailed"))?;
        let included = options.include_pages.unwrap_or(true);
        let max_pages = options.max_pages.map_or(MAX_PAGES, |limit| limit.get());
        let expected = result.page_count.min(u32::from(max_pages));
        let expected = if included { expected } else { 0 };
        if result.text.encode_utf16().count() > MAX_TEXT_CHARS
            || result.pages.len() != expected as usize
            || result.pages_omitted != result.page_count - expected
            || result
                .pages
                .iter()
                .enumerate()
                .any(|(index, page)| page.page_number != index as u32 + 1)
        {
            return Err(service(502, "hostedServices.error.upstreamFailed"));
        }
        Ok(result)
    }
}

#[derive(Serialize)]
struct Request<'a> {
    pdf: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<RequestOptions<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RequestOptions<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    password: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_pages: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    include_pages: Option<bool>,
}

impl RequestOptions<'_> {
    const fn is_empty(&self) -> bool {
        self.password.is_none() && self.max_pages.is_none() && self.include_pages.is_none()
    }
}

fn service(status: u16, key: &str) -> DocumentTextError {
    DocumentTextError::Service {
        status,
        key: Some(key.to_owned()),
        retry_after_seconds: None,
    }
}
