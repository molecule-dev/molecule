//! In-process Rust extraction of text and metadata from PDF byte streams.

use std::{num::NonZeroUsize, sync::Arc};

use async_trait::async_trait;
use lopdf::decode_text_string;
use molecule_api::document_text::{
    Document, DocumentTextError, DocumentTextProvider, Extraction, Info, Options, Page, PageLimit,
};
pub use molecule_api::document_text::{MAX_PAGES, MAX_PASSWORD_CHARS, MAX_TEXT_CHARS};
use molecule_api::middleware::validation::trim_coercion_whitespace;
use tokio::sync::Semaphore;

const MAX_PAGE_TEXT_BYTES: usize = 8 * 1024 * 1024;
const MAX_META_CHARACTERS: usize = 2000;

/// Documented extraction caps mirrored from `@molecule/api-document-text-pdfjs`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DocumentTextLimits {
    pub max_text_chars: usize,
    pub max_pages: u16,
    pub max_password_chars: usize,
}

pub const DOCUMENT_TEXT_LIMITS: DocumentTextLimits = DocumentTextLimits {
    max_text_chars: MAX_TEXT_CHARS,
    max_pages: MAX_PAGES,
    max_password_chars: MAX_PASSWORD_CHARS,
};

/// Configuration options matching `PdfjsDocumentTextConfig` in TypeScript.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct PdfTextConfig {
    pub max_text_chars: Option<usize>,
    pub max_pages: Option<u16>,
    pub workers: Option<usize>,
}

pub struct PdfText {
    workers: Arc<Semaphore>,
    default_pages: PageLimit,
    text_limit: usize,
}

impl Default for PdfText {
    fn default() -> Self {
        Self {
            workers: Arc::new(Semaphore::new(2)),
            default_pages: PageLimit::new(MAX_PAGES).expect("supported page cap"),
            text_limit: MAX_TEXT_CHARS,
        }
    }
}

impl PdfText {
    pub const NAME: &'static str = "pdfjs";

    pub fn name(&self) -> &'static str {
        Self::NAME
    }

    pub fn new(
        default_pages: PageLimit,
        text_limit: NonZeroUsize,
        workers: NonZeroUsize,
    ) -> Result<Self, DocumentTextError> {
        if text_limit.get() > MAX_TEXT_CHARS || workers.get() > Semaphore::MAX_PERMITS {
            return Err(DocumentTextError::InvalidInput);
        }
        Ok(Self {
            workers: Arc::new(Semaphore::new(workers.get())),
            default_pages,
            text_limit: text_limit.get(),
        })
    }

    pub fn from_config(config: PdfTextConfig) -> Result<Self, DocumentTextError> {
        let default_pages = match config.max_pages {
            Some(pages) => PageLimit::new(pages)?,
            None => PageLimit::new(MAX_PAGES)?,
        };
        let text_limit = NonZeroUsize::new(config.max_text_chars.unwrap_or(MAX_TEXT_CHARS))
            .ok_or(DocumentTextError::InvalidInput)?;
        let workers = NonZeroUsize::new(config.workers.unwrap_or(2))
            .ok_or(DocumentTextError::InvalidInput)?;
        Self::new(default_pages, text_limit, workers)
    }
}

pub fn create_provider(config: PdfTextConfig) -> Result<PdfText, DocumentTextError> {
    PdfText::from_config(config)
}

#[async_trait]
impl DocumentTextProvider for PdfText {
    async fn extract(
        &self,
        input: Document<'_>,
        options: Options,
    ) -> Result<Extraction, DocumentTextError> {
        input.validate()?;
        if !input
            .data
            .windows(5)
            .take(1024)
            .any(|signature| signature == b"%PDF-")
        {
            return Err(DocumentTextError::Parse);
        }
        let permit = self
            .workers
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| DocumentTextError::Parse)?;
        let bytes = input.data.to_owned();
        let password = input.password.map(str::to_owned);
        let page_limit = options.max_pages.unwrap_or(self.default_pages);
        let include_pages = options.include_pages.unwrap_or(true);
        let character_limit = self.text_limit;
        tokio::task::spawn_blocking(move || {
            let _occupied = permit;
            extract(
                &bytes,
                password.as_deref(),
                page_limit,
                include_pages,
                character_limit,
            )
        })
        .await
        .map_err(|_| DocumentTextError::Parse)?
    }
}

fn extract(
    bytes: &[u8],
    password: Option<&str>,
    limit: PageLimit,
    include_pages: bool,
    character_limit: usize,
) -> Result<Extraction, DocumentTextError> {
    let mut document = lopdf::Document::load_mem(bytes).map_err(|_| DocumentTextError::Parse)?;
    if document.is_encrypted() {
        let candidate = password.unwrap_or("");
        document
            .decrypt(candidate)
            .map_err(|_| DocumentTextError::Encrypted)?;
    }
    let pages = document.get_pages();
    let page_count = u32::try_from(pages.len()).map_err(|_| DocumentTextError::TooLarge)?;
    if page_count == 0 {
        return Err(DocumentTextError::Parse);
    }
    let mut returned = Vec::new();
    let mut joined = String::new();
    let mut remaining = character_limit;
    let mut truncated = false;
    let mut page_bytes = 0usize;
    for (index, number) in pages.into_keys().take(usize::from(limit.get())).enumerate() {
        let raw = document
            .extract_text(&[number])
            .map_err(|_| DocumentTextError::Parse)?;
        let text = raw.trim_end_matches('\n');
        if index != 0 {
            append_bounded(&mut joined, "\n\n", &mut remaining, &mut truncated);
        }
        append_bounded(&mut joined, text, &mut remaining, &mut truncated);
        if include_pages {
            page_bytes = page_bytes.saturating_add(text.len());
            if page_bytes > MAX_PAGE_TEXT_BYTES {
                return Err(DocumentTextError::TooLarge);
            }
            returned.push(Page {
                page_number: number,
                text: text.to_owned(),
            });
        } else if truncated {
            break;
        }
    }
    Ok(Extraction {
        text: joined,
        page_count,
        truncated,
        pages_omitted: page_count - returned.len() as u32,
        pages: returned,
        info: metadata(&document),
    })
}

fn append_bounded(out: &mut String, value: &str, remaining: &mut usize, truncated: &mut bool) {
    if *truncated {
        return;
    }
    for character in value.chars() {
        if character.len_utf16() > *remaining {
            *truncated = true;
            break;
        }
        *remaining -= character.len_utf16();
        out.push(character);
    }
}

fn metadata(document: &lopdf::Document) -> Option<Info> {
    let info = document
        .trailer
        .get_deref(b"Info", document)
        .ok()?
        .as_dict()
        .ok()?;
    let read = |name: &[u8]| {
        let text = decode_text_string(info.get_deref(name, document).ok()?).ok()?;
        let text = trim_coercion_whitespace(&text);
        if text.is_empty() {
            return None;
        }
        let mut bounded = String::new();
        let mut remaining = MAX_META_CHARACTERS;
        let mut truncated = false;
        append_bounded(&mut bounded, text, &mut remaining, &mut truncated);
        Some(bounded)
    };
    let info = Info {
        title: read(b"Title"),
        author: read(b"Author"),
        subject: read(b"Subject"),
        creator: read(b"Creator"),
        producer: read(b"Producer"),
    };
    (info != Info::default()).then_some(info)
}
