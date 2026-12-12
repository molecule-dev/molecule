//! Dropbox Sign transport and authenticated canonical webhook state.

mod wire;

use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use http::{HeaderMap, Method, header};
use molecule_api::{
    esign::{Document, EsignProvider, NewRequest, SignatureRequest, WebhookEvent, WebhookKind},
    http::HttpError,
    secrets::{Definition, Definitions},
};
use molecule_api_http::{
    ServiceClient, accepted, body, hosted_services::secure_services_endpoint, json, send,
};
use reqwest::multipart::{Form, Part};
use serde_json::Value;
use url::Url;
use zeroize::Zeroizing;

pub const DEFAULT_ENDPOINT: &str = "https://api.hellosign.com/v3";
const MAX_UPLOAD: usize = 24 * 1024 * 1024;

pub struct HelloSignConfig {
    pub endpoint: String,
    pub timeout: Duration,
}

impl Default for HelloSignConfig {
    fn default() -> Self {
        Self {
            endpoint: DEFAULT_ENDPOINT.to_owned(),
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct HelloSign {
    client: ServiceClient,
    secret: Zeroizing<Vec<u8>>,
}

impl HelloSign {
    pub fn new(key: &str, config: HelloSignConfig) -> Result<Self, HttpError> {
        let endpoint = Url::parse(&config.endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if key.trim().is_empty()
            || key.contains([':', '\r', '\n'])
            || !secure_services_endpoint(&endpoint)
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let encoded = STANDARD.encode(format!("{key}:"));
        let client = ServiceClient::new(
            endpoint.as_str(),
            Some((header::AUTHORIZATION, format!("Basic {encoded}"))),
            config.timeout,
        )?;
        Ok(Self {
            client,
            secret: Zeroizing::new(key.as_bytes().to_vec()),
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let key = Zeroizing::new(
            std::env::var("HELLOSIGN_API_KEY").map_err(|_| HttpError::InvalidConfiguration)?,
        );
        Self::new(key.as_str(), HelloSignConfig::default())
    }

    pub fn register_secrets(definitions: &Definitions) {
        let mut key = Definition::required(
            "HELLOSIGN_API_KEY",
            "Dropbox Sign (HelloSign) API key — Generate an API key in Dropbox Sign → Account settings → API.",
        );
        key.help_url = Some("https://app.hellosign.com/home/myAccount#api".into());
        definitions.register(key);
    }

    async fn request_status(&self, id: &str) -> Result<wire::RawRequest, HttpError> {
        validate_id(id)?;
        let response = send(
            self.client
                .request(Method::GET, &["signature_request", id])?,
        )
        .await?;
        let result: wire::Response = json(accepted(response)?).await?;
        if result.signature_request.signature_request_id != id {
            return Err(HttpError::InvalidResponse);
        }
        Ok(result.signature_request)
    }
}

#[async_trait]
impl EsignProvider for HelloSign {
    async fn create_signature_request(
        &self,
        input: NewRequest,
    ) -> Result<SignatureRequest, HttpError> {
        validate_input(&input)?;
        let request = match &input.document {
            Document::Bytes(bytes) => {
                if bytes.is_empty() || bytes.len() > MAX_UPLOAD {
                    return Err(HttpError::InvalidRequest);
                }
                let part = Part::bytes(bytes.clone())
                    .file_name("document.pdf")
                    .mime_str("application/octet-stream")
                    .map_err(|_| HttpError::InvalidRequest)?;
                self.client
                    .request(Method::POST, &["signature_request", "send"])?
                    .multipart(send_form(&input).part("file[0]", part))
            }
            Document::Url { url, .. } => {
                validate_document_url(url)?;
                self.client
                    .request(Method::POST, &["signature_request", "send"])?
                    .json(&wire::url_request(&input, url))
            }
            Document::Template {
                template_id,
                prefill,
            } => {
                validate_id(template_id)?;
                self.client
                    .request(Method::POST, &["signature_request", "send_with_template"])?
                    .json(&wire::template_request(
                        &input,
                        template_id,
                        prefill.as_ref(),
                    ))
            }
        };
        let response: wire::Response = json(accepted(send(request).await?)?).await?;
        response.signature_request.normalize()
    }

    async fn get_signature_request(&self, id: &str) -> Result<SignatureRequest, HttpError> {
        self.request_status(id).await?.normalize()
    }

    async fn cancel_signature_request(&self, id: &str) -> Result<(), HttpError> {
        validate_id(id)?;
        accepted(
            send(
                self.client
                    .request(Method::POST, &["signature_request", "cancel", id])?,
            )
            .await?,
        )?;
        Ok(())
    }

    async fn get_signed_document(&self, id: &str) -> Result<Vec<u8>, HttpError> {
        validate_id(id)?;
        let request = self
            .client
            .request(Method::GET, &["signature_request", "files", id])?
            .query(&[("file_type", "pdf")]);
        let bytes = body(accepted(send(request).await?)?).await?;
        if !bytes.starts_with(b"%PDF-") {
            return Err(HttpError::InvalidResponse);
        }
        Ok(bytes)
    }

    async fn process_webhook(
        &self,
        _headers: &HeaderMap,
        payload: Value,
    ) -> Result<WebhookEvent, HttpError> {
        let callback = wire::Callback::verify(payload, &self.secret)?;
        if callback.kind == WebhookKind::Unknown && callback.request_id.is_empty() {
            return Ok(WebhookEvent {
                kind: WebhookKind::Unknown,
                signature_request_id: String::new(),
                raw: callback.raw,
                signer_email: None,
            });
        }
        // The official hash covers the event timestamp and kind. Use the API
        // owner's canonical state for the request and any affected signer.
        let canonical = self.request_status(&callback.request_id).await?;
        callback.normalize(&canonical)
    }
}

fn send_form(input: &NewRequest) -> Form {
    let mut form = Form::new()
        .text("title", input.title.clone())
        .text("subject", input.title.clone());
    if let Some(message) = input.message.as_ref().filter(|message| !message.is_empty()) {
        form = form.text("message", message.clone());
    }
    for (index, signer) in input.signers.iter().enumerate() {
        form = form
            .text(format!("signers[{index}][name]"), signer.name.clone())
            .text(
                format!("signers[{index}][email_address]"),
                signer.email.clone(),
            );
        if let Some(role) = signer.role.as_ref().filter(|role| !role.is_empty()) {
            form = form.text(format!("signers[{index}][role]"), role.clone());
        }
    }
    for (index, cc) in input.ccs.iter().flatten().enumerate() {
        form = form.text(format!("cc_email_addresses[{index}]"), cc.clone());
    }
    form
}

fn validate_id(id: &str) -> Result<(), HttpError> {
    if (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        Ok(())
    } else {
        Err(HttpError::InvalidRequest)
    }
}

fn validate_document_url(url: &str) -> Result<(), HttpError> {
    let parsed = Url::parse(url).map_err(|_| HttpError::InvalidRequest)?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed
            .host_str()
            .is_none_or(molecule_api_http::outbound::is_private_host)
    {
        return Err(HttpError::InvalidRequest);
    }
    Ok(())
}

fn validate_input(input: &NewRequest) -> Result<(), HttpError> {
    let valid = |email: &str| {
        !email.chars().any(char::is_whitespace)
            && email.split_once('@').is_some_and(|(user, domain)| {
                !user.is_empty() && !domain.is_empty() && !domain.contains('@')
            })
    };
    if input.title.trim().is_empty()
        || input.signers.is_empty()
        || input
            .signers
            .iter()
            .any(|signer| signer.name.trim().is_empty() || !valid(&signer.email))
        || input.ccs.iter().flatten().any(|cc| !valid(cc))
    {
        return Err(HttpError::InvalidRequest);
    }
    Ok(())
}
