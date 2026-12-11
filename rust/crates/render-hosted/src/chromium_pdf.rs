//! Chromium document rendering backed by the DevTools protocol.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    http::{HttpError, ServiceError},
    pdf::{Metadata, Options, PageFormat, PdfProvider, Rasterize, Watermark},
};
use serde_json::{Map, Value, json};
use tokio::sync::Semaphore;

use crate::{
    chromium::{self, BrowserPool, LaunchOptions, Target},
    programmatic_pdf::{NativePdf, interpolate_html, units, validate_html},
    raster,
};

pub use crate::chromium::{DEFAULT_LAUNCH_ARGS, DEFAULT_TIMEOUT};

const OUTPUT_LIMIT: usize = 32 * 1024 * 1024;
type Result<T> = std::result::Result<T, ServiceError>;

/// Uses either a fresh browser profile per call or a persistent pooled browser
/// with isolated incognito browser contexts per capture (`with_reuse_browser(true)`).
pub struct ChromiumPdf {
    executable: PathBuf,
    timeout: Duration,
    headless: bool,
    launch_args: Vec<String>,
    allow_private_networks: bool,
    reuse_browser: bool,
    poppler: Option<PathBuf>,
    delimiters: (String, String),
    documents: NativePdf,
    pool: BrowserPool,
    concurrency: Semaphore,
}

impl ChromiumPdf {
    pub fn new(executable: PathBuf, timeout: Duration) -> Result<Self> {
        if !executable.is_absolute() || timeout.is_zero() {
            return Err(crate::invalid_input());
        }
        Ok(Self {
            executable,
            timeout,
            headless: true,
            launch_args: DEFAULT_LAUNCH_ARGS
                .iter()
                .map(|arg| (*arg).to_owned())
                .collect(),
            allow_private_networks: false,
            reuse_browser: false,
            poppler: raster::find_poppler(),
            delimiters: ("{{".into(), "}}".into()),
            documents: NativePdf::default(),
            pool: BrowserPool::new(true),
            concurrency: Semaphore::new(2),
        })
    }

    pub fn with_delimiters(mut self, open: String, close: String) -> Result<Self> {
        if open.is_empty() || close.is_empty() || open.len() > 32 || close.len() > 32 {
            return Err(crate::invalid_input());
        }
        self.delimiters = (open, close);
        Ok(self)
    }

    pub fn with_launch_args(mut self, launch_args: Vec<String>) -> Self {
        self.launch_args = launch_args;
        self
    }

    pub fn with_headless(mut self, headless: bool) -> Self {
        self.headless = headless;
        self
    }

    pub fn with_allow_private_networks(mut self, allow: bool) -> Self {
        self.allow_private_networks = allow;
        self
    }

    /// Reuse a single Chromium process across renders, isolating each capture
    /// inside a dedicated DevTools incognito `BrowserContext`.
    pub fn with_reuse_browser(mut self, reuse: bool) -> Self {
        self.reuse_browser = reuse;
        self
    }

    /// Override the Poppler `pdftoppm` executable used by `to_images`, or pass `None`
    /// to disable PDF rasterization.
    pub fn with_poppler_path(mut self, poppler: Option<PathBuf>) -> Result<Self> {
        if let Some(path) = &poppler
            && !path.is_absolute()
        {
            return Err(crate::invalid_input());
        }
        self.poppler = poppler;
        Ok(self)
    }

    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    pub fn headless(&self) -> bool {
        self.headless
    }

    pub fn launch_args(&self) -> &[String] {
        &self.launch_args
    }

    pub fn allow_private_networks(&self) -> bool {
        self.allow_private_networks
    }

    pub fn reuse_browser(&self) -> bool {
        self.reuse_browser
    }

    pub fn poppler_path(&self) -> Option<&Path> {
        self.poppler.as_deref()
    }

    /// Gracefully shut down any pooled Chromium process and release its temporary profile.
    pub async fn close(&self) {
        self.pool.close().await;
    }
}

/// Creates a Chromium-backed PDF provider with the default 30-second timeout.
pub fn create_provider(executable: PathBuf) -> Result<ChromiumPdf> {
    ChromiumPdf::new(executable, DEFAULT_TIMEOUT)
}

#[async_trait]
impl PdfProvider for ChromiumPdf {
    async fn render_html(&self, html: &str, options: Option<&Options>) -> Result<Vec<u8>> {
        validate_html(html)?;
        let parameters = print_options(options.cloned().unwrap_or_default())?;
        let _permit = tokio::time::timeout(self.timeout, self.concurrency.acquire())
            .await
            .map_err(|_| HttpError::TimedOut)?
            .map_err(|_| HttpError::Unavailable)?;
        let launch = LaunchOptions {
            executable: &self.executable,
            headless: self.headless,
            launch_args: &self.launch_args,
            allow_private_networks: self.allow_private_networks,
            deadline: self.timeout,
        };
        let value = if self.reuse_browser {
            self.pool
                .render(
                    &launch,
                    Target::Html(html),
                    chromium::Operation::Print(parameters),
                )
                .await?
        } else {
            chromium::render(
                &launch,
                Target::Html(html),
                chromium::Operation::Print(parameters),
            )
            .await?
        };
        let data = value["data"].as_str().ok_or(HttpError::InvalidResponse)?;
        if data.len() > crate::base64_bound(OUTPUT_LIMIT) {
            return Err(crate::input_too_large());
        }
        let pdf = STANDARD
            .decode(data)
            .map_err(|_| HttpError::InvalidResponse)?;
        if !pdf.starts_with(b"%PDF-") || pdf.len() > OUTPUT_LIMIT {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(pdf)
    }

    async fn render_template(
        &self,
        template: &str,
        data: &Map<String, Value>,
        options: Option<&Options>,
    ) -> Result<Vec<u8>> {
        validate_html(template)?;
        let html = interpolate_html(template, data, &self.delimiters.0, &self.delimiters.1)?;
        self.render_html(&html, options).await
    }

    async fn merge(&self, pdfs: &[&[u8]]) -> Result<Vec<u8>> {
        self.documents.merge(pdfs).await
    }

    async fn watermark(
        &self,
        pdf: &[u8],
        text: &str,
        options: Option<&Watermark>,
    ) -> Result<Vec<u8>> {
        self.documents.watermark(pdf, text, options).await
    }

    async fn page_count(&self, pdf: &[u8]) -> Result<usize> {
        self.documents.page_count(pdf).await
    }

    async fn metadata(&self, pdf: &[u8]) -> Result<Metadata> {
        self.documents.metadata(pdf).await
    }

    async fn to_images(&self, pdf: &[u8], options: Option<&Rasterize>) -> Result<Vec<Vec<u8>>> {
        let _permit = tokio::time::timeout(self.timeout, self.concurrency.acquire())
            .await
            .map_err(|_| HttpError::TimedOut)?
            .map_err(|_| HttpError::Unavailable)?;
        raster::to_images(self.poppler.as_deref(), pdf, options, self.timeout).await
    }
}

/// Converts Molecule PDF options into Chrome DevTools `Page.printToPDF` parameters.
pub fn print_options(options: Options) -> Result<Value> {
    let (width, height) = match options.format.unwrap_or(PageFormat::A4) {
        PageFormat::A3 => (11.6929, 16.5354),
        PageFormat::A4 => (8.2677, 11.6929),
        PageFormat::A5 => (5.8268, 8.2677),
        PageFormat::Letter => (8.5, 11.0),
        PageFormat::Legal => (8.5, 14.0),
        PageFormat::Tabloid => (11.0, 17.0),
    };
    let inches = |value: Option<&str>| -> Result<Option<f32>> {
        value
            .map(|value| units(value).map(|points| points / 72.0))
            .transpose()
    };
    let scale = options.scale.unwrap_or(1.0);
    if !(0.1..=2.0).contains(&scale) {
        return Err(crate::invalid_input());
    }
    let ranges = options.page_ranges.unwrap_or_default();
    if ranges.len() > 1024
        || !ranges
            .bytes()
            .all(|byte| byte.is_ascii_digit() || b"-, ".contains(&byte))
    {
        return Err(crate::invalid_input());
    }
    let margin = options.margin.unwrap_or_default();
    let zero = |value: Option<&str>| -> Result<f32> { Ok(inches(value)?.unwrap_or_default()) };
    Ok(json!({
        "landscape":options.landscape.unwrap_or(false),
        "displayHeaderFooter":options.header_template.is_some() || options.footer_template.is_some(),
        "headerTemplate":options.header_template.unwrap_or_default(),
        "footerTemplate":options.footer_template.unwrap_or_default(),
        "printBackground":options.print_background.unwrap_or(false),
        "paperWidth":inches(options.width.as_deref())?.unwrap_or(width),
        "paperHeight":inches(options.height.as_deref())?.unwrap_or(height),
        "marginTop":zero(margin.top.as_deref())?,
        "marginBottom":zero(margin.bottom.as_deref())?,
        "marginLeft":zero(margin.left.as_deref())?,
        "marginRight":zero(margin.right.as_deref())?,
        "pageRanges":ranges,
        "scale":scale,
    }))
}
