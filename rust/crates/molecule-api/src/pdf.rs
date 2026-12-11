//! PDF generation, inspection, and manipulation contracts.

use std::{fmt, sync::Arc};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{
    bond::{AlreadyBonded, Category, MissingBond, Registry},
    http::ServiceError,
    i18n::{TranslateOptions, translate},
    screenshots::Format,
};

pub const PDF: Category<dyn PdfProvider> = Category::new("pdf");

/// Error returned when a required PDF provider bond is missing.
#[derive(Debug, Eq, PartialEq)]
pub struct MissingPdfProvider {
    message: String,
    cause: MissingBond,
}

impl MissingPdfProvider {
    pub fn cause(&self) -> &MissingBond {
        &self.cause
    }
}

impl fmt::Display for MissingPdfProvider {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for MissingPdfProvider {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.cause)
    }
}

/// Error returned by the PDF convenience helpers when the provider is missing or fails.
#[derive(Debug, Eq, PartialEq)]
pub enum PdfClientError {
    MissingProvider(MissingPdfProvider),
    Service(ServiceError),
}

impl From<MissingPdfProvider> for PdfClientError {
    fn from(error: MissingPdfProvider) -> Self {
        Self::MissingProvider(error)
    }
}

impl From<ServiceError> for PdfClientError {
    fn from(error: ServiceError) -> Self {
        Self::Service(error)
    }
}

impl fmt::Display for PdfClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider(error) => error.fmt(formatter),
            Self::Service(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for PdfClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MissingProvider(error) => Some(error),
            Self::Service(error) => Some(error),
        }
    }
}

/// Register the application's bonded PDF provider.
pub fn set_provider(
    registry: &Registry,
    provider: Arc<dyn PdfProvider>,
) -> Result<(), AlreadyBonded> {
    registry.register(PDF, provider).map(|_| ())
}

/// Retrieve the application's bonded PDF provider or return a localized missing-bond error.
pub fn get_provider(registry: &Registry) -> Result<Arc<dyn PdfProvider>, MissingPdfProvider> {
    registry.require(PDF).map_err(|cause| MissingPdfProvider {
        message: translate(
            registry,
            "pdf.error.noProvider",
            None,
            TranslateOptions {
                default_value: Some("PDF provider not configured. Call setProvider() first."),
                ..TranslateOptions::default()
            },
        ),
        cause,
    })
}

/// Return whether a PDF provider is currently bonded.
pub fn has_provider(registry: &Registry) -> bool {
    registry.is_bonded(PDF)
}

/// Generate a PDF from an HTML string using the bonded PDF provider.
pub async fn from_html(
    registry: &Registry,
    html: &str,
    options: Option<&Options>,
) -> Result<Vec<u8>, PdfClientError> {
    Ok(get_provider(registry)?.render_html(html, options).await?)
}

/// Generate a PDF from a template string and data map using the bonded PDF provider.
pub async fn from_template(
    registry: &Registry,
    template: &str,
    data: &Map<String, Value>,
    options: Option<&Options>,
) -> Result<Vec<u8>, PdfClientError> {
    Ok(get_provider(registry)?
        .render_template(template, data, options)
        .await?)
}

/// Merge multiple PDF documents into one using the bonded PDF provider.
pub async fn merge(registry: &Registry, pdfs: &[&[u8]]) -> Result<Vec<u8>, PdfClientError> {
    Ok(get_provider(registry)?.merge(pdfs).await?)
}

/// Apply a text watermark to a PDF using the bonded PDF provider.
pub async fn add_watermark(
    registry: &Registry,
    pdf: &[u8],
    text: &str,
    options: Option<&Watermark>,
) -> Result<Vec<u8>, PdfClientError> {
    Ok(get_provider(registry)?
        .watermark(pdf, text, options)
        .await?)
}

/// Return the number of pages in a PDF using the bonded PDF provider.
pub async fn get_page_count(registry: &Registry, pdf: &[u8]) -> Result<usize, PdfClientError> {
    Ok(get_provider(registry)?.page_count(pdf).await?)
}

/// Extract PDF metadata using the bonded PDF provider.
pub async fn get_metadata(registry: &Registry, pdf: &[u8]) -> Result<Metadata, PdfClientError> {
    Ok(get_provider(registry)?.metadata(pdf).await?)
}

/// Rasterize PDF pages to images using the bonded PDF provider.
pub async fn to_images(
    registry: &Registry,
    pdf: &[u8],
    options: Option<&Rasterize>,
) -> Result<Vec<Vec<u8>>, PdfClientError> {
    Ok(get_provider(registry)?.to_images(pdf, options).await?)
}

/// Scoped accessor for PDF operations in one application registry.
pub struct PdfClient<'a>(&'a Registry);

impl<'a> PdfClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(PDF);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn PdfProvider>) -> Result<(), AlreadyBonded> {
        set_provider(self.0, provider)
    }

    pub fn get_provider(&self) -> Result<Arc<dyn PdfProvider>, MissingPdfProvider> {
        get_provider(self.0)
    }

    pub fn has_provider(&self) -> bool {
        has_provider(self.0)
    }

    pub async fn from_html(
        &self,
        html: &str,
        options: Option<&Options>,
    ) -> Result<Vec<u8>, PdfClientError> {
        from_html(self.0, html, options).await
    }

    pub async fn from_template(
        &self,
        template: &str,
        data: &Map<String, Value>,
        options: Option<&Options>,
    ) -> Result<Vec<u8>, PdfClientError> {
        from_template(self.0, template, data, options).await
    }

    pub async fn merge(&self, pdfs: &[&[u8]]) -> Result<Vec<u8>, PdfClientError> {
        merge(self.0, pdfs).await
    }

    pub async fn add_watermark(
        &self,
        pdf: &[u8],
        text: &str,
        options: Option<&Watermark>,
    ) -> Result<Vec<u8>, PdfClientError> {
        add_watermark(self.0, pdf, text, options).await
    }

    pub async fn get_page_count(&self, pdf: &[u8]) -> Result<usize, PdfClientError> {
        get_page_count(self.0, pdf).await
    }

    pub async fn get_metadata(&self, pdf: &[u8]) -> Result<Metadata, PdfClientError> {
        get_metadata(self.0, pdf).await
    }

    pub async fn to_images(
        &self,
        pdf: &[u8],
        options: Option<&Rasterize>,
    ) -> Result<Vec<Vec<u8>>, PdfClientError> {
        to_images(self.0, pdf, options).await
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum PageFormat {
    A3,
    A4,
    A5,
    Letter,
    Legal,
    Tabloid,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Margin {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub right: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bottom: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<PageFormat>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub landscape: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub margin: Option<Margin>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub header_template: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub footer_template: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub print_background: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_ranges: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Watermark {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rotation: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opacity: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct Rasterize {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<Format>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dpi: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pages: Option<Vec<u32>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quality: Option<u8>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    pub page_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub creator: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub creation_date: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modification_date: Option<chrono::DateTime<chrono::Utc>>,
}

#[async_trait]
pub trait PdfProvider: Send + Sync {
    async fn render_html(
        &self,
        html: &str,
        options: Option<&Options>,
    ) -> Result<Vec<u8>, ServiceError>;

    async fn render_template(
        &self,
        template: &str,
        data: &Map<String, Value>,
        options: Option<&Options>,
    ) -> Result<Vec<u8>, ServiceError>;

    async fn merge(&self, pdfs: &[&[u8]]) -> Result<Vec<u8>, ServiceError>;

    async fn watermark(
        &self,
        pdf: &[u8],
        text: &str,
        options: Option<&Watermark>,
    ) -> Result<Vec<u8>, ServiceError>;

    async fn page_count(&self, pdf: &[u8]) -> Result<usize, ServiceError>;

    async fn metadata(&self, _pdf: &[u8]) -> Result<Metadata, ServiceError> {
        Err(ServiceError::refused(
            501,
            Some("pdf.error.getMetadataNotSupported"),
        ))
    }

    async fn to_images(
        &self,
        _pdf: &[u8],
        _options: Option<&Rasterize>,
    ) -> Result<Vec<Vec<u8>>, ServiceError> {
        Err(ServiceError::refused(
            501,
            Some("pdf.error.toImagesNotSupported"),
        ))
    }
}
