//! Text-to-image, editing, transformation, and upscaling contracts.

use async_trait::async_trait;
use serde::Serialize;

use crate::{bond::Category, http::HttpError};

pub const IMAGE_GENERATION: Category<dyn ImageProvider> = Category::new("ai-image-generation");

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ResponseFormat {
    Url,
    Base64,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum OutputFormat {
    #[default]
    Png,
    Jpeg,
    Webp,
}

impl OutputFormat {
    pub const fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpeg",
            Self::Webp => "webp",
        }
    }

    pub const fn mime_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Webp => "image/webp",
        }
    }
}

#[derive(Default)]
pub struct Generate<'a> {
    pub prompt: &'a str,
    pub model: Option<&'a str>,
    pub count: Option<u32>,
    pub size: Option<&'a str>,
    pub quality: Option<&'a str>,
    pub style: Option<&'a str>,
    pub response_format: Option<ResponseFormat>,
}

#[derive(Default)]
pub struct DetailedGenerate<'a> {
    pub prompt: &'a str,
    pub negative_prompt: Option<&'a str>,
    pub model: Option<&'a str>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub count: Option<u32>,
    pub seed: Option<u32>,
    pub guidance_scale: Option<f64>,
    pub steps: Option<u32>,
    pub output_format: Option<OutputFormat>,
    pub aspect_ratio: Option<&'a str>,
    pub style_preset: Option<&'a str>,
}

#[derive(Clone, Copy)]
pub enum ImageInput<'a> {
    Bytes(&'a [u8]),
    Base64(&'a str),
    Uri(&'a str),
}

pub struct Edit<'a> {
    pub image: ImageInput<'a>,
    pub images: &'a [ImageInput<'a>],
    pub prompt: &'a str,
    pub mask: Option<ImageInput<'a>>,
    pub model: Option<&'a str>,
    pub count: Option<u32>,
    pub size: Option<&'a str>,
    pub response_format: Option<ResponseFormat>,
}

pub struct Transform<'a> {
    pub image: ImageInput<'a>,
    pub generation: DetailedGenerate<'a>,
    pub strength: Option<f64>,
}

pub struct Upscale<'a> {
    pub image: ImageInput<'a>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub factor: Option<u32>,
    pub prompt: Option<&'a str>,
    pub output_format: Option<OutputFormat>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedImage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revised_prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Vec<u8>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<u32>,
}

#[derive(Serialize)]
pub struct GenerationResult {
    pub images: Vec<GeneratedImage>,
    pub model: String,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Capabilities {
    pub detailed_generate: bool,
    pub edit: bool,
    pub transform: bool,
    pub upscale: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ImageError {
    pub http: HttpError,
    pub error_key: Option<String>,
}

impl From<HttpError> for ImageError {
    fn from(http: HttpError) -> Self {
        Self {
            http,
            error_key: None,
        }
    }
}

impl std::fmt::Display for ImageError {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.http.fmt(out)
    }
}

impl std::error::Error for ImageError {}

#[async_trait]
pub trait ImageProvider: Send + Sync {
    fn name(&self) -> &'static str;
    fn capabilities(&self) -> Capabilities {
        Capabilities::default()
    }
    async fn generate(&self, params: Generate<'_>) -> Result<GenerationResult, ImageError>;

    async fn generate_detailed(
        &self,
        _params: DetailedGenerate<'_>,
    ) -> Result<GenerationResult, ImageError> {
        Err(HttpError::InvalidRequest.into())
    }

    async fn edit(&self, _params: Edit<'_>) -> Result<GenerationResult, ImageError> {
        Err(HttpError::InvalidRequest.into())
    }

    async fn transform(&self, _params: Transform<'_>) -> Result<GenerationResult, ImageError> {
        Err(HttpError::InvalidRequest.into())
    }

    async fn upscale(&self, _params: Upscale<'_>) -> Result<GenerationResult, ImageError> {
        Err(HttpError::InvalidRequest.into())
    }
}
