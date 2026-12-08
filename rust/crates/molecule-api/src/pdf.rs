//! PDF generation, inspection, and manipulation contracts.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{bond::Category, http::ServiceError, screenshots::Format};

pub const PDF: Category<dyn PdfProvider> = Category::new("pdf");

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

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Rasterize {
    pub format: Option<Format>,
    pub dpi: Option<u32>,
    pub pages: Option<Vec<u32>>,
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
