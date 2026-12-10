//! Image input and normalized optical character recognition.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{
    bond::Category,
    http::{HttpError, ServiceError},
};

pub const OCR: Category<dyn OcrProvider> = Category::new("ocr");

pub struct Input<'a> {
    pub data: &'a [u8],
    pub mime_type: &'a str,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct Options {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub page_number: u32,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct OcrResult {
    pub text: String,
    pub pages: Vec<Page>,
}

#[async_trait]
pub trait OcrProvider: Send + Sync {
    fn name(&self) -> &'static str;
    async fn recognize(&self, image: Input<'_>, options: &Options) -> Result<OcrResult, HttpError>;

    /// Recognize an image with the provider's public error key when available.
    async fn recognize_with_details(
        &self,
        image: Input<'_>,
        options: &Options,
    ) -> Result<OcrResult, ServiceError> {
        self.recognize(image, options).await.map_err(Into::into)
    }

    async fn dispose(&self) -> Result<(), HttpError> {
        Ok(())
    }
}
