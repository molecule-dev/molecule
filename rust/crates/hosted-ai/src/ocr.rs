use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    http::HttpError,
    ocr::{Input, OcrProvider, OcrResult, Options},
};
use serde::Serialize;

use molecule_api_http::hosted_services::HostedClient;

use crate::{GatewayConfig, ServiceError};

pub const MAX_OCR_BYTES: usize = 8 * 1024 * 1024;
pub const OCR_IMAGE_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

pub struct Ocr {
    gateway: HostedClient,
}

impl Ocr {
    pub fn new(key: Option<&str>, config: GatewayConfig) -> Result<Self, HttpError> {
        Ok(Self {
            gateway: HostedClient::new(key, config)?,
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let config = GatewayConfig {
            timeout: Duration::from_secs(60),
            ..GatewayConfig::from_env()
        };
        Self::new(std::env::var("MOLECULE_API_KEY").ok().as_deref(), config)
    }

    pub async fn recognize_image(
        &self,
        input: Input<'_>,
        options: &Options,
    ) -> Result<OcrResult, ServiceError> {
        if input.data.len() > MAX_OCR_BYTES {
            return Err(ServiceError::refused(
                413,
                Some("hostedServices.error.inputTooLarge"),
            ));
        }
        if input.data.is_empty() || !OCR_IMAGE_TYPES.contains(&input.mime_type) {
            return Err(ServiceError::refused(
                400,
                Some("hostedServices.error.invalidInput"),
            ));
        }
        let language = options
            .language
            .as_deref()
            .filter(|language| !language.is_empty());
        let payload = Recognize {
            image: STANDARD.encode(input.data),
            mime_type: input.mime_type,
            language,
        };
        let result: OcrResult = self
            .gateway
            .post(
                "ocr",
                "recognize",
                &payload,
                "hostedServices.error.tokenInvalid",
            )
            .await?;
        if result.pages.iter().any(|page| {
            page.page_number == 0
                || page
                    .confidence
                    .is_some_and(|confidence| !(0.0..=1.0).contains(&confidence))
        }) {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(result)
    }
}

#[async_trait]
impl OcrProvider for Ocr {
    fn name(&self) -> &'static str {
        "molecule"
    }

    async fn recognize(&self, input: Input<'_>, options: &Options) -> Result<OcrResult, HttpError> {
        self.recognize_image(input, options)
            .await
            .map_err(|error| error.kind)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Recognize<'a> {
    image: String,
    mime_type: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<&'a str>,
}
