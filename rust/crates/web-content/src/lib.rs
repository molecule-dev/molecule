//! Hosted web content transport for raw and browser extraction.

use std::time::Duration;

use async_trait::async_trait;
use molecule_api::{
    http::HttpError,
    web_content::{
        Html, MAX_CONTENT_CHARS, MAX_HTML_CHARS, MAX_LINK_TEXT_CHARS, MAX_LINKS, MAX_SETTLE_MS,
        MAX_URL_CHARS, Options, ReadError, ReadableContent, WebContentProvider,
    },
};
use molecule_api_http::{
    hosted_services::{GatewayConfig, HostedClient, ServiceError},
    outbound::is_private_host,
};
use serde::Serialize;
use url::Url;

pub struct Hosted {
    gateway: HostedClient,
}

impl Hosted {
    pub fn new(key: Option<&str>, config: GatewayConfig) -> Result<Self, HttpError> {
        Ok(Self {
            gateway: HostedClient::new(key, config)?,
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let config = GatewayConfig {
            timeout: Duration::from_secs(60),
            ..GatewayConfig::from_env()
        };
        Self::new(std::env::var("MOLECULE_API_KEY").ok().as_deref(), config)
    }

    async fn request(
        &self,
        operation: &str,
        payload: &impl Serialize,
    ) -> Result<ReadableContent, ReadError> {
        let result: ReadableContent = self
            .gateway
            .post(
                "web-content",
                operation,
                payload,
                "hostedServices.error.tokenInvalid",
            )
            .await
            .map_err(service_error)?;
        if result.content.encode_utf16().count() > MAX_CONTENT_CHARS
            || result.links.as_ref().is_some_and(|links| {
                links.len() > MAX_LINKS
                    || links.iter().any(|link| {
                        link.text.encode_utf16().count() > MAX_LINK_TEXT_CHARS
                            || http_url(&link.url).is_err()
                    })
            })
        {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(result)
    }
}

#[async_trait]
impl WebContentProvider for Hosted {
    fn name(&self) -> &str {
        "molecule"
    }

    async fn fetch(
        &self,
        url: &str,
        options: Option<&Options>,
    ) -> Result<ReadableContent, ReadError> {
        let target = http_url(url)?;
        if target.host_str().is_some_and(is_private_host) {
            return Err(refused(400, "hostedServices.error.invalidInput"));
        }
        validate_options(options)?;
        self.request("fetch", &Fetch { url, options }).await
    }

    async fn extract(
        &self,
        source: &Html,
        options: Option<&Options>,
    ) -> Result<ReadableContent, ReadError> {
        if source.html.is_empty() {
            return Err(refused(400, "hostedServices.error.invalidInput"));
        }
        if source.html.encode_utf16().count() > MAX_HTML_CHARS {
            return Err(refused(413, "hostedServices.error.inputTooLarge"));
        }
        if let Some(base) = &source.base_url {
            http_url(base)?;
        }
        validate_options(options)?;
        self.request("extract", &Extract { source, options }).await
    }
}

#[derive(Serialize)]
struct Fetch<'a> {
    url: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<&'a Options>,
}

#[derive(Serialize)]
struct Extract<'a> {
    #[serde(flatten)]
    source: &'a Html,
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<&'a Options>,
}

fn validate_options(options: Option<&Options>) -> Result<(), ReadError> {
    if options
        .and_then(|options| options.settle_ms)
        .is_some_and(|delay| delay > MAX_SETTLE_MS)
    {
        return Err(refused(400, "hostedServices.error.invalidInput"));
    }
    Ok(())
}

fn http_url(input: &str) -> Result<Url, ReadError> {
    let invalid = || refused(400, "hostedServices.error.invalidInput");
    if !(1..=MAX_URL_CHARS).contains(&input.encode_utf16().count()) {
        return Err(invalid());
    }
    let parsed = Url::parse(input).map_err(|_| invalid())?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.host().is_none()
    {
        return Err(invalid());
    }
    Ok(parsed)
}

fn service_error(error: ServiceError) -> ReadError {
    ReadError::new(error.kind, error.error_key)
}

fn refused(status: u16, key: &'static str) -> ReadError {
    ReadError::new(HttpError::Rejected(status), Some(key.to_owned()))
}
