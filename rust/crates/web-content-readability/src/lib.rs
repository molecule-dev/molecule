//! In-process article extraction with a public-only, bounded fetch by default.

use std::time::Duration;

use async_trait::async_trait;
use molecule_api::{
    http::HttpError,
    middleware::validation::trim_coercion_whitespace,
    web_content::{Format, Html, Mode, Options, ReadError, ReadableContent, WebContentProvider},
};
use molecule_api_page_metadata::{FetchCode, FetchError, FetchOptions, PageTransport};
use url::Url;

mod extract;

pub use extract::{ExtractOptions, extract_readable};
pub use molecule_api::web_content::{
    MAX_CONTENT_CHARS, MAX_HTML_CHARS, MAX_LINK_TEXT_CHARS, MAX_LINKS, MAX_URL_CHARS,
};
pub use molecule_api_page_metadata::NetworkPolicy;

pub const MAX_FETCH_BYTES: usize = 3 * 1024 * 1024;
pub const MAX_REDIRECTS: u16 = 20;
pub const DEFAULT_USER_AGENT: &str = "molecule-web-content/1.0 (+https://www.molecule.dev)";

pub struct Config {
    pub timeout: Duration,
    pub max_fetch_bytes: usize,
    pub user_agent: String,
    pub network: NetworkPolicy,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            timeout: Duration::from_secs(30),
            max_fetch_bytes: MAX_FETCH_BYTES,
            user_agent: DEFAULT_USER_AGENT.to_owned(),
            network: NetworkPolicy::Public,
        }
    }
}

pub struct Readability {
    transport: PageTransport,
}

impl Readability {
    pub fn new(config: Config) -> Result<Self, ReadError> {
        let transport = PageTransport::new(
            FetchOptions {
                user_agent: config.user_agent,
                timeout: config.timeout,
                max_body_bytes: config.max_fetch_bytes,
                max_redirects: MAX_REDIRECTS,
                accepted_content_types: Vec::new(),
                network: config.network,
            },
            "text/html,application/xhtml+xml,text/*;q=0.9,*/*;q=0.1",
        )
        .map_err(|_| HttpError::InvalidConfiguration)?
        .with_accept_language(None);
        Ok(Self { transport })
    }
}

#[async_trait]
impl WebContentProvider for Readability {
    fn name(&self) -> &str {
        "readability"
    }

    async fn fetch(
        &self,
        input: &str,
        options: Option<&Options>,
    ) -> Result<ReadableContent, ReadError> {
        let plan = Plan::new(options)?;
        let input = trim_coercion_whitespace(input);
        parse_http_url(input)?;
        let page = self.transport.read_page(input).await.map_err(fetch_error)?;
        let bytes = page.body.len() as u64;
        let html = String::from_utf8_lossy(&page.body).into_owned();
        let final_url = page.final_url.to_string();
        let mut result = extract(html, Some(page.final_url), plan).await?;
        result.url = Some(input.to_owned());
        result.final_url = Some(final_url);
        result.status_code = Some(page.status_code);
        result.content_type = page.content_type;
        result.bytes = bytes;
        Ok(result)
    }

    async fn extract(
        &self,
        input: &Html,
        options: Option<&Options>,
    ) -> Result<ReadableContent, ReadError> {
        let plan = Plan::new(options)?;
        if input.html.is_empty() {
            return Err(HttpError::InvalidRequest.into());
        }
        if input.html.encode_utf16().count() > MAX_HTML_CHARS {
            return Err(HttpError::Rejected(413).into());
        }
        let base = input.base_url.as_deref().filter(|value| !value.is_empty());
        let parsed = base.map(parse_http_url).transpose()?;
        let mut result = extract(input.html.clone(), parsed, plan).await?;
        result.url = base.map(str::to_owned);
        Ok(result)
    }
}

async fn extract(
    html: String,
    base: Option<Url>,
    plan: Plan,
) -> Result<ReadableContent, ReadError> {
    tokio::task::spawn_blocking(move || extract::read_document(&html, base.as_ref(), plan))
        .await
        .map_err(|_| HttpError::InvalidResponse.into())
}

#[derive(Clone, Copy)]
struct Plan {
    format: Format,
    include_links: bool,
}

impl Plan {
    fn new(options: Option<&Options>) -> Result<Self, ReadError> {
        let empty = Options::default();
        let options = options.unwrap_or(&empty);
        if options.mode == Some(Mode::Browser) || options.settle_ms.unwrap_or(0) > 0 {
            return Err(HttpError::InvalidRequest.into());
        }
        Ok(Self {
            format: options.format.unwrap_or_default(),
            include_links: options.include_links.unwrap_or(false),
        })
    }
}

fn parse_http_url(raw: &str) -> Result<Url, ReadError> {
    if !(1..=MAX_URL_CHARS).contains(&raw.encode_utf16().count()) {
        return Err(HttpError::InvalidRequest.into());
    }
    let url = Url::parse(raw).map_err(|_| HttpError::InvalidRequest)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(HttpError::InvalidRequest.into());
    }
    Ok(url)
}

fn fetch_error(error: FetchError) -> ReadError {
    let failure = match error.code {
        FetchCode::InvalidUrl | FetchCode::UnsupportedProtocol => HttpError::InvalidRequest,
        FetchCode::PrivateNetworkBlocked => HttpError::Rejected(403),
        FetchCode::BodyTooLarge => HttpError::Rejected(413),
        FetchCode::Timeout => HttpError::TimedOut,
        FetchCode::HttpError | FetchCode::TooManyRedirects | FetchCode::UnsupportedContentType => {
            HttpError::InvalidResponse
        }
        FetchCode::FetchFailed => HttpError::Unavailable,
    };
    failure.into()
}
