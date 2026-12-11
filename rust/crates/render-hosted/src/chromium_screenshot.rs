//! Chromium capture of self-contained HTML documents and public URLs.

use std::{path::PathBuf, time::Duration};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::{
    http::{HttpError, ServiceError},
    screenshots::{Format, Options, ScreenshotProvider, Source},
};
use serde_json::json;
use tokio::sync::Semaphore;

use crate::{
    chromium::{self, BrowserPool, LaunchOptions, Operation, Screenshot, Target},
    screenshot::{
        MAX_DELAY_MS, MAX_FULL_PAGE_HEIGHT, MAX_HTML_CHARS, MAX_PIXELS, MAX_QUALITY,
        MAX_RESULT_BYTES, MAX_SCALE, MAX_URL_CHARS, MAX_VIEWPORT, MIN_VIEWPORT, fits_capture,
        matches_format, validate_source, validate_viewport,
    },
};

pub use crate::chromium::{DEFAULT_LAUNCH_ARGS, DEFAULT_TIMEOUT};

/// Per-capture limits enforced before Chromium is spawned.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ScreenshotLimits {
    pub min_viewport: u32,
    pub max_viewport: u32,
    pub max_scale: u8,
    pub max_quality: u8,
    pub max_delay_ms: u32,
    pub max_url_chars: usize,
    pub max_html_chars: usize,
    pub max_full_page_height: u32,
    pub max_pixels: u64,
}

pub const SCREENSHOT_LIMITS: ScreenshotLimits = ScreenshotLimits {
    min_viewport: MIN_VIEWPORT,
    max_viewport: MAX_VIEWPORT,
    max_scale: MAX_SCALE,
    max_quality: MAX_QUALITY,
    max_delay_ms: MAX_DELAY_MS,
    max_url_chars: MAX_URL_CHARS,
    max_html_chars: MAX_HTML_CHARS,
    max_full_page_height: MAX_FULL_PAGE_HEIGHT,
    max_pixels: MAX_PIXELS,
};

/// Reads the image dimensions out of encoded PNG bytes (the IHDR chunk) or
/// JPEG bytes (the first start-of-frame marker).
pub fn image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 24 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let width = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
        let height = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
        return Some((width, height));
    }
    if bytes.len() >= 4 && bytes[0] == 0xff && bytes[1] == 0xd8 {
        let mut offset = 2usize;
        while offset + 9 < bytes.len() {
            if bytes[offset] != 0xff {
                offset += 1;
                continue;
            }
            let marker = bytes[offset + 1];
            if marker == 0xff {
                offset += 1;
                continue;
            }
            let length = usize::from(u16::from_be_bytes([bytes[offset + 2], bytes[offset + 3]]));
            if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7) {
                let height = u16::from_be_bytes([bytes[offset + 5], bytes[offset + 6]]);
                let width = u16::from_be_bytes([bytes[offset + 7], bytes[offset + 8]]);
                return Some((u32::from(width), u32::from(height)));
            }
            if length < 2 {
                break;
            }
            offset = offset.checked_add(2 + length)?;
        }
    }
    None
}

/// Refuses non-public URLs before Chromium is asked to navigate to them.
pub async fn assert_public_target(url: &str) -> Result<(), ServiceError> {
    chromium::assert_public_target(url).await
}

/// Checks whether a page request URL is permitted under the egress policy.
pub async fn is_allowed_request_url(url: &str, allow_private: bool) -> bool {
    chromium::is_allowed_request_url(url, allow_private).await
}

pub struct ChromiumScreenshot {
    executable: PathBuf,
    timeout: Duration,
    headless: bool,
    launch_args: Vec<String>,
    allow_private_networks: bool,
    reuse_browser: bool,
    pool: BrowserPool,
    concurrency: Semaphore,
}

impl ChromiumScreenshot {
    pub fn new(executable: PathBuf, timeout: Duration) -> Result<Self, ServiceError> {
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
            pool: BrowserPool::new(false),
            concurrency: Semaphore::new(2),
        })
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

    /// Reuse a single Chromium process across captures, isolating each capture
    /// inside a dedicated DevTools incognito `BrowserContext`.
    pub fn with_reuse_browser(mut self, reuse: bool) -> Self {
        self.reuse_browser = reuse;
        self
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

    /// Gracefully shut down any pooled Chromium process and release its temporary profile.
    pub async fn close(&self) {
        self.pool.close().await;
    }
}

/// Creates a Chromium-backed screenshot provider with the default 30-second timeout.
pub fn create_provider(executable: PathBuf) -> Result<ChromiumScreenshot, ServiceError> {
    ChromiumScreenshot::new(executable, DEFAULT_TIMEOUT)
}

#[async_trait]
impl ScreenshotProvider for ChromiumScreenshot {
    async fn capture(
        &self,
        source: Source,
        options: Option<Options>,
    ) -> Result<Vec<u8>, ServiceError> {
        validate_source(&source)?;
        let options = options.unwrap_or_default();
        validate_viewport(options)?;
        let width = options.width.unwrap_or(1280);
        let height = options.height.unwrap_or(800);
        let scale = options.scale.unwrap_or(1.0);
        let full_page = options.full_page.unwrap_or(false);
        if !full_page && !fits_capture(width, f64::from(height), scale) {
            return Err(crate::input_too_large());
        }
        let format = options.format.unwrap_or(Format::Png);
        let parameters = match format {
            Format::Png => json!({"format":"png","fromSurface":true}),
            Format::Jpeg => {
                json!({"format":"jpeg","quality":options.quality.unwrap_or(80),"fromSurface":true})
            }
        };
        if let Source::Url(url) = &source
            && !self.allow_private_networks
        {
            assert_public_target(url.as_str()).await?;
        }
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
        let target = match &source {
            Source::Html(html) => Target::Html(html),
            Source::Url(url) => Target::Url(url.as_str()),
        };
        let operation = Operation::Screenshot(Screenshot {
            width,
            height,
            scale,
            full_page,
            delay: Duration::from_millis(u64::from(options.delay_ms.unwrap_or_default())),
            parameters,
        });
        let result = if self.reuse_browser {
            self.pool.render(&launch, target, operation).await?
        } else {
            chromium::render(&launch, target, operation).await?
        };
        let encoded = result["data"].as_str().ok_or(HttpError::InvalidResponse)?;
        if encoded.len() > crate::base64_bound(MAX_RESULT_BYTES) {
            return Err(crate::input_too_large());
        }
        let image = STANDARD
            .decode(encoded)
            .map_err(|_| HttpError::InvalidResponse)?;
        if image.len() > MAX_RESULT_BYTES || !matches_format(&image, format) {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(image)
    }
}
