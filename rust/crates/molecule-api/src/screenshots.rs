//! Swappable capture of a page or HTML document.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{bond::Category, http::ServiceError};

pub const SCREENSHOTS: Category<dyn ScreenshotProvider> = Category::new("screenshots");

/// A request chooses exactly one source.
#[derive(Clone, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Url(#[serde(serialize_with = "serialize_url")] url::Url),
    Html(String),
}

fn serialize_url<S: serde::Serializer>(url: &url::Url, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(url.as_str())
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Png,
    Jpeg,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Options {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub full_page: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<Format>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quality: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delay_ms: Option<u32>,
}

#[async_trait]
pub trait ScreenshotProvider: Send + Sync {
    async fn capture(
        &self,
        source: Source,
        options: Option<Options>,
    ) -> Result<Vec<u8>, ServiceError>;
}
