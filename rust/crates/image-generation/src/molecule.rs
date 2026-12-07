use std::time::Duration;

use async_trait::async_trait;
use http::{Method, header::AUTHORIZATION};
use molecule_api::ai_image_generation::{
    Generate, GeneratedImage, GenerationResult, ImageError, ImageProvider,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::hosted_services::{
    DEFAULT_SERVICES_URL, is_service_key, secure_services_endpoint,
};
use molecule_api_http::{ServiceClient, json, send};
use serde::{Deserialize, Serialize};
use url::Url;

pub const HOSTED_MAX_PROMPT_CHARS: usize = 2000;
pub const HOSTED_MAX_IMAGES: u32 = 4;
pub const HOSTED_MODELS: [&str; 3] = ["gpt-image-1.5", "gpt-image-1", "gpt-image-1-mini"];
pub const HOSTED_SIZES: [&str; 3] = ["1024x1024", "1024x1536", "1536x1024"];
pub const HOSTED_QUALITIES: [&str; 3] = ["low", "medium", "high"];

pub struct MoleculeConfig {
    pub services_url: String,
    pub timeout: Duration,
}

impl Default for MoleculeConfig {
    fn default() -> Self {
        Self {
            services_url: DEFAULT_SERVICES_URL.to_owned(),
            timeout: Duration::from_secs(120),
        }
    }
}

pub struct Molecule {
    client: ServiceClient,
    authenticated: bool,
}

impl Molecule {
    pub fn new(key: Option<&SecretValue>, config: MoleculeConfig) -> Result<Self, HttpError> {
        let endpoint =
            Url::parse(&config.services_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_services_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        let header = key
            .filter(|value| !value.expose().is_empty())
            .map(|value| (AUTHORIZATION, format!("Bearer {}", value.expose())));
        let authenticated = header.is_some();
        let client = ServiceClient::new(endpoint.as_str(), header, config.timeout)?;
        Ok(Self {
            client,
            authenticated,
        })
    }

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(Definition::required(
            "MOLECULE_API_KEY",
            "Molecule project key with the hosted image generation scope.",
        ));
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = std::env::var("MOLECULE_API_KEY").ok().map(SecretValue::new);
        let mut config = MoleculeConfig::default();
        if let Ok(url) = std::env::var("MOLECULE_SERVICES_URL") {
            config.services_url = url;
        }
        Self::new(key.as_ref(), config)
    }
}

#[derive(Serialize)]
struct Request<'a> {
    prompt: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    n: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quality: Option<&'a str>,
}

#[derive(Deserialize)]
struct Reply {
    model: String,
    images: Vec<HostedImage>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostedImage {
    base64: Option<String>,
    revised_prompt: Option<String>,
    seed: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServiceRejection {
    error_key: Option<String>,
}

fn reject(status: u16, key: Option<&str>) -> ImageError {
    ImageError {
        http: HttpError::Rejected(status),
        error_key: key.map(str::to_owned),
    }
}

#[async_trait]
impl ImageProvider for Molecule {
    fn name(&self) -> &'static str {
        "molecule"
    }

    async fn generate(&self, params: Generate<'_>) -> Result<GenerationResult, ImageError> {
        if params.prompt.trim().is_empty() {
            return Err(reject(400, None));
        }
        if params.prompt.encode_utf16().count() > HOSTED_MAX_PROMPT_CHARS {
            return Err(reject(413, Some("hostedServices.error.inputTooLarge")));
        }
        if params
            .count
            .is_some_and(|count| !(1..=HOSTED_MAX_IMAGES).contains(&count))
            || params
                .model
                .is_some_and(|model| !HOSTED_MODELS.contains(&model))
            || params
                .size
                .is_some_and(|size| !HOSTED_SIZES.contains(&size))
            || params
                .quality
                .is_some_and(|quality| !HOSTED_QUALITIES.contains(&quality))
        {
            return Err(reject(400, Some("hostedServices.error.invalidInput")));
        }
        if !self.authenticated {
            return Err(reject(401, Some("hostedServices.error.tokenInvalid")));
        }
        let body = Request {
            prompt: params.prompt,
            n: params.count,
            model: params.model,
            size: params.size,
            quality: params.quality,
        };
        let response = send(
            self.client
                .request(Method::POST, &["image-generation", "generate"])?
                .json(&body),
        )
        .await?;
        let status = response.status();
        if !status.is_success() {
            let error_key = json::<ServiceRejection>(response)
                .await
                .ok()
                .and_then(|value| value.error_key)
                .filter(|key| is_service_key(key));
            return Err(ImageError {
                http: HttpError::Rejected(status.as_u16()),
                error_key,
            });
        }
        let reply: Reply = json(response).await.map_err(|_| reject(502, None))?;
        if reply.model.trim().is_empty() {
            return Err(reject(502, None));
        }
        let images = reply
            .images
            .into_iter()
            .map(|image| GeneratedImage {
                base64: image.base64,
                revised_prompt: image.revised_prompt,
                seed: image.seed,
                ..GeneratedImage::default()
            })
            .collect();
        Ok(GenerationResult {
            images,
            model: reply.model,
        })
    }
}
