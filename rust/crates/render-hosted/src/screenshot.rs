use std::time::Duration;

use async_trait::async_trait;
use molecule_api::{
    http::{HttpError, ServiceError},
    screenshots::{Format, Options, ScreenshotProvider, Source},
    secrets::{Definitions, environment},
};
use molecule_api_http::hosted_services::{GatewayConfig, HostedClient, project_key_definition};
use serde::{Deserialize, Serialize};

use crate::{MISSING_KEY, base64_bound, decode, input_too_large, invalid_input};

pub use molecule_api_http::hosted_services::DEFAULT_SERVICES_URL;

pub const MIN_VIEWPORT: u32 = 16;
pub const MAX_VIEWPORT: u32 = 3840;
pub const MAX_SCALE: u8 = 3;
pub const MAX_QUALITY: u8 = 100;
pub const MAX_DELAY_MS: u32 = 5000;
pub const MAX_URL_CHARS: usize = 2048;
pub const MAX_HTML_CHARS: usize = 2_000_000;
pub const MAX_FULL_PAGE_HEIGHT: u32 = 20_000;
pub const MAX_PIXELS: u64 = 25_000_000;
pub const MAX_RESULT_BYTES: usize = 12 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = base64_bound(MAX_RESULT_BYTES) + 1024;

pub struct MoleculeScreenshot {
    client: HostedClient,
}

pub struct Capture {
    pub image: Vec<u8>,
    pub format: Format,
    pub width: u32,
    pub height: u32,
}

#[derive(Serialize)]
struct Request {
    #[serde(flatten)]
    source: Source,
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<Options>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Response {
    data: String,
    mime_type: String,
    width: u32,
    height: u32,
    bytes: usize,
}

impl MoleculeScreenshot {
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

    pub async fn capture_with_metadata(
        &self,
        source: Source,
        options: Option<Options>,
    ) -> Result<Capture, ServiceError> {
        validate_source(&source)?;
        let expected = options.unwrap_or_default();
        validate_options(expected)?;
        let result: Response = self
            .client
            .post_with_limit(
                "screenshots",
                "capture",
                &Request { source, options },
                MISSING_KEY,
                MAX_RESPONSE_BYTES,
            )
            .await?;
        let format = match result.mime_type.as_str() {
            "image/png" => Format::Png,
            "image/jpeg" => Format::Jpeg,
            _ => return Err(HttpError::InvalidResponse.into()),
        };
        if format != expected.format.unwrap_or(Format::Png)
            || result.width == 0
            || result.height == 0
            || u64::from(result.width) * u64::from(result.height) > MAX_PIXELS
        {
            return Err(HttpError::InvalidResponse.into());
        }
        let image = decode(&result.data, result.bytes, MAX_RESULT_BYTES)?;
        if !matches_format(&image, format) {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(Capture {
            image,
            format,
            width: result.width,
            height: result.height,
        })
    }
}

#[async_trait]
impl ScreenshotProvider for MoleculeScreenshot {
    async fn capture(
        &self,
        source: Source,
        options: Option<Options>,
    ) -> Result<Vec<u8>, ServiceError> {
        Ok(self.capture_with_metadata(source, options).await?.image)
    }
}

pub(crate) fn validate_source(source: &Source) -> Result<(), ServiceError> {
    match source {
        Source::Url(url)
            if !matches!(url.scheme(), "http" | "https")
                || url.host_str().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.as_str().encode_utf16().count() > MAX_URL_CHARS =>
        {
            Err(invalid_input())
        }
        Source::Html(html) if html.is_empty() => Err(invalid_input()),
        Source::Html(html) if html.encode_utf16().count() > MAX_HTML_CHARS => {
            Err(input_too_large())
        }
        _ => Ok(()),
    }
}

pub(crate) fn matches_format(image: &[u8], format: Format) -> bool {
    image.starts_with(match format {
        Format::Png => b"\x89PNG\r\n\x1a\n",
        Format::Jpeg => b"\xff\xd8\xff",
    })
}

pub(crate) fn fits_capture(width: u32, height: f64, scale: f64) -> bool {
    f64::from(width) * height * scale.powi(2) <= MAX_PIXELS as f64
}

pub(crate) fn validate_viewport(options: Options) -> Result<(), ServiceError> {
    let width = options.width.unwrap_or(1280);
    let height = options.height.unwrap_or(800);
    let scale = options.scale.unwrap_or(1.0);
    if !(MIN_VIEWPORT..=MAX_VIEWPORT).contains(&width)
        || !(MIN_VIEWPORT..=MAX_VIEWPORT).contains(&height)
        || !(1.0..=f64::from(MAX_SCALE)).contains(&scale)
        || options
            .quality
            .is_some_and(|quality| !(1..=MAX_QUALITY).contains(&quality))
        || options.delay_ms.is_some_and(|delay| delay > MAX_DELAY_MS)
    {
        return Err(invalid_input());
    }
    Ok(())
}

fn validate_options(options: Options) -> Result<(), ServiceError> {
    validate_viewport(options)?;
    let capture_height = if options.full_page.unwrap_or(false) {
        MAX_FULL_PAGE_HEIGHT
    } else {
        options.height.unwrap_or(800)
    };
    if !fits_capture(
        options.width.unwrap_or(1280),
        f64::from(capture_height),
        options.scale.unwrap_or(1.0),
    ) {
        return Err(invalid_input());
    }
    Ok(())
}
