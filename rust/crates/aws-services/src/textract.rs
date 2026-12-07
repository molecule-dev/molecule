use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use molecule_api::{
    http::HttpError,
    ocr::{Input, OcrProvider, OcrResult, Options, Page},
};
use serde::{Deserialize, Serialize};

use crate::{AwsCredentials, AwsJson, Config};

const MAX_BYTES: usize = 5 * 1024 * 1024;

pub struct Textract(AwsJson);

impl Textract {
    pub fn new(credentials: AwsCredentials, config: Config) -> Result<Self, HttpError> {
        Ok(Self(AwsJson::new("textract", credentials, config)?))
    }

    pub fn from_env() -> Result<Self, HttpError> {
        Self::new(
            AwsCredentials::from_env()?,
            Config::from_env("AWS_TEXTRACT_REGION", "AWS_TEXTRACT_ENDPOINT"),
        )
    }
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct DetectDocumentText {
    document: Document,
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct Document {
    bytes: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Detection {
    blocks: Option<Vec<Block>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Block {
    block_type: String,
    text: Option<String>,
    confidence: Option<f64>,
}

#[async_trait]
impl OcrProvider for Textract {
    fn name(&self) -> &'static str {
        "textract"
    }

    async fn recognize(
        &self,
        image: Input<'_>,
        _options: &Options,
    ) -> Result<OcrResult, HttpError> {
        if !matches!(image.mime_type, "image/png" | "image/jpeg" | "image/jpg")
            || image.data.len() > MAX_BYTES
        {
            return Err(HttpError::InvalidRequest);
        }
        let result: Detection = self
            .0
            .call(
                "Textract.DetectDocumentText",
                &DetectDocumentText {
                    document: Document {
                        bytes: STANDARD.encode(image.data),
                    },
                },
            )
            .await?;
        let mut lines = Vec::new();
        let mut scores = 0.0;
        let mut scored = 0;
        for block in result
            .blocks
            .into_iter()
            .flatten()
            .filter(|block| block.block_type == "LINE")
        {
            lines.push(block.text.unwrap_or_default());
            if let Some(confidence) = block.confidence {
                scores += confidence;
                scored += 1;
            }
        }
        let text = lines.join("\n");
        let confidence = (scored != 0).then(|| scores / f64::from(scored) / 100.0);
        Ok(OcrResult {
            text: text.clone(),
            pages: vec![Page {
                page_number: 1,
                text,
                confidence,
            }],
        })
    }
}
