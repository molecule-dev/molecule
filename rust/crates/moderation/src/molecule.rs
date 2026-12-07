//! Molecule-hosted moderation endpoint and billing refusals.

use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use http::{Method, header::AUTHORIZATION};
use molecule_api::http::HttpError;
use molecule_api::moderation::{Classifier, ModerationError, ModerationResult, Options};
use molecule_api_http::hosted_services::{
    DEFAULT_SERVICES_URL, is_service_key, secure_services_endpoint,
};
use molecule_api_http::{ServiceClient, json, send};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::{choose_mime, validate_threshold};

const MAX_IMAGE_BYTES: usize = 4 * 1024 * 1024;

pub struct MoleculeConfig {
    pub services_url: String,
    pub timeout: Duration,
}

impl Default for MoleculeConfig {
    fn default() -> Self {
        Self {
            services_url: DEFAULT_SERVICES_URL.to_owned(),
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct Molecule {
    client: ServiceClient,
    authenticated: bool,
}

impl Molecule {
    pub fn new(key: Option<&str>, config: MoleculeConfig) -> Result<Self, HttpError> {
        let endpoint =
            Url::parse(&config.services_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_services_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        let header = key
            .filter(|value| !value.is_empty())
            .map(|value| (AUTHORIZATION, format!("Bearer {value}")));
        let authenticated = header.is_some();
        let client = ServiceClient::new(endpoint.as_str(), header, config.timeout)?;
        Ok(Self {
            client,
            authenticated,
        })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = std::env::var("MOLECULE_API_KEY").ok();
        let mut config = MoleculeConfig::default();
        if let Ok(url) = std::env::var("MOLECULE_SERVICES_URL") {
            config.services_url = url;
        }
        Self::new(key.as_deref(), config)
    }

    async fn request(
        &self,
        operation: &str,
        body: &impl Serialize,
        options: &Options,
    ) -> Result<ModerationResult, ModerationError> {
        if !self.authenticated {
            return Err(rejected(401, "hostedServices.error.tokenInvalid"));
        }
        validate_threshold(options)?;
        let request = Request {
            payload: body,
            categories: &options.categories,
            threshold: options.threshold,
        };
        let response = send(
            self.client
                .request(Method::POST, &["moderation", operation])?
                .json(&request),
        )
        .await?;
        let status = response.status();
        if !status.is_success() {
            let error_key = json::<Refusal>(response)
                .await
                .ok()
                .and_then(|refusal| refusal.error_key)
                .filter(|key| is_service_key(key));
            return Err(ModerationError {
                kind: HttpError::Rejected(status.as_u16()),
                error_key,
            });
        }
        Ok(json(response).await?)
    }
}

#[derive(Serialize)]
struct Request<'a, T: Serialize> {
    #[serde(flatten)]
    payload: &'a T,
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    categories: &'a [String],
    #[serde(skip_serializing_if = "Option::is_none")]
    threshold: Option<f64>,
}

#[derive(Serialize)]
struct Text<'a> {
    content: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Image<'a> {
    image: String,
    mime_type: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refusal {
    error_key: Option<String>,
}

#[async_trait]
impl Classifier for Molecule {
    fn name(&self) -> &'static str {
        "molecule"
    }

    async fn check(
        &self,
        text: &str,
        options: &Options,
    ) -> Result<ModerationResult, ModerationError> {
        self.request("check", &Text { content: text }, options)
            .await
    }

    async fn check_image(
        &self,
        image: &[u8],
        mime_type: Option<&str>,
        options: &Options,
    ) -> Result<ModerationResult, ModerationError> {
        if image.len() > MAX_IMAGE_BYTES {
            return Err(rejected(413, "hostedServices.error.inputTooLarge"));
        }
        self.request(
            "check-image",
            &Image {
                image: STANDARD.encode(image),
                mime_type: choose_mime(mime_type)?,
            },
            options,
        )
        .await
    }
}

fn rejected(status: u16, key: &'static str) -> ModerationError {
    ModerationError {
        kind: HttpError::Rejected(status),
        error_key: Some(key.to_owned()),
    }
}
