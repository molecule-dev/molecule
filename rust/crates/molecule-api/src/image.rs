//! Portable image transformations and metadata.

use std::num::NonZeroU32;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{bond::Category, http::ServiceError};

pub const IMAGE: Category<dyn ImageProvider> = Category::new("image");

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Jpeg,
    Png,
    Webp,
    Avif,
    Gif,
    Tiff,
}

impl Format {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Jpeg => "jpeg",
            Self::Png => "png",
            Self::Webp => "webp",
            Self::Avif => "avif",
            Self::Gif => "gif",
            Self::Tiff => "tiff",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Fit {
    #[default]
    Cover,
    Contain,
    Fill,
    Inside,
    Outside,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resize {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<NonZeroU32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<NonZeroU32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fit: Option<Fit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub without_enlargement: Option<bool>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct Crop {
    pub left: u32,
    pub top: u32,
    pub width: NonZeroU32,
    pub height: NonZeroU32,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Optimize {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<Format>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quality: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strip_metadata: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progressive: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Rotate {
    pub angle: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub size: usize,
    pub has_alpha: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channels: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub density: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orientation: Option<u8>,
}

#[async_trait]
pub trait ImageProvider: Send + Sync {
    async fn resize(&self, input: &[u8], options: Resize) -> Result<Vec<u8>, ServiceError>;
    async fn crop(&self, input: &[u8], options: Crop) -> Result<Vec<u8>, ServiceError>;
    async fn convert(
        &self,
        input: &[u8],
        format: Format,
        quality: Option<u8>,
    ) -> Result<Vec<u8>, ServiceError>;
    async fn thumbnail(&self, input: &[u8], size: NonZeroU32) -> Result<Vec<u8>, ServiceError>;
    async fn optimize(
        &self,
        input: &[u8],
        options: Option<Optimize>,
    ) -> Result<Vec<u8>, ServiceError>;
    async fn metadata(&self, input: &[u8]) -> Result<Metadata, ServiceError>;

    async fn rotate(&self, _input: &[u8], _options: Rotate) -> Result<Vec<u8>, ServiceError> {
        Err(ServiceError::refused(
            501,
            Some("image.error.rotateNotSupported"),
        ))
    }
    async fn flip(&self, _input: &[u8]) -> Result<Vec<u8>, ServiceError> {
        Err(ServiceError::refused(
            501,
            Some("image.error.flipNotSupported"),
        ))
    }
    async fn flop(&self, _input: &[u8]) -> Result<Vec<u8>, ServiceError> {
        Err(ServiceError::refused(
            501,
            Some("image.error.flopNotSupported"),
        ))
    }
}
