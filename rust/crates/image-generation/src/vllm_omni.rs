//! OpenAI-compatible image operations against a self-hosted vLLM-Omni server.

use std::time::Duration;

use async_trait::async_trait;
use http::{Method, header::AUTHORIZATION};
use molecule_api::ai_image_generation::{
    Capabilities, DetailedGenerate, Edit, Generate, GeneratedImage, GenerationResult, ImageError,
    ImageInput, ImageProvider, OutputFormat, Transform,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::hosted_services::secure_services_endpoint;
use molecule_api_http::{Incoming, ServiceClient, accepted, json, send};
use reqwest::multipart::{Form, Part};
use serde::{Deserialize, Serialize};
use url::Url;

use super::decode_image;

pub const QWEN_IMAGE_2_1_MODEL: &str = "Qwen/Qwen-Image-2.1";
pub const QWEN_IMAGE_2_1_MAX_REFERENCE_IMAGES: usize = 10;
pub const QWEN_IMAGE_2_1_SIZES: [(&str, &str); 7] = [
    ("1:1", "2048x2048"),
    ("4:3", "2400x1792"),
    ("3:4", "1792x2400"),
    ("3:2", "2528x1696"),
    ("2:3", "1696x2528"),
    ("16:9", "2752x1536"),
    ("9:16", "1536x2752"),
];
pub const MINIMAX_H3_IMAGE_MODEL: &str = "MiniMaxAI/MiniMax-H3-Image";
pub const MINIMAX_H3_IMAGE_MAX_REFERENCE_IMAGES: usize = 16;
pub const MINIMAX_H3_IMAGE_STEPS: u32 = 6;
pub const MINIMAX_H3_IMAGE_GUIDANCE: f64 = 1.0;
pub const MINIMAX_H3_IMAGE_DEFAULT_SIZE: &str = "4096x4096";
pub const MINIMAX_H3_IMAGE_SIZES: [(&str, &str); 8] = [
    ("1:1", "4096x4096"),
    ("4:3", "4736x3552"),
    ("3:4", "3552x4736"),
    ("3:2", "5024x3360"),
    ("2:3", "3360x5024"),
    ("16:9", "5472x3072"),
    ("9:16", "3072x5472"),
    ("21:9", "6272x2688"),
];
const MAX_REFERENCE_BYTES: usize = 20 * 1024 * 1024;

pub struct VllmConfig {
    pub base_url: String,
    pub default_model: String,
    pub timeout: Duration,
}

impl VllmConfig {
    pub fn new(base_url: impl Into<String>) -> Self {
        Self {
            base_url: base_url.into(),
            default_model: QWEN_IMAGE_2_1_MODEL.to_owned(),
            timeout: Duration::from_secs(300),
        }
    }
}

pub struct VllmOmni {
    client: ServiceClient,
    default_model: String,
}

impl VllmOmni {
    pub fn new(key: Option<&SecretValue>, config: VllmConfig) -> Result<Self, HttpError> {
        let mut endpoint =
            Url::parse(config.base_url.trim()).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_services_endpoint(&endpoint) || config.default_model.is_empty() {
            return Err(HttpError::InvalidConfiguration);
        }
        if !endpoint.path().trim_end_matches('/').ends_with("/v1") {
            endpoint
                .path_segments_mut()
                .map_err(|_| HttpError::InvalidConfiguration)?
                .pop_if_empty()
                .push("v1");
        }
        let header = key
            .filter(|secret| !secret.expose().is_empty())
            .map(|secret| (AUTHORIZATION, format!("Bearer {}", secret.expose())));
        Ok(Self {
            client: ServiceClient::new(endpoint.as_str(), header, config.timeout)?,
            default_model: config.default_model,
        })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let base =
            std::env::var("VLLM_OMNI_BASE_URL").map_err(|_| HttpError::InvalidConfiguration)?;
        let mut config = VllmConfig::new(base);
        if let Ok(model) = std::env::var("VLLM_OMNI_MODEL") {
            if !model.is_empty() {
                config.default_model = model;
            }
        }
        let secret = std::env::var("VLLM_OMNI_API_KEY")
            .ok()
            .map(SecretValue::new);
        Self::new(secret.as_ref(), config)
    }

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(Definition::required(
            "VLLM_OMNI_BASE_URL",
            "Endpoint of the self-hosted vLLM-Omni server.",
        ));
        for (key, description) in [
            ("VLLM_OMNI_API_KEY", "Optional bearer key for vLLM-Omni."),
            ("VLLM_OMNI_MODEL", "Optional default vLLM-Omni image model."),
        ] {
            let mut item = Definition::required(key, description);
            item.required = false;
            definitions.register(item);
        }
    }

    async fn generate_request(
        &self,
        payload: Generation<'_>,
        seed: Option<u32>,
    ) -> Result<GenerationResult, ImageError> {
        let response = send(
            self.client
                .request(Method::POST, &["images", "generations"])?
                .json(&payload),
        )
        .await?;
        parse(response, payload.model, OutputFormat::Png, seed).await
    }

    async fn edit_request(
        &self,
        form: Form,
        model: &str,
        format: OutputFormat,
        seed: Option<u32>,
    ) -> Result<GenerationResult, ImageError> {
        let response = send(
            self.client
                .request(Method::POST, &["images", "edits"])?
                .multipart(form),
        )
        .await?;
        parse(response, model, format, seed).await
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum ModelFamily {
    Qwen,
    H3,
    Other,
}

impl ModelFamily {
    fn of(model: &str) -> Self {
        if is_qwen_image_21(model) {
            Self::Qwen
        } else if is_minimax_h3_image(model) {
            Self::H3
        } else {
            Self::Other
        }
    }

    fn sizes(self) -> &'static [(&'static str, &'static str)] {
        match self {
            Self::Qwen => &QWEN_IMAGE_2_1_SIZES,
            Self::H3 => &MINIMAX_H3_IMAGE_SIZES,
            Self::Other => &[],
        }
    }

    fn size(self, requested: Option<&str>) -> Option<String> {
        match requested.filter(|size| !size.is_empty()) {
            Some(requested) => Some(nearest_size(requested, self.sizes()).to_owned()),
            None if self == Self::H3 => Some(MINIMAX_H3_IMAGE_DEFAULT_SIZE.to_owned()),
            None => None,
        }
    }

    fn detailed_size(self, params: &DetailedGenerate<'_>) -> Option<String> {
        if let (Some(width), Some(height)) = (
            params.width.filter(|w| *w > 0),
            params.height.filter(|h| *h > 0),
        ) {
            return self.size(Some(&format!("{width}x{height}")));
        }
        if let Some(aspect) = params.aspect_ratio.filter(|_| self != Self::Other) {
            if let Some((_, size)) = self
                .sizes()
                .iter()
                .find(|(ratio, _)| *ratio == aspect.trim())
            {
                return Some((*size).to_owned());
            }
            if let Some((width, height)) = dimensions(aspect, ':') {
                return self.size(Some(&format!("{width}x{height}")));
            }
        }
        self.size(None)
    }

    fn reference_cap(self) -> Option<usize> {
        match self {
            Self::Qwen => Some(QWEN_IMAGE_2_1_MAX_REFERENCE_IMAGES),
            Self::H3 => Some(MINIMAX_H3_IMAGE_MAX_REFERENCE_IMAGES),
            Self::Other => None,
        }
    }

    fn validate_controls(self, params: &DetailedGenerate<'_>) -> Result<(), ImageError> {
        if params
            .guidance_scale
            .is_some_and(|guidance| !guidance.is_finite())
            || self == Self::H3
                && (params.negative_prompt.is_some()
                    || params
                        .steps
                        .is_some_and(|steps| steps != MINIMAX_H3_IMAGE_STEPS)
                    || params
                        .guidance_scale
                        .is_some_and(|guidance| guidance != MINIMAX_H3_IMAGE_GUIDANCE))
        {
            return Err(HttpError::InvalidRequest.into());
        }
        Ok(())
    }
}

pub fn is_qwen_image_21(model: &str) -> bool {
    model.to_ascii_lowercase().ends_with("qwen-image-2.1")
}
pub fn is_minimax_h3_image(model: &str) -> bool {
    model.to_ascii_lowercase().contains("minimax-h3-image")
}

pub fn nearest_qwen_image_21_size(size: &str) -> &str {
    nearest_size(size, &QWEN_IMAGE_2_1_SIZES)
}
pub fn nearest_minimax_h3_image_size(size: &str) -> &str {
    nearest_size(size, &MINIMAX_H3_IMAGE_SIZES)
}

pub fn transparent_prompt(description: &str) -> String {
    format!(
        "This is an RGBA image with transparency. {}. The image has alpha channel and the background is transparent.",
        description.trim().trim_end_matches('.')
    )
}

fn dimensions(value: &str, delimiter: char) -> Option<(u32, u32)> {
    let (a, b) = value.trim().split_once(delimiter)?;
    if ![a, b]
        .into_iter()
        .all(|side| !side.is_empty() && side.bytes().all(|digit| digit.is_ascii_digit()))
    {
        return None;
    }
    let (a, b) = (a.parse::<u32>().ok()?, b.parse::<u32>().ok()?);
    (a > 0 && b > 0).then_some((a, b))
}

fn nearest_size<'a>(input: &'a str, table: &[(&str, &'static str)]) -> &'a str {
    let Some((width, height)) = dimensions(input, 'x') else {
        return input;
    };
    let target = (f64::from(width) / f64::from(height)).ln();
    let distance = |size| {
        dimensions(size, 'x').map_or(f64::INFINITY, |(width, height)| {
            ((f64::from(width) / f64::from(height)).ln() - target).abs()
        })
    };
    table
        .iter()
        .min_by(|left, right| distance(left.1).total_cmp(&distance(right.1)))
        .map_or(input, |(_, native)| *native)
}

#[derive(Serialize)]
struct Generation<'a> {
    model: &'a str,
    prompt: &'a str,
    n: u32,
    response_format: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    negative_prompt: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    num_inference_steps: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    true_cfg_scale: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    seed: Option<u32>,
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
}

async fn parse(
    response: Incoming,
    model: &str,
    format: OutputFormat,
    seed: Option<u32>,
) -> Result<GenerationResult, ImageError> {
    let result: Reply = json(accepted(response)?).await?;
    let images = result
        .data
        .unwrap_or_default()
        .into_iter()
        .map(|value| GeneratedImage {
            url: value.url.filter(|value| !value.is_empty()),
            base64: value.b64_json.filter(|value| !value.is_empty()),
            revised_prompt: value.revised_prompt.filter(|value| !value.is_empty()),
            mime_type: Some(format.mime_type().to_owned()),
            seed,
            ..GeneratedImage::default()
        })
        .collect();
    Ok(GenerationResult {
        images,
        model: model.to_owned(),
    })
}

fn edit_form(model: &str, prompt: &str, count: Option<u32>, size: Option<String>) -> Form {
    let mut form = Form::new()
        .text("model", model.to_owned())
        .text("prompt", prompt.to_owned())
        .text("response_format", "b64_json");
    if let Some(count) = count {
        form = form.text("n", count.to_string());
    }
    if let Some(size) = size {
        form = form.text("size", size);
    }
    form
}

fn image_part(input: ImageInput<'_>, name: &str) -> Result<Part, ImageError> {
    let input = match input {
        ImageInput::Uri(value) if value.starts_with("data:") => ImageInput::Base64(value),
        value => value,
    };
    let input = match input {
        ImageInput::Base64(value) if value.starts_with("data:") => {
            let (prefix, data) = value.split_once(',').ok_or(HttpError::InvalidRequest)?;
            if !matches!(
                prefix,
                "data:image/png;base64" | "data:image/jpeg;base64" | "data:image/webp;base64"
            ) {
                return Err(HttpError::InvalidRequest.into());
            }
            ImageInput::Base64(data)
        }
        value => value,
    };
    let bytes = decode_image(input, MAX_REFERENCE_BYTES)?;
    let (mime, extension) = if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        ("image/jpeg", "jpg")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        ("image/webp", "webp")
    } else {
        ("image/png", "png")
    };
    Ok(Part::bytes(bytes)
        .file_name(format!("{name}.{extension}"))
        .mime_str(mime)
        .map_err(|_| HttpError::InvalidRequest)?)
}

#[async_trait]
impl ImageProvider for VllmOmni {
    fn name(&self) -> &'static str {
        "vllm-omni"
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            detailed_generate: true,
            edit: true,
            transform: true,
            ..Capabilities::default()
        }
    }

    async fn generate(&self, params: Generate<'_>) -> Result<GenerationResult, ImageError> {
        let model = params.model.unwrap_or(&self.default_model);
        let family = ModelFamily::of(model);
        self.generate_request(
            Generation {
                model,
                prompt: params.prompt,
                n: params.count.unwrap_or(1),
                response_format: "b64_json",
                size: family.size(params.size),
                negative_prompt: None,
                num_inference_steps: None,
                true_cfg_scale: None,
                seed: None,
            },
            None,
        )
        .await
    }

    async fn generate_detailed(
        &self,
        params: DetailedGenerate<'_>,
    ) -> Result<GenerationResult, ImageError> {
        let model = params.model.unwrap_or(&self.default_model);
        let family = ModelFamily::of(model);
        family.validate_controls(&params)?;
        let uses_controls = family != ModelFamily::H3;
        self.generate_request(
            Generation {
                model,
                prompt: params.prompt,
                n: params.count.unwrap_or(1),
                response_format: "b64_json",
                size: family.detailed_size(&params),
                negative_prompt: params
                    .negative_prompt
                    .filter(|text| uses_controls && !text.is_empty()),
                num_inference_steps: params.steps.filter(|_| uses_controls),
                true_cfg_scale: params.guidance_scale.filter(|_| uses_controls),
                seed: params.seed,
            },
            params.seed,
        )
        .await
    }

    async fn edit(&self, params: Edit<'_>) -> Result<GenerationResult, ImageError> {
        let model = params.model.unwrap_or(&self.default_model);
        let family = ModelFamily::of(model);
        if (family == ModelFamily::H3 && params.mask.is_some())
            || family
                .reference_cap()
                .is_some_and(|cap| params.images.len() >= cap)
        {
            return Err(HttpError::InvalidRequest.into());
        }
        let mut form = edit_form(model, params.prompt, params.count, family.size(params.size));
        for (index, reference) in std::iter::once(params.image)
            .chain(params.images.iter().copied())
            .enumerate()
        {
            form = form.part("image", image_part(reference, &format!("image-{index}"))?);
        }
        if let Some(mask) = params.mask {
            form = form.part("mask_image", image_part(mask, "mask")?);
        }
        self.edit_request(form, model, OutputFormat::Png, None)
            .await
    }

    async fn transform(&self, params: Transform<'_>) -> Result<GenerationResult, ImageError> {
        let settings = params.generation;
        let model = settings.model.unwrap_or(&self.default_model);
        let family = ModelFamily::of(model);
        family.validate_controls(&settings)?;
        let format = settings.output_format.unwrap_or_default();
        if family == ModelFamily::H3 && format != OutputFormat::Png {
            return Err(HttpError::InvalidRequest.into());
        }
        let mut form = edit_form(
            model,
            settings.prompt,
            settings.count,
            family.detailed_size(&settings),
        );
        if family != ModelFamily::H3 {
            if settings.output_format.is_some() {
                form = form.text("output_format", format.extension());
            }
            if let Some(value) = settings.negative_prompt.filter(|text| !text.is_empty()) {
                form = form.text("negative_prompt", value.to_owned());
            }
            if let Some(value) = settings.steps {
                form = form.text("num_inference_steps", value.to_string());
            }
            if let Some(value) = settings.guidance_scale {
                form = form.text("guidance_scale", value.to_string());
            }
        }
        if let Some(seed) = settings.seed {
            form = form.text("seed", seed.to_string());
        }
        form = form.part("image", image_part(params.image, "image")?);
        self.edit_request(form, model, format, settings.seed).await
    }
}
