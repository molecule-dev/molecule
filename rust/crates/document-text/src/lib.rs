//! Document extraction through the Molecule services gateway.

use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use http::{Method, header};
use molecule_api::{
    document_text::{
        Document, DocumentTextError, DocumentTextProvider, Extraction, MAX_PAGES, MAX_TEXT_CHARS,
        Options,
    },
    http::HttpError,
};
use molecule_api_http::{
    ServiceClient,
    hosted_services::{DEFAULT_SERVICES_URL, is_service_key, secure_services_endpoint},
    json, send,
};
use serde::{Deserialize, Serialize};
use url::Url;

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
    client: ServiceClient,
    authenticated: bool,
}

impl Hosted {
    pub fn new(key: Option<&str>, options: HostedOptions) -> Result<Self, DocumentTextError> {
        let endpoint =
            Url::parse(&options.endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_services_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let credential = key
            .filter(|value| !value.is_empty())
            .map(|value| (header::AUTHORIZATION, format!("Bearer {value}")));
        let authenticated = credential.is_some();
        let client = ServiceClient::new(endpoint.as_str(), credential, options.timeout)?;
        Ok(Self {
            client,
            authenticated,
        })
    }

    pub fn from_env() -> Result<Self, DocumentTextError> {
        let options = HostedOptions {
            endpoint: std::env::var("MOLECULE_SERVICES_URL")
                .unwrap_or_else(|_| DEFAULT_SERVICES_URL.to_owned()),
            ..HostedOptions::default()
        };
        Self::new(std::env::var("MOLECULE_API_KEY").ok().as_deref(), options)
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
        if !self.authenticated {
            return Err(service(401, "hostedServices.error.tokenInvalid"));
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
        let response = send(
            self.client
                .request(Method::POST, &["pdf", "to-text"])?
                .json(&request),
        )
        .await?;
        let status = response.status();
        if !status.is_success() {
            let refusal = json::<Refusal>(response).await.ok();
            return Err(DocumentTextError::Service {
                status: status.as_u16(),
                key: refusal
                    .and_then(|error| error.error_key)
                    .filter(|key| is_service_key(key)),
            });
        }
        let result: Extraction = json(response)
            .await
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refusal {
    error_key: Option<String>,
}

fn service(status: u16, key: &str) -> DocumentTextError {
    DocumentTextError::Service {
        status,
        key: Some(key.to_owned()),
    }
}
