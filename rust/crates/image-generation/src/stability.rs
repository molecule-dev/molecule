use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use http::{
    Method,
    header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, RETRY_AFTER},
};
use molecule_api::ai_image_generation::{
    Capabilities, DetailedGenerate, Generate, GeneratedImage, GenerationResult, ImageError,
    ImageProvider, OutputFormat, Transform, Upscale,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::ai_transport::{retry_after, secure_endpoint};
use molecule_api_http::{ServiceClient, accepted, body, json, send};
use reqwest::multipart::{Form, Part};
use serde::Deserialize;
use url::Url;

use super::decode_image;

const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
const SD3_MODELS: [&str; 6] = [
    "sd3.5-large",
    "sd3.5-large-turbo",
    "sd3.5-medium",
    "sd3-large",
    "sd3-large-turbo",
    "sd3-medium",
];

pub struct StabilityConfig {
    pub base_url: String,
    pub default_model: String,
    pub max_retries: u32,
    pub timeout: Duration,
}

impl Default for StabilityConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.stability.ai".to_owned(),
            default_model: "sd3.5-large".to_owned(),
            max_retries: 3,
            timeout: Duration::from_secs(120),
        }
    }
}

pub struct Stability {
    client: ServiceClient,
    config: StabilityConfig,
}

impl Stability {
    pub fn new(key: &SecretValue, config: StabilityConfig) -> Result<Self, HttpError> {
        let mut endpoint =
            Url::parse(config.base_url.trim()).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint)
            || key.expose().trim().is_empty()
            || config.default_model.is_empty()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        if !endpoint
            .path()
            .trim_end_matches('/')
            .ends_with("/v2beta/stable-image")
        {
            endpoint
                .path_segments_mut()
                .map_err(|_| HttpError::InvalidConfiguration)?
                .pop_if_empty()
                .extend(["v2beta", "stable-image"]);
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
            std::env::var("STABILITY_API_KEY").map_err(|_| HttpError::InvalidConfiguration)?,
        );
        let mut config = StabilityConfig::default();
        if let Ok(url) = std::env::var("STABILITY_BASE_URL")
            && !url.trim().is_empty()
        {
            config.base_url = url;
        }
        Self::new(&key, config)
    }

    pub fn register_secrets(definitions: &Definitions) {
        let mut definition = Definition::required(
            "STABILITY_API_KEY",
            "Stability AI API key — Create an API key under Account → API keys on the Stability platform.",
        );
        definition.help_url = Some("https://platform.stability.ai/account/keys".to_owned());
        definition.example = Some("sk-...".to_owned());
        definitions.register(definition);
    }

    async fn request(
        &self,
        path: &[&str],
        data: &FormInput,
        format: OutputFormat,
    ) -> Result<GeneratedImage, HttpError> {
        for attempt in 0..=self.config.max_retries {
            let response = send(
                self.client
                    .request(Method::POST, path)?
                    .header(ACCEPT, "application/json")
                    .multipart(data.build()),
            )
            .await?;
            if attempt < self.config.max_retries
                && matches!(response.status().as_u16(), 429 | 500 | 502 | 503 | 529)
            {
                tokio::time::sleep(retry_after(
                    response.headers().get(RETRY_AFTER),
                    u64::from(attempt),
                ))
                .await;
                continue;
            }
            let response = accepted(response)?;
            let json_response = response
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.split(';').next())
                .is_some_and(|media| media.trim().eq_ignore_ascii_case("application/json"));
            let (data, base64, seed) = if json_response {
                let payload: JsonImage = json(response).await?;
                let decoded = STANDARD
                    .decode(&payload.image)
                    .map_err(|_| HttpError::InvalidResponse)?;
                (decoded, Some(payload.image), payload.seed)
            } else {
                let seed = response
                    .headers()
                    .get("x-seed")
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.parse().ok());
                (body(response).await?, None, seed)
            };
            if data.is_empty() {
                return Err(HttpError::InvalidResponse);
            }
            return Ok(GeneratedImage {
                data: Some(data),
                base64,
                mime_type: Some(format.mime_type().to_owned()),
                seed,
                ..GeneratedImage::default()
            });
        }
        Err(HttpError::Unavailable)
    }
}

#[derive(Deserialize)]
struct JsonImage {
    image: String,
    seed: Option<u32>,
}

#[derive(Default)]
struct FormInput {
    fields: Vec<(&'static str, String)>,
    image: Option<Vec<u8>>,
}

impl FormInput {
    fn append(&mut self, field: &'static str, value: impl ToString) {
        self.fields.push((field, value.to_string()));
    }

    fn optional(&mut self, field: &'static str, value: Option<impl ToString>) {
        if let Some(value) = value {
            self.append(field, value);
        }
    }

    fn build(&self) -> Form {
        let form = self
            .fields
            .iter()
            .fold(Form::new(), |form, (field, value)| {
                form.text(*field, value.clone())
            });
        match &self.image {
            Some(image) => form.part("image", Part::bytes(image.clone()).file_name("image.png")),
            None => form,
        }
    }
}

#[async_trait]
impl ImageProvider for Stability {
    fn name(&self) -> &'static str {
        "stability"
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            detailed_generate: true,
            transform: true,
            upscale: true,
            ..Capabilities::default()
        }
    }

    async fn generate(&self, params: Generate<'_>) -> Result<GenerationResult, ImageError> {
        let mut dimensions = DetailedGenerate {
            prompt: params.prompt,
            model: params.model,
            count: params.count,
            style_preset: params.style,
            ..DetailedGenerate::default()
        };
        if let Some(size) = params.size.filter(|size| *size != "auto") {
            let (width, height) = size.split_once('x').ok_or(HttpError::InvalidRequest)?;
            dimensions.width = Some(width.parse().map_err(|_| HttpError::InvalidRequest)?);
            dimensions.height = Some(height.parse().map_err(|_| HttpError::InvalidRequest)?);
        }
        self.generate_detailed(dimensions).await
    }

    async fn generate_detailed(
        &self,
        params: DetailedGenerate<'_>,
    ) -> Result<GenerationResult, ImageError> {
        let model = params.model.unwrap_or(&self.config.default_model);
        let family = match model {
            "ultra" => "ultra",
            "core" => "core",
            _ => "sd3",
        };
        let sd3 = SD3_MODELS.contains(&model);
        let format = params.output_format.unwrap_or_default();
        let count = params.count.unwrap_or(1);
        if params.prompt.trim().is_empty()
            || params
                .guidance_scale
                .is_some_and(|value| !value.is_finite())
        {
            return Err(HttpError::InvalidRequest.into());
        }
        let mut images = Vec::new();
        for index in 0..count {
            let mut input = FormInput::default();
            input.append("prompt", params.prompt);
            input.optional(
                "negative_prompt",
                params.negative_prompt.filter(|text| !text.is_empty()),
            );
            input.optional("model", sd3.then_some(model));
            if let Some(ratio) = params.aspect_ratio.filter(|ratio| !ratio.is_empty()) {
                input.append("aspect_ratio", ratio);
            } else if params.width.unwrap_or_default() > 0 || params.height.unwrap_or_default() > 0
            {
                if family == "sd3" {
                    input.optional("width", params.width.filter(|value| *value > 0));
                    input.optional("height", params.height.filter(|value| *value > 0));
                } else {
                    input.append(
                        "aspect_ratio",
                        aspect_ratio(params.width.unwrap_or(1024), params.height.unwrap_or(1024)),
                    );
                }
            }
            input.optional("seed", seed_at(params.seed, index)?);
            input.optional("cfg_scale", params.guidance_scale);
            if sd3 {
                input.optional("steps", params.steps);
            } else {
                input.optional(
                    "style_preset",
                    params.style_preset.filter(|style| !style.is_empty()),
                );
            }
            input.append("output_format", format.extension());
            images.push(self.request(&["generate", family], &input, format).await?);
        }
        Ok(GenerationResult {
            images,
            model: model.to_owned(),
        })
    }

    async fn transform(&self, params: Transform<'_>) -> Result<GenerationResult, ImageError> {
        let settings = params.generation;
        let model = settings.model.unwrap_or(&self.config.default_model);
        let format = settings.output_format.unwrap_or_default();
        if settings.prompt.trim().is_empty()
            || params
                .strength
                .is_some_and(|strength| !(0.0..=1.0).contains(&strength))
        {
            return Err(HttpError::InvalidRequest.into());
        }
        let source = decode_image(params.image, MAX_IMAGE_BYTES)?;
        let mut images = Vec::new();
        for index in 0..settings.count.unwrap_or(1) {
            let mut input = FormInput {
                image: Some(source.clone()),
                ..FormInput::default()
            };
            input.append("mode", "image-to-image");
            input.append("prompt", settings.prompt);
            input.optional("model", SD3_MODELS.contains(&model).then_some(model));
            input.optional(
                "negative_prompt",
                settings.negative_prompt.filter(|text| !text.is_empty()),
            );
            input.optional("strength", params.strength);
            input.optional("seed", seed_at(settings.seed, index)?);
            input.append("output_format", format.extension());
            images.push(self.request(&["generate", "sd3"], &input, format).await?);
        }
        Ok(GenerationResult {
            images,
            model: model.to_owned(),
        })
    }

    async fn upscale(&self, params: Upscale<'_>) -> Result<GenerationResult, ImageError> {
        let format = params.output_format.unwrap_or_default();
        let image = decode_image(params.image, MAX_IMAGE_BYTES)?;
        let mut input = FormInput {
            image: Some(image),
            ..FormInput::default()
        };
        input.optional("prompt", params.prompt.filter(|value| !value.is_empty()));
        input.optional("width", params.width.filter(|value| *value > 0));
        input.optional("height", params.height.filter(|value| *value > 0));
        input.append("output_format", format.extension());
        let image = self
            .request(&["upscale", "conservative"], &input, format)
            .await?;
        Ok(GenerationResult {
            images: vec![image],
            model: "upscale-conservative".to_owned(),
        })
    }
}

fn seed_at(seed: Option<u32>, index: u32) -> Result<Option<u32>, HttpError> {
    seed.map(|seed| seed.checked_add(index).ok_or(HttpError::InvalidRequest))
        .transpose()
}

fn aspect_ratio(width: u32, height: u32) -> &'static str {
    let actual = f64::from(width) / f64::from(height.max(1));
    [
        ("1:1", 1.0),
        ("16:9", 16.0 / 9.0),
        ("9:16", 9.0 / 16.0),
        ("21:9", 21.0 / 9.0),
        ("9:21", 9.0 / 21.0),
        ("2:3", 2.0 / 3.0),
        ("3:2", 3.0 / 2.0),
        ("4:5", 4.0 / 5.0),
        ("5:4", 5.0 / 4.0),
    ]
    .into_iter()
    .min_by(|left, right| (left.1 - actual).abs().total_cmp(&(right.1 - actual).abs()))
    .map_or("1:1", |(name, _)| name)
}
