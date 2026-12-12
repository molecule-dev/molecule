//! Fetch and decode bounded metadata for linked web pages.

mod fetch;
mod html;
pub mod oembed;

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use url::Url;

use fetch::Transport;
pub use fetch::{
    FetchCode, FetchError, FetchOptions, Fetched, NetworkPolicy, PageResponse,
    Transport as PageTransport, validate_url,
};
use html::{Metadata, public_link};
pub use molecule_api_http::outbound::{is_private_host, is_public_address};

pub const DEFAULT_USER_AGENT: &str = "Mozilla/5.0 (compatible; LinkPreviewBot/1.0)";

impl Default for FetchOptions {
    fn default() -> Self {
        Self {
            user_agent: DEFAULT_USER_AGENT.to_owned(),
            timeout: Duration::from_secs(5),
            max_body_bytes: 1024 * 1024,
            max_redirects: 5,
            accepted_content_types: vec!["text/html".into(), "application/xhtml+xml".into()],
            network: NetworkPolicy::Public,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkPreview {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site_name: Option<String>,
    pub url: String,
    #[serde(rename = "type")]
    pub media_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oembed_url: Option<String>,
}

#[async_trait]
pub trait PreviewCache: Send + Sync {
    async fn get(&self, url: &str) -> Result<Option<LinkPreview>, FetchError>;
    async fn set(&self, url: &str, preview: &LinkPreview, ttl: Duration) -> Result<(), FetchError>;
}

pub struct PreviewOptions {
    pub fetch: FetchOptions,
    pub cache: Option<Arc<dyn PreviewCache>>,
    pub cache_ttl: Duration,
}

impl Default for PreviewOptions {
    fn default() -> Self {
        Self {
            fetch: FetchOptions::default(),
            cache: None,
            cache_ttl: Duration::from_secs(600),
        }
    }
}

pub struct LinkPreviews {
    transport: Transport,
    cache: Option<Arc<dyn PreviewCache>>,
    cache_ttl: Duration,
}

impl LinkPreviews {
    pub fn new(options: PreviewOptions) -> Result<Self, FetchError> {
        Ok(Self {
            transport: Transport::new(
                options.fetch,
                "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
            )?,
            cache: options.cache,
            cache_ttl: options.cache_ttl,
        })
    }

    pub async fn preview(&self, url: &str) -> Result<LinkPreview, FetchError> {
        if let Some(cache) = &self.cache {
            if let Some(preview) = cache.get(url).await? {
                return Ok(preview);
            }
        }
        let page = self.fetch_html(url).await?;
        let preview = parse_html(&page.body, page.final_url.as_str());
        if let Some(cache) = &self.cache {
            cache.set(url, &preview, self.cache_ttl).await?;
        }
        Ok(preview)
    }

    pub async fn fetch_html(&self, url: &str) -> Result<Fetched, FetchError> {
        self.transport.get(url).await
    }
}

/// Resolve a link using the fetched page's final URL and require web schemes.
pub fn resolve_url(relative: Option<&str>, base: &str) -> Option<String> {
    public_link(relative, base)
}

pub fn parse_html(html: &str, final_url: &str) -> LinkPreview {
    let parsed = Metadata::parse(html);
    let property = |name| parsed.properties.get(name).cloned();
    let named = |name| parsed.names.get(name).cloned();
    let title = property("og:title")
        .or_else(|| named("twitter:title"))
        .or(parsed.title);
    let description = property("og:description")
        .or_else(|| named("twitter:description"))
        .or_else(|| named("description"));
    let image = property("og:image")
        .or_else(|| property("og:image:url"))
        .or_else(|| property("og:image:secure_url"))
        .or_else(|| named("twitter:image"))
        .or_else(|| named("twitter:image:src"));
    let site_name = property("og:site_name").or_else(|| {
        Url::parse(final_url)
            .ok()
            .and_then(|url| url.host_str().map(str::to_owned))
    });
    let media_type = property("og:type").unwrap_or_else(|| "website".to_owned());
    LinkPreview {
        title,
        description,
        image: public_link(image.as_deref(), final_url),
        site_name,
        url: final_url.to_owned(),
        media_type,
        oembed_url: public_link(parsed.oembed.as_deref(), final_url),
    }
}
