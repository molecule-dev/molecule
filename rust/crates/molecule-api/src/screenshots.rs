//! Swappable capture of a page or HTML document.

use std::{fmt, sync::Arc};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{
    bond::{AlreadyBonded, Category, MissingBond, Registry},
    http::ServiceError,
    i18n::{TranslateOptions, translate},
};

pub const SCREENSHOTS: Category<dyn ScreenshotProvider> = Category::new("screenshots");

/// Error returned when a required screenshot provider bond is missing.
#[derive(Debug, Eq, PartialEq)]
pub struct MissingScreenshotProvider {
    message: String,
    cause: MissingBond,
}

impl MissingScreenshotProvider {
    pub fn cause(&self) -> &MissingBond {
        &self.cause
    }
}

impl fmt::Display for MissingScreenshotProvider {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for MissingScreenshotProvider {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.cause)
    }
}

/// Error returned by screenshot convenience helpers when the provider is missing or fails.
#[derive(Debug, Eq, PartialEq)]
pub enum ScreenshotClientError {
    MissingProvider(MissingScreenshotProvider),
    Service(ServiceError),
}

impl From<MissingScreenshotProvider> for ScreenshotClientError {
    fn from(error: MissingScreenshotProvider) -> Self {
        Self::MissingProvider(error)
    }
}

impl From<ServiceError> for ScreenshotClientError {
    fn from(error: ServiceError) -> Self {
        Self::Service(error)
    }
}

impl fmt::Display for ScreenshotClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider(error) => error.fmt(formatter),
            Self::Service(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for ScreenshotClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MissingProvider(error) => Some(error),
            Self::Service(error) => Some(error),
        }
    }
}

/// Register the application's bonded screenshot provider.
pub fn set_provider(
    registry: &Registry,
    provider: Arc<dyn ScreenshotProvider>,
) -> Result<(), AlreadyBonded> {
    registry.register(SCREENSHOTS, provider).map(|_| ())
}

/// Retrieve the application's bonded screenshot provider or return a localized missing-bond error.
pub fn get_provider(
    registry: &Registry,
) -> Result<Arc<dyn ScreenshotProvider>, MissingScreenshotProvider> {
    registry
        .require(SCREENSHOTS)
        .map_err(|cause| MissingScreenshotProvider {
            message: translate(
                registry,
                "screenshots.error.noProvider",
                None,
                TranslateOptions {
                    default_value: Some(
                        "Screenshot provider not configured. Call setProvider() first.",
                    ),
                    ..TranslateOptions::default()
                },
            ),
            cause,
        })
}

/// Return whether a screenshot provider is currently bonded.
pub fn has_provider(registry: &Registry) -> bool {
    registry.is_bonded(SCREENSHOTS)
}

/// Capture an image of a URL or HTML string through the bonded screenshot provider.
pub async fn capture(
    registry: &Registry,
    source: Source,
    options: Option<Options>,
) -> Result<Vec<u8>, ScreenshotClientError> {
    Ok(get_provider(registry)?.capture(source, options).await?)
}

/// Scoped accessor for screenshot operations in one application registry.
pub struct ScreenshotClient<'a>(&'a Registry);

impl<'a> ScreenshotClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(SCREENSHOTS);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn ScreenshotProvider>) -> Result<(), AlreadyBonded> {
        set_provider(self.0, provider)
    }

    pub fn get_provider(&self) -> Result<Arc<dyn ScreenshotProvider>, MissingScreenshotProvider> {
        get_provider(self.0)
    }

    pub fn has_provider(&self) -> bool {
        has_provider(self.0)
    }

    pub async fn capture(
        &self,
        source: Source,
        options: Option<Options>,
    ) -> Result<Vec<u8>, ScreenshotClientError> {
        capture(self.0, source, options).await
    }
}

/// A request chooses exactly one source.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Url(#[serde(serialize_with = "serialize_url", deserialize_with = "deserialize_url")] url::Url),
    Html(String),
}

fn serialize_url<S: serde::Serializer>(url: &url::Url, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(url.as_str())
}

fn deserialize_url<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<url::Url, D::Error> {
    let raw = String::deserialize(deserializer)?;
    url::Url::parse(&raw).map_err(serde::de::Error::custom)
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Png,
    Jpeg,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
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
