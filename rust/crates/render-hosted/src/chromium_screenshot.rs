//! Chromium capture of self-contained application HTML.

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
    chromium::{self, Operation, Screenshot},
    programmatic_pdf::validate_html,
    screenshot::{MAX_RESULT_BYTES, fits_capture, matches_format, validate_viewport},
};

pub struct ChromiumScreenshot {
    executable: PathBuf,
    timeout: Duration,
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
            concurrency: Semaphore::new(2),
        })
    }
}

#[async_trait]
impl ScreenshotProvider for ChromiumScreenshot {
    async fn capture(
        &self,
        source: Source,
        options: Option<Options>,
    ) -> Result<Vec<u8>, ServiceError> {
        let Source::Html(html) = source else {
            return Err(ServiceError::refused(501, None));
        };
        validate_html(&html)?;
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
        let _permit = tokio::time::timeout(self.timeout, self.concurrency.acquire())
            .await
            .map_err(|_| HttpError::TimedOut)?
            .map_err(|_| HttpError::Unavailable)?;
        let result = chromium::render_document(
            &self.executable,
            &html,
            self.timeout,
            Operation::Screenshot(Screenshot {
                width,
                height,
                scale,
                full_page,
                delay: Duration::from_millis(u64::from(options.delay_ms.unwrap_or_default())),
                parameters,
            }),
        )
        .await?;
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
