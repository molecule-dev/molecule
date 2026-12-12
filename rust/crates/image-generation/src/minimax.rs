use std::{fmt, time::Duration};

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
use molecule_api_http::{ServiceClient, json, json_with_limit, send};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::{Host, Url};

use super::decode_image;

pub const MINIMAX_DEFAULT_BASE_URL: &str = "https://api.minimax.io";
pub const MINIMAX_DEFAULT_MODEL: &str = "MiniMax-H3-Image";
pub const MINIMAX_DEFAULT_TIMEOUT: Duration = Duration::from_secs(610);
pub const MINIMAX_MODELS: [&str; 2] = ["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"];
pub const MINIMAX_MAX_REFERENCES: usize = 16;
const MAX_REFERENCE_BYTES: usize = 20 * 1024 * 1024;
const MAX_ERROR_BYTES: usize = 8 * 1024;

/// MiniMax failure details bounded to the HTTP status and recognized vendor codes.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MiniMaxImageError {
    pub http: HttpError,
    code: Option<String>,
}

impl MiniMaxImageError {
    /// Returns a numeric or recognized categorical code from the provider.
    pub fn code(&self) -> Option<&str> {
        self.code.as_deref()
    }
}

impl From<HttpError> for MiniMaxImageError {
    fn from(http: HttpError) -> Self {
        Self { http, code: None }
    }
}

impl fmt::Display for MiniMaxImageError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.http.fmt(formatter)
    }
}

impl std::error::Error for MiniMaxImageError {}

pub struct MiniMaxConfig {
    pub base_url: String,
    pub default_model: String,
    pub timeout: Duration,
    pub disable_prompt_enhancement: bool,
}

impl Default for MiniMaxConfig {
    fn default() -> Self {
        Self {
            base_url: MINIMAX_DEFAULT_BASE_URL.to_owned(),
            default_model: MINIMAX_DEFAULT_MODEL.to_owned(),
            timeout: MINIMAX_DEFAULT_TIMEOUT,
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
        definitions.register_many([
            Definition {
                help_url: Some("https://platform.minimax.io/".to_owned()),
                ..Definition::required(
                    "MINIMAX_API_KEY",
                    "MiniMax API key — Create an interface key in the MiniMax platform user center.",
                )
            },
            Definition {
                required: false,
                help_url: Some("https://platform.minimax.io/docs".to_owned()),
                example: Some("https://api.minimax.io".to_owned()),
                ..Definition::required(
                    "MINIMAX_BASE_URL",
                    "MiniMax API base URL — Override only for a broker or compatible endpoint. Defaults to https://api.minimax.io.",
                )
            },
            Definition {
                required: false,
                help_url: Some("https://platform.minimax.io/docs/guides/image-generation".to_owned()),
                example: Some(MINIMAX_MODELS[0].to_owned()),
                ..Definition::required(
                    "MINIMAX_IMAGE_MODEL",
                    "MiniMax image model id — One of MiniMax-H3-Image, MiniMax-H3-Image-Highspeed. Defaults to MiniMax-H3-Image.",
                )
            },
        ]);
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
        if let Ok(url) = std::env::var("MINIMAX_BASE_URL")
            && !url.trim().is_empty()
        {
            config.base_url = url;
        }
        if let Ok(model) = std::env::var("MINIMAX_IMAGE_MODEL")
            && !model.is_empty()
        {
            config.default_model = model;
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
    ) -> Result<GenerationResult, MiniMaxImageError> {
        let response = send(
            self.client
                .request(Method::POST, &["images", path])?
                .json(&request),
        )
        .await?;
        let status = response.status();
        if !status.is_success() {
            let code = json_with_limit::<VendorFailure>(response, MAX_ERROR_BYTES)
                .await
                .ok()
                .and_then(|reply| vendor_code(&reply.error?, true));
            return Err(MiniMaxImageError {
                http: HttpError::Rejected(status.as_u16()),
                code,
            });
        }
        let reply: Reply = json(response).await.map_err(|_| HttpError::Rejected(502))?;
        let mut first_failure = None;
        let images = reply
            .data
            .unwrap_or_default()
            .into_iter()
            .filter_map(|item| {
                if let Some(error) = item.error {
                    first_failure.get_or_insert_with(|| vendor_code(&error, false));
                    return None;
                }
                let url = item.url.filter(|value| !value.is_empty());
                let base64 = item.b64_json.filter(|value| !value.is_empty());
                if url.is_none() && base64.is_none() {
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
            return Err(MiniMaxImageError {
                http: HttpError::Rejected(502),
                code: first_failure.flatten(),
            });
        }
        Ok(GenerationResult {
            images,
            model: request.model.to_owned(),
        })
    }

    /// Generates an image while preserving bounded MiniMax failure details.
    pub async fn generate_with_diagnostics(
        &self,
        params: Generate<'_>,
    ) -> Result<GenerationResult, MiniMaxImageError> {
        let request = self.options(
            params.prompt,
            params.model,
            params.count,
            params.size,
            params.response_format,
        )?;
        self.generate_request("generations", request).await
    }

    /// Edits an image while preserving bounded MiniMax failure details.
    pub async fn edit_with_diagnostics(
        &self,
        params: Edit<'_>,
    ) -> Result<GenerationResult, MiniMaxImageError> {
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
        self.generate_request("edits", request).await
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

#[derive(Deserialize)]
struct VendorFailure {
    error: Option<Value>,
}

fn vendor_code(error: &Value, include_category: bool) -> Option<String> {
    let code = error.get("code").filter(|code| !code.is_null());
    let raw = if include_category {
        code.or_else(|| error.get("type"))
    } else {
        code
    }?;
    let text = match raw {
        Value::Number(number) => number.to_string(),
        Value::String(text) => text.clone(),
        _ => return None,
    };
    ((1..=6).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit())
        || matches!(
            text.as_str(),
            "invalid_request_error"
                | "authentication_error"
                | "rate_limit_error"
                | "server_error"
                | "insufficient_quota"
                | "content_policy_violation"
        ))
    .then_some(text)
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
        self.generate_with_diagnostics(params)
            .await
            .map_err(|error| error.http.into())
    }

    async fn edit(&self, params: Edit<'_>) -> Result<GenerationResult, ImageError> {
        self.edit_with_diagnostics(params)
            .await
            .map_err(|error| error.http.into())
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
    if value
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
    {
        let data = &value[5..];
        let (media, encoded) = data.split_once(',').ok_or(HttpError::InvalidRequest)?;
        if !media.eq_ignore_ascii_case("image/png;base64")
            && !media.eq_ignore_ascii_case("image/jpeg;base64")
            && !media.eq_ignore_ascii_case("image/webp;base64")
        {
            return Err(HttpError::InvalidRequest);
        }
        decode_image(ImageInput::Base64(encoded), MAX_REFERENCE_BYTES)?;
        return Ok(value.to_owned());
    }
    if value
        .get(..10)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("mm_file://"))
    {
        let id = &value[10..];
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
