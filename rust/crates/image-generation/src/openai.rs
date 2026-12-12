use std::time::Duration;

use async_trait::async_trait;
use http::{
    Method,
    header::{AUTHORIZATION, RETRY_AFTER},
};
use molecule_api::ai_image_generation::{
    Capabilities, Edit, Generate, GeneratedImage, GenerationResult, ImageError, ImageProvider,
    ResponseFormat,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::ai_transport::{retry_after, secure_endpoint};
use molecule_api_http::{Incoming, ServiceClient, accepted, json, send};
use reqwest::multipart::{Form, Part};
use serde::{Deserialize, Serialize};
use url::Url;

use super::decode_image;

const MAX_FILE_BYTES: usize = 50 * 1024 * 1024;
const MAX_RETRIES: u64 = 3;

pub struct OpenAiConfig {
    pub base_url: String,
    pub default_model: String,
    pub default_size: String,
    pub default_quality: Option<String>,
    pub timeout: Duration,
}

impl Default for OpenAiConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.openai.com".to_owned(),
            default_model: "gpt-image-1".to_owned(),
            default_size: "1024x1024".to_owned(),
            default_quality: None,
            timeout: Duration::from_secs(120),
        }
    }
}

pub struct OpenAi {
    client: ServiceClient,
    config: OpenAiConfig,
}

impl OpenAi {
    pub fn register_secrets(definitions: &Definitions) {
        let mut definition = Definition::required(
            "OPENAI_API_KEY",
            "OpenAI API key — Create a secret key on the OpenAI platform (API keys page).",
        );
        definition.help_url = Some("https://platform.openai.com/api-keys".to_owned());
        definition.example = Some("sk-proj-...".to_owned());
        definitions.register(definition);
    }

    pub fn new(key: &SecretValue, config: OpenAiConfig) -> Result<Self, HttpError> {
        let mut endpoint =
            Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint)
            || config.default_model.is_empty()
            || config.default_size.is_empty()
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
        // A gateway can authenticate the application independently of an API key.
        let authorization = if key.expose().is_empty() {
            "Bearer".to_owned()
        } else {
            format!("Bearer {}", key.expose())
        };
        let client = ServiceClient::new(
            endpoint.as_str(),
            Some((AUTHORIZATION, authorization)),
            config.timeout,
        )?;
        Ok(Self { client, config })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = SecretValue::new(std::env::var("OPENAI_API_KEY").unwrap_or_default());
        let mut config = OpenAiConfig::default();
        if let Ok(url) = std::env::var("OPENAI_BASE_URL") {
            config.base_url = url;
        }
        Self::new(&key, config)
    }

    async fn request(
        &self,
        endpoint: &str,
        body: Request<'_>,
        model: &str,
    ) -> Result<GenerationResult, HttpError> {
        for attempt in 0..=MAX_RETRIES {
            let request = self.client.request(Method::POST, &["images", endpoint])?;
            let response = match &body {
                Request::Generate(generate) => send(request.json(generate)).await?,
                Request::Edit(edit) => send(request.multipart(edit.form()?)).await?,
            };
            if attempt < MAX_RETRIES && retryable(&response) {
                tokio::time::sleep(retry_after(response.headers().get(RETRY_AFTER), attempt)).await;
                continue;
            }
            let reply: Reply = json(accepted(response)?).await?;
            return Ok(GenerationResult {
                model: model.to_owned(),
                images: reply
                    .data
                    .into_iter()
                    .map(|image| GeneratedImage {
                        url: image.url.filter(|value| !value.is_empty()),
                        base64: image.b64_json.filter(|value| !value.is_empty()),
                        revised_prompt: image.revised_prompt.filter(|value| !value.is_empty()),
                        ..GeneratedImage::default()
                    })
                    .collect(),
            });
        }
        Err(HttpError::Unavailable)
    }
}

fn retryable(response: &Incoming) -> bool {
    matches!(response.status().as_u16(), 429 | 503 | 529)
}

#[derive(Serialize)]
struct Generation<'a> {
    model: &'a str,
    prompt: &'a str,
    n: u32,
    size: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    quality: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_format: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_format: Option<&'static str>,
}

struct EditRequest<'a> {
    model: &'a str,
    prompt: &'a str,
    size: Option<&'a str>,
    count: Option<u32>,
    image: Vec<u8>,
    mask: Option<Vec<u8>>,
}

impl EditRequest<'_> {
    fn form(&self) -> Result<Form, HttpError> {
        let mut form = Form::new()
            .text("model", self.model.to_owned())
            .text("prompt", self.prompt.to_owned());
        if let Some(count) = self.count {
            form = form.text("n", count.to_string());
        }
        if let Some(size) = self.size.filter(|size| !size.is_empty()) {
            form = form.text("size", size.to_owned());
        }
        form = form.part("image", png_part(self.image.clone(), "image.png")?);
        if let Some(mask) = &self.mask {
            form = form.part("mask", png_part(mask.clone(), "mask.png")?);
        }
        Ok(form)
    }
}

fn png_part(data: Vec<u8>, name: &'static str) -> Result<Part, HttpError> {
    Part::bytes(data)
        .file_name(name)
        .mime_str("image/png")
        .map_err(|_| HttpError::InvalidRequest)
}

enum Request<'a> {
    Generate(Generation<'a>),
    Edit(EditRequest<'a>),
}

#[derive(Deserialize)]
struct Reply {
    data: Vec<Image>,
}

#[derive(Deserialize)]
struct Image {
    url: Option<String>,
    b64_json: Option<String>,
    revised_prompt: Option<String>,
}

#[async_trait]
impl ImageProvider for OpenAi {
    fn name(&self) -> &'static str {
        "openai"
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            edit: true,
            ..Capabilities::default()
        }
    }

    async fn generate(&self, params: Generate<'_>) -> Result<GenerationResult, ImageError> {
        if params.prompt.trim().is_empty() || params.count == Some(0) {
            return Err(HttpError::InvalidRequest.into());
        }
        let model = params.model.unwrap_or(&self.config.default_model);
        let gpt = model.starts_with("gpt-image");
        let size = normalize_size(params.size.unwrap_or(&self.config.default_size), model);
        self.request(
            "generations",
            Request::Generate(Generation {
                model,
                prompt: params.prompt,
                n: params.count.unwrap_or(1),
                size,
                quality: params.quality.filter(|value| !value.is_empty()).or(self
                    .config
                    .default_quality
                    .as_deref()
                    .filter(|value| !value.is_empty())),
                output_format: gpt.then_some("png"),
                response_format: (!gpt && params.response_format == Some(ResponseFormat::Base64))
                    .then_some("b64_json"),
            }),
            model,
        )
        .await
        .map_err(Into::into)
    }

    async fn edit(&self, params: Edit<'_>) -> Result<GenerationResult, ImageError> {
        if params.prompt.trim().is_empty() || params.count == Some(0) {
            return Err(HttpError::InvalidRequest.into());
        }
        let model = params.model.unwrap_or(&self.config.default_model);
        let image = decode_image(params.image, MAX_FILE_BYTES)?;
        let mask = params
            .mask
            .map(|mask| decode_image(mask, MAX_FILE_BYTES))
            .transpose()?;
        self.request(
            "edits",
            Request::Edit(EditRequest {
                model,
                prompt: params.prompt,
                size: params.size,
                count: params.count,
                image,
                mask,
            }),
            model,
        )
        .await
        .map_err(Into::into)
    }
}

fn normalize_size<'a>(size: &'a str, model: &str) -> &'a str {
    let (portrait, landscape, allows_auto) = if model.starts_with("gpt-image") {
        ("1024x1536", "1536x1024", true)
    } else if model.starts_with("dall-e-3") {
        ("1024x1792", "1792x1024", false)
    } else {
        return size;
    };
    if matches!(size, "1024x1024")
        || size == portrait
        || size == landscape
        || (allows_auto && size == "auto")
    {
        return size;
    }
    let mut dimensions = size.split('x').map(|part| part.trim().parse::<f64>());
    let (Some(Ok(width)), Some(Ok(height))) = (dimensions.next(), dimensions.next()) else {
        return "1024x1024";
    };
    match (width, height) {
        (w, h) if w.is_finite() && h.is_finite() && w > h && h > 0.0 => landscape,
        (w, h) if w.is_finite() && h.is_finite() && h > w && w > 0.0 => portrait,
        _ => "1024x1024",
    }
}
