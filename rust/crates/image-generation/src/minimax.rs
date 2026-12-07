use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use http::{Method, header::AUTHORIZATION};
use molecule_api::ai_image_generation::{
    Capabilities, Edit, Generate, GeneratedImage, GenerationResult, ImageError, ImageInput,
    ImageProvider, ResponseFormat,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::{Host, Url};

use super::decode_image;

pub const MINIMAX_MODELS: [&str; 2] = ["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"];
pub const MINIMAX_MAX_REFERENCES: usize = 16;
const MAX_REFERENCE_BYTES: usize = 20 * 1024 * 1024;

pub struct MiniMaxConfig {
    pub base_url: String,
    pub default_model: String,
    pub timeout: Duration,
    pub disable_prompt_enhancement: bool,
}

impl Default for MiniMaxConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.minimax.io".to_owned(),
            default_model: MINIMAX_MODELS[0].to_owned(),
            timeout: Duration::from_secs(610),
            disable_prompt_enhancement: false,
        }
    }
}

pub struct MiniMax {
    client: ServiceClient,
    config: MiniMaxConfig,
}

impl MiniMax {
    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(Definition::required(
            "MINIMAX_API_KEY",
            "MiniMax API key for hosted H3 image generation.",
        ));
    }

    pub fn new(key: &SecretValue, config: MiniMaxConfig) -> Result<Self, HttpError> {
        let mut endpoint =
            Url::parse(config.base_url.trim()).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint)
            || key.expose().trim().is_empty()
            || !MINIMAX_MODELS.contains(&config.default_model.as_str())
        {
            return Err(HttpError::InvalidConfiguration);
        }
        if !endpoint.path().trim_end_matches('/').ends_with("/v1") {
            endpoint
                .path_segments_mut()
                .map_err(|_| HttpError::InvalidConfiguration)?
                .pop_if_empty()
                .push("v1");
        }
        let client = ServiceClient::new(
            endpoint.as_str(),
            Some((AUTHORIZATION, format!("Bearer {}", key.expose()))),
            config.timeout,
        )?;
        Ok(Self { client, config })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = SecretValue::new(
            std::env::var("MINIMAX_API_KEY").map_err(|_| HttpError::InvalidConfiguration)?,
        );
        let mut config = MiniMaxConfig::default();
        if let Ok(url) = std::env::var("MINIMAX_BASE_URL") {
            config.base_url = url;
        }
        if let Ok(model) = std::env::var("MINIMAX_IMAGE_MODEL") {
            if !model.is_empty() {
                config.default_model = model;
            }
        }
        Self::new(&key, config)
    }

    fn options<'a>(
        &'a self,
        prompt: &'a str,
        model: Option<&'a str>,
        count: Option<u32>,
        size: Option<&'a str>,
        response: Option<ResponseFormat>,
    ) -> Result<ImageRequest<'a>, HttpError> {
        let model = model.unwrap_or(&self.config.default_model);
        let count = count.unwrap_or(1);
        if prompt.trim().is_empty()
            || !MINIMAX_MODELS.contains(&model)
            || !(1..=10).contains(&count)
        {
            return Err(HttpError::InvalidRequest);
        }
        let size = size.filter(|value| *value != "auto").map(str::trim);
        if let Some(size) = size {
            let (width, height) = size.split_once('x').ok_or(HttpError::InvalidRequest)?;
            if width.is_empty()
                || height.is_empty()
                || ![width, height]
                    .into_iter()
                    .all(|side| side.bytes().all(|value| value.is_ascii_digit()))
            {
                return Err(HttpError::InvalidRequest);
            }
        }
        Ok(ImageRequest {
            model,
            prompt,
            n: count,
            size,
            response_format: (response == Some(ResponseFormat::Base64)).then_some("b64_json"),
            disable_prompt_enhanced: self.config.disable_prompt_enhancement.then_some(true),
            images: Vec::new(),
        })
    }

    async fn generate_request(
        &self,
        path: &str,
        request: ImageRequest<'_>,
    ) -> Result<GenerationResult, HttpError> {
        let response = send(
            self.client
                .request(Method::POST, &["images", path])?
                .json(&request),
        )
        .await?;
        let reply: Reply = json(accepted(response)?)
            .await
            .map_err(|_| HttpError::Rejected(502))?;
        let images = reply
            .data
            .unwrap_or_default()
            .into_iter()
            .filter_map(|item| {
                let url = item.url.filter(|value| !value.is_empty());
                let base64 = item.b64_json.filter(|value| !value.is_empty());
                if item.error.is_some() || (url.is_none() && base64.is_none()) {
                    return None;
                }
                Some(GeneratedImage {
                    url,
                    base64,
                    revised_prompt: item.revised_prompt.filter(|value| !value.is_empty()),
                    ..GeneratedImage::default()
                })
            })
            .collect::<Vec<_>>();
        if images.is_empty() {
            return Err(HttpError::Rejected(502));
        }
        Ok(GenerationResult {
            images,
            model: request.model.to_owned(),
        })
    }
}

#[derive(Serialize)]
struct Reference {
    image_url: String,
}

#[derive(Serialize)]
struct ImageRequest<'a> {
    model: &'a str,
    prompt: &'a str,
    n: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_format: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disable_prompt_enhanced: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    images: Vec<Reference>,
}

#[derive(Deserialize)]
struct Reply {
    data: Option<Vec<ReplyImage>>,
}

#[derive(Deserialize)]
struct ReplyImage {
    url: Option<String>,
    b64_json: Option<String>,
    revised_prompt: Option<String>,
    error: Option<Value>,
}

#[async_trait]
impl ImageProvider for MiniMax {
    fn name(&self) -> &'static str {
        "minimax"
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            edit: true,
            ..Capabilities::default()
        }
    }

    async fn generate(&self, params: Generate<'_>) -> Result<GenerationResult, ImageError> {
        let request = self.options(
            params.prompt,
            params.model,
            params.count,
            params.size,
            params.response_format,
        )?;
        self.generate_request("generations", request)
            .await
            .map_err(Into::into)
    }

    async fn edit(&self, params: Edit<'_>) -> Result<GenerationResult, ImageError> {
        if params.mask.is_some() || params.images.len() >= MINIMAX_MAX_REFERENCES {
            return Err(HttpError::InvalidRequest.into());
        }
        let mut request = self.options(
            params.prompt,
            params.model,
            params.count,
            params.size,
            params.response_format,
        )?;
        request.images = std::iter::once(params.image)
            .chain(params.images.iter().copied())
            .map(|input| reference_uri(input).map(|image_url| Reference { image_url }))
            .collect::<Result<_, _>>()?;
        self.generate_request("edits", request)
            .await
            .map_err(Into::into)
    }
}

fn reference_uri(input: ImageInput<'_>) -> Result<String, HttpError> {
    let input = match input {
        ImageInput::Uri(value) => return validated_uri(value.trim()),
        ImageInput::Base64(value) => {
            let value = value.trim();
            if ["http://", "https://", "mm_file:", "data:"]
                .iter()
                .any(|prefix| {
                    value
                        .get(..prefix.len())
                        .is_some_and(|start| start.eq_ignore_ascii_case(prefix))
                })
            {
                return validated_uri(value);
            }
            ImageInput::Base64(value)
        }
        bytes => bytes,
    };
    let data = decode_image(input, MAX_REFERENCE_BYTES)?;
    let mime = if data.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else {
        "image/png"
    };
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(data)))
}

fn validated_uri(value: &str) -> Result<String, HttpError> {
    if let Some(data) = value.strip_prefix("data:") {
        let (media, encoded) = data.split_once(',').ok_or(HttpError::InvalidRequest)?;
        if !matches!(
            media,
            "image/png;base64" | "image/jpeg;base64" | "image/webp;base64"
        ) {
            return Err(HttpError::InvalidRequest);
        }
        decode_image(ImageInput::Base64(encoded), MAX_REFERENCE_BYTES)?;
        return Ok(value.to_owned());
    }
    if let Some(id) = value.strip_prefix("mm_file://") {
        if !id.is_empty()
            && id.len() <= 256
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            return Ok(value.to_owned());
        }
        return Err(HttpError::InvalidRequest);
    }
    let url = Url::parse(value).map_err(|_| HttpError::InvalidRequest)?;
    let Some(Host::Domain(domain)) = url.host() else {
        return Err(HttpError::InvalidRequest);
    };
    if !matches!(url.scheme(), "https" | "http")
        || !url.username().is_empty()
        || url.password().is_some()
        || !domain.contains('.')
        || [".localhost", ".local", ".internal"]
            .iter()
            .any(|suffix| domain.trim_end_matches('.').ends_with(suffix))
    {
        return Err(HttpError::InvalidRequest);
    }
    Ok(url.to_string())
}
