//! Bounded, provider-independent extraction of PDF document text.

use std::{fmt, num::NonZeroU16};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{
    bond::{Category, Registry},
    http::HttpError,
};

pub const DOCUMENT_TEXT: Category<dyn DocumentTextProvider> = Category::new("document-text");
pub const MAX_PDF_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_TEXT_CHARS: usize = 500_000;
pub const MAX_PASSWORD_CHARS: usize = 256;
pub const MAX_PAGES: u16 = 500;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PageLimit(NonZeroU16);

impl PageLimit {
    pub fn new(pages: u16) -> Result<Self, DocumentTextError> {
        let Some(limit) = NonZeroU16::new(pages).filter(|value| value.get() <= MAX_PAGES) else {
            return Err(DocumentTextError::InvalidInput);
        };
        Ok(Self(limit))
    }

    pub const fn get(self) -> u16 {
        self.0.get()
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Options {
    pub max_pages: Option<PageLimit>,
    /// `None` uses the provider's default of including per-page records.
    pub include_pages: Option<bool>,
}

pub struct Document<'a> {
    pub data: &'a [u8],
    pub password: Option<&'a str>,
}

impl Document<'_> {
    pub fn validate(&self) -> Result<(), DocumentTextError> {
        if self.data.is_empty() {
            return Err(DocumentTextError::InvalidInput);
        }
        if self.data.len() > MAX_PDF_BYTES {
            return Err(DocumentTextError::TooLarge);
        }
        if self.password.is_some_and(|password| {
            password.is_empty() || password.encode_utf16().count() > MAX_PASSWORD_CHARS
        }) {
            return Err(DocumentTextError::InvalidInput);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub page_number: u32,
    pub text: String,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct Info {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub creator: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub producer: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Extraction {
    pub text: String,
    pub pages: Vec<Page>,
    pub page_count: u32,
    pub truncated: bool,
    pub pages_omitted: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub info: Option<Info>,
}

#[derive(Debug)]
pub enum DocumentTextError {
    MissingProvider,
    InvalidInput,
    TooLarge,
    Encrypted,
    Parse,
    Transport(HttpError),
    Service {
        status: u16,
        key: Option<String>,
        /// Provider-supplied retry delay, rounded up to whole seconds.
        retry_after_seconds: Option<u64>,
    },
}

impl fmt::Display for DocumentTextError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider => out.write_str("document text provider is not configured"),
            Self::InvalidInput => out.write_str("the document or extraction options are invalid"),
            Self::TooLarge => out.write_str("the document exceeds the supported input size"),
            Self::Encrypted => out.write_str("the document needs a valid password"),
            Self::Parse => out.write_str("the document could not be read"),
            Self::Transport(error) => error.fmt(out),
            Self::Service { status, .. } => write!(
                out,
                "document text service rejected the request (HTTP {status})"
            ),
        }
    }
}

impl std::error::Error for DocumentTextError {}

impl From<HttpError> for DocumentTextError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

#[async_trait]
pub trait DocumentTextProvider: Send + Sync {
    async fn extract(
        &self,
        input: Document<'_>,
        options: Options,
    ) -> Result<Extraction, DocumentTextError>;
}

pub async fn extract(
    registry: &Registry,
    input: Document<'_>,
    options: Options,
) -> Result<Extraction, DocumentTextError> {
    registry
        .require(DOCUMENT_TEXT)
        .map_err(|_| DocumentTextError::MissingProvider)?
        .extract(input, options)
        .await
}
