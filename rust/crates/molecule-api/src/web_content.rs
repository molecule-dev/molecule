//! Content extraction and guarded page-reading provider contracts.

use std::fmt;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{
    bond::{Category, Registry},
    http::HttpError,
};

pub const WEB_CONTENT: Category<dyn WebContentProvider> = Category::new("web-content");
pub const MAX_URL_CHARS: usize = 2048;
pub const MAX_HTML_CHARS: usize = 2_000_000;
pub const MAX_CONTENT_CHARS: usize = 500_000;
pub const MAX_LINKS: usize = 200;
pub const MAX_LINK_TEXT_CHARS: usize = 200;
pub const MAX_SETTLE_MS: u32 = 5000;

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    #[default]
    Markdown,
    Text,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Raw,
    Browser,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<Mode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<Format>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_links: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settle_ms: Option<u32>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Html {
    pub html: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Link {
    pub url: String,
    pub text: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadableContent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub content: String,
    pub format: Format,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub links: Option<Vec<Link>>,
    pub truncated: bool,
    pub bytes: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReadError {
    pub kind: HttpError,
    pub error_key: Option<String>,
}

impl ReadError {
    pub fn new(kind: HttpError, error_key: Option<String>) -> Self {
        Self { kind, error_key }
    }
}

impl From<HttpError> for ReadError {
    fn from(kind: HttpError) -> Self {
        Self::new(kind, None)
    }
}

impl fmt::Display for ReadError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.kind.fmt(formatter)
    }
}

impl std::error::Error for ReadError {}

#[async_trait]
pub trait WebContentProvider: Send + Sync {
    fn name(&self) -> &str;
    async fn fetch(
        &self,
        url: &str,
        options: Option<&Options>,
    ) -> Result<ReadableContent, ReadError>;
    async fn extract(
        &self,
        source: &Html,
        options: Option<&Options>,
    ) -> Result<ReadableContent, ReadError>;
}

pub async fn fetch_content(
    bonds: &Registry,
    url: &str,
    options: Option<&Options>,
) -> Result<ReadableContent, ReadError> {
    bonds
        .get(WEB_CONTENT)
        .ok_or_else(missing_provider)?
        .fetch(url, options)
        .await
}

pub async fn extract_content(
    bonds: &Registry,
    source: &Html,
    options: Option<&Options>,
) -> Result<ReadableContent, ReadError> {
    bonds
        .get(WEB_CONTENT)
        .ok_or_else(missing_provider)?
        .extract(source, options)
        .await
}

fn missing_provider() -> ReadError {
    ReadError::new(
        HttpError::InvalidConfiguration,
        Some("web-content.error.noProvider".to_owned()),
    )
}
