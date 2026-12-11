use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, Local, Utc};
use lopdf::{Document, Object, decode_text_string};
use molecule_api::{
    http::{HttpError, ServiceError},
    pdf::{Metadata, Options, PdfProvider, Watermark},
    secrets::{Definitions, environment},
};
use molecule_api_http::hosted_services::{GatewayConfig, HostedClient, project_key_definition};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{MISSING_KEY, base64_bound, decode, input_too_large, invalid_input};

pub use molecule_api_http::hosted_services::DEFAULT_SERVICES_URL;

pub const MAX_HTML_CHARS: usize = 2_000_000;
pub const MAX_DOCUMENT_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_MERGE_INPUTS: usize = 20;
pub const MAX_MERGE_BYTES: usize = 24 * 1024 * 1024;
pub const MAX_WATERMARK_TEXT_CHARS: usize = 200;
const MAX_OUTPUT_BYTES: usize = 32 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = base64_bound(MAX_OUTPUT_BYTES) + 1024;

pub struct MoleculePdf {
    client: HostedClient,
}

pub struct Rendered {
    pub document: Vec<u8>,
    pub page_count: usize,
}

#[derive(Serialize)]
struct HtmlRequest<'a> {
    html: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<&'a Options>,
}

#[derive(Serialize)]
struct MergeRequest {
    pdfs: Vec<String>,
}

#[derive(Serialize)]
struct WatermarkRequest<'a> {
    pdf: String,
    text: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<&'a Watermark>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Response {
    data: String,
    mime_type: String,
    page_count: usize,
    bytes: usize,
}

impl MoleculePdf {
    pub fn new(key: Option<&str>, mut config: GatewayConfig) -> Result<Self, HttpError> {
        config
            .services_url
            .truncate(config.services_url.trim_end_matches('/').len());
        Ok(Self {
            client: HostedClient::new(key, config)?,
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        let key = environment("MOLECULE_API_KEY");
        let config = GatewayConfig {
            timeout: Duration::from_secs(60),
            ..GatewayConfig::from_env()
        };
        Self::new(key.as_ref().map(|value| value.expose()), config)
    }

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(project_key_definition());
    }

    pub async fn render(
        &self,
        html: &str,
        options: Option<&Options>,
    ) -> Result<Rendered, ServiceError> {
        if html.is_empty()
            || options
                .and_then(|value| value.scale)
                .is_some_and(|scale| !(0.1..=2.0).contains(&scale))
        {
            return Err(invalid_input());
        }
        if html.encode_utf16().count() > MAX_HTML_CHARS {
            return Err(input_too_large());
        }
        self.request("from-html", &HtmlRequest { html, options })
            .await
    }

    async fn request(
        &self,
        action: &str,
        request: &impl Serialize,
    ) -> Result<Rendered, ServiceError> {
        let result: Response = self
            .client
            .post_with_limit("pdf", action, request, MISSING_KEY, MAX_RESPONSE_BYTES)
            .await?;
        if result.mime_type != "application/pdf" {
            return Err(HttpError::InvalidResponse.into());
        }
        let document = decode(&result.data, result.bytes, MAX_OUTPUT_BYTES)?;
        if !document.starts_with(b"%PDF-") {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(Rendered {
            document,
            page_count: result.page_count,
        })
    }
}

#[async_trait]
impl PdfProvider for MoleculePdf {
    async fn render_html(
        &self,
        html: &str,
        options: Option<&Options>,
    ) -> Result<Vec<u8>, ServiceError> {
        Ok(self.render(html, options).await?.document)
    }

    async fn render_template(
        &self,
        _template: &str,
        _data: &Map<String, Value>,
        _options: Option<&Options>,
    ) -> Result<Vec<u8>, ServiceError> {
        Err(invalid_input())
    }

    async fn merge(&self, pdfs: &[&[u8]]) -> Result<Vec<u8>, ServiceError> {
        if pdfs.is_empty() {
            return Err(invalid_input());
        }
        if pdfs.len() > MAX_MERGE_INPUTS {
            return Err(input_too_large());
        }
        let mut total = 0;
        for pdf in pdfs {
            validate_document(pdf)?;
            total += pdf.len();
        }
        if total > MAX_MERGE_BYTES {
            return Err(input_too_large());
        }
        let pdfs = pdfs.iter().map(|pdf| STANDARD.encode(pdf)).collect();
        Ok(self
            .request("merge", &MergeRequest { pdfs })
            .await?
            .document)
    }

    async fn watermark(
        &self,
        pdf: &[u8],
        text: &str,
        options: Option<&Watermark>,
    ) -> Result<Vec<u8>, ServiceError> {
        validate_document(pdf)?;
        if text
            .trim_matches(|character: char| {
                character == '\u{feff}' || (character.is_whitespace() && character != '\u{0085}')
            })
            .is_empty()
            || text.encode_utf16().count() > MAX_WATERMARK_TEXT_CHARS
            || options.is_some_and(|value| {
                value
                    .opacity
                    .is_some_and(|opacity| !(0.0..=1.0).contains(&opacity))
                    || value
                        .font_size
                        .is_some_and(|size| !size.is_finite() || size <= 0.0)
                    || value.rotation.is_some_and(|rotation| !rotation.is_finite())
            })
        {
            return Err(invalid_input());
        }
        let request = WatermarkRequest {
            pdf: STANDARD.encode(pdf),
            text,
            options,
        };
        Ok(self.request("watermark", &request).await?.document)
    }

    async fn page_count(&self, pdf: &[u8]) -> Result<usize, ServiceError> {
        Ok(self.metadata(pdf).await?.page_count)
    }

    async fn metadata(&self, pdf: &[u8]) -> Result<Metadata, ServiceError> {
        validate_document(pdf)?;
        let pdf = pdf.to_vec();
        tokio::task::spawn_blocking(move || parse_metadata(&pdf))
            .await
            .map_err(|_| HttpError::Unavailable)?
    }
}

fn validate_document(pdf: &[u8]) -> Result<(), ServiceError> {
    if pdf.is_empty() {
        return Err(invalid_input());
    }
    if pdf.len() > MAX_DOCUMENT_BYTES {
        return Err(input_too_large());
    }
    Ok(())
}

pub(crate) fn parse_metadata(bytes: &[u8]) -> Result<Metadata, ServiceError> {
    let doc = Document::load_mem(bytes).map_err(|_| invalid_input())?;
    if doc.is_encrypted() {
        return Err(invalid_input());
    }
    let info = doc
        .trailer
        .get_deref(b"Info", &doc)
        .ok()
        .and_then(|value| value.as_dict().ok());
    let field = |key: &[u8]| info?.get_deref(key, &doc).ok();
    let text = |key: &[u8]| decode_text_string(field(key)?).ok();
    let date = |key: &[u8]| {
        let time: DateTime<Local> = Object::as_datetime(field(key)?)?.try_into().ok()?;
        Some(time.with_timezone(&Utc))
    };
    Ok(Metadata {
        page_count: doc.get_pages().len(),
        title: text(b"Title"),
        author: text(b"Author"),
        subject: text(b"Subject"),
        creator: text(b"Creator"),
        creation_date: date(b"CreationDate"),
        modification_date: date(b"ModDate"),
    })
}
