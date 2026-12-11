//! Programmatic, in-process rendering of simple HTML and PDF document operations.

mod compose;
mod layout;
mod truetype;

pub(crate) use layout::units;

use std::{path::PathBuf, sync::Arc};

use async_trait::async_trait;
use lopdf::Document;
use molecule_api::{
    http::{HttpError, ServiceError},
    pdf::{Metadata, Options, PdfProvider, Watermark},
};
use serde_json::{Map, Value};
use tokio::sync::Semaphore;

const MAX_HTML_BYTES: usize = 2 * 1024 * 1024;
const MAX_PDF_BYTES: usize = 8 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 32 * 1024 * 1024;
const MAX_PAGES: usize = 500;

type Result<T> = std::result::Result<T, ServiceError>;

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub enum Font {
    #[default]
    Helvetica,
    Times,
    Courier,
    /// Path to a custom TrueType (`.ttf`) font file embedded into rendered PDFs.
    CustomPath(PathBuf),
}

impl Font {
    /// Create a custom TrueType font reference from a filesystem path.
    pub fn custom_path(path: impl Into<PathBuf>) -> Self {
        Self::CustomPath(path.into())
    }

    /// Resolve a TS PDFKit-style `defaultFont` value: standard PDF font names map to
    /// built-in Type1 families, while any other string is treated as a custom `.ttf` path.
    pub fn from_name_or_path(value: impl AsRef<str>) -> Self {
        let trimmed = value.as_ref().trim();
        match trimmed {
            "" | "Helvetica" | "helvetica" => Self::Helvetica,
            "Times" | "Times-Roman" | "times" | "times-roman" => Self::Times,
            "Courier" | "courier" => Self::Courier,
            _ => Self::CustomPath(PathBuf::from(trimmed)),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    pub font: Font,
    pub font_size: f32,
    pub line_height: f32,
    pub open: String,
    pub close: String,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            font: Font::Helvetica,
            font_size: 12.0,
            line_height: 1.2,
            open: "{{".to_owned(),
            close: "}}".to_owned(),
        }
    }
}

pub struct NativePdf {
    config: Config,
    custom_font: Option<Arc<truetype::TrueTypeFont>>,
    concurrency: Arc<Semaphore>,
}

impl Default for NativePdf {
    fn default() -> Self {
        Self {
            config: Config::default(),
            custom_font: None,
            concurrency: Arc::new(Semaphore::new(2)),
        }
    }
}

impl NativePdf {
    pub fn new(config: Config) -> Result<Self> {
        if !(4.0..=72.0).contains(&config.font_size)
            || !(1.0..=3.0).contains(&config.line_height)
            || config.open.is_empty()
            || config.close.is_empty()
            || config.open.len() > 32
            || config.close.len() > 32
        {
            return Err(crate::invalid_input());
        }
        let custom_font = match &config.font {
            Font::CustomPath(path) => Some(Arc::new(truetype::TrueTypeFont::load(path)?)),
            Font::Helvetica | Font::Times | Font::Courier => None,
        };
        Ok(Self {
            config,
            custom_font,
            ..Self::default()
        })
    }

    pub fn config(&self) -> &Config {
        &self.config
    }

    /// Return the embedded PostScript name of the loaded custom TrueType font, if configured.
    pub fn custom_font_name(&self) -> Option<&str> {
        self.custom_font
            .as_deref()
            .map(|font| font.postscript_name.as_str())
    }

    async fn blocking<R, F>(&self, work: F) -> Result<R>
    where
        R: Send + 'static,
        F: FnOnce() -> Result<R> + Send + 'static,
    {
        let permit = self
            .concurrency
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| HttpError::Unavailable)?;
        tokio::task::spawn_blocking(move || {
            let _occupied = permit;
            work()
        })
        .await
        .map_err(|_| HttpError::Unavailable)?
    }
}

/// Creates a programmatic PDF provider using the given configuration.
pub fn create_provider(config: Config) -> Result<NativePdf> {
    NativePdf::new(config)
}

#[async_trait]
impl PdfProvider for NativePdf {
    async fn render_html(&self, html: &str, options: Option<&Options>) -> Result<Vec<u8>> {
        if html.len() > MAX_HTML_BYTES {
            return Err(crate::input_too_large());
        }
        let html = html.to_owned();
        let options = options.cloned().unwrap_or_default();
        let config = self.config.clone();
        let custom_font = self.custom_font.clone();
        self.blocking(move || layout::render(&html, &options, &config, custom_font.as_deref()))
            .await
    }

    async fn render_template(
        &self,
        template: &str,
        data: &Map<String, Value>,
        options: Option<&Options>,
    ) -> Result<Vec<u8>> {
        if template.len() > MAX_HTML_BYTES {
            return Err(crate::input_too_large());
        }
        let html = interpolate_html(template, data, &self.config.open, &self.config.close)?;
        self.render_html(&html, options).await
    }

    async fn merge(&self, pdfs: &[&[u8]]) -> Result<Vec<u8>> {
        if pdfs.len() > 20 || pdfs.iter().map(|pdf| pdf.len()).sum::<usize>() > 24 * 1024 * 1024 {
            return Err(crate::input_too_large());
        }
        let mut owned = Vec::with_capacity(pdfs.len());
        for pdf in pdfs {
            validate_pdf(pdf)?;
            owned.push(pdf.to_vec());
        }
        self.blocking(move || compose::merge(&owned)).await
    }

    async fn watermark(
        &self,
        pdf: &[u8],
        text: &str,
        options: Option<&Watermark>,
    ) -> Result<Vec<u8>> {
        validate_pdf(pdf)?;
        if text.trim().is_empty() || text.encode_utf16().count() > 200 {
            return Err(crate::invalid_input());
        }
        let (pdf, text, options) = (
            pdf.to_vec(),
            text.to_owned(),
            options.cloned().unwrap_or_default(),
        );
        self.blocking(move || compose::watermark(&pdf, &text, &options))
            .await
    }

    async fn page_count(&self, pdf: &[u8]) -> Result<usize> {
        Ok(self.metadata(pdf).await?.page_count)
    }

    async fn metadata(&self, pdf: &[u8]) -> Result<Metadata> {
        validate_pdf(pdf)?;
        let pdf = pdf.to_vec();
        self.blocking(move || crate::pdf::parse_metadata(&pdf))
            .await
    }
}

pub(crate) fn interpolate_html(
    template: &str,
    data: &Map<String, Value>,
    open: &str,
    close: &str,
) -> Result<String> {
    layout::interpolate(template, data, open, close)
}

pub(crate) fn validate_html(html: &str) -> Result<()> {
    if html.trim().is_empty() {
        return Err(crate::invalid_input());
    }
    if html.len() > MAX_HTML_BYTES {
        return Err(crate::input_too_large());
    }
    Ok(())
}

fn validate_pdf(pdf: &[u8]) -> Result<()> {
    if pdf.len() > MAX_PDF_BYTES {
        return Err(crate::input_too_large());
    }
    if !pdf.starts_with(b"%PDF-") {
        return Err(crate::invalid_input());
    }
    Ok(())
}

fn load(bytes: &[u8]) -> Result<Document> {
    let doc = Document::load_mem(bytes).map_err(|_| crate::invalid_input())?;
    if doc.is_encrypted() {
        return Err(crate::invalid_input());
    }
    Ok(doc)
}

fn save(mut doc: Document) -> Result<Vec<u8>> {
    let mut output = Vec::new();
    doc.save_to(&mut output)
        .map_err(|_| HttpError::Unavailable)?;
    if output.len() > MAX_OUTPUT_BYTES {
        return Err(crate::input_too_large());
    }
    Ok(output)
}
