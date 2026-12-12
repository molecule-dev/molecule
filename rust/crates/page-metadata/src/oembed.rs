//! Resolve a page to a JSON oEmbed response and sanitize its renderable markup.

use std::{
    borrow::Cow,
    fmt,
    sync::{Arc, LazyLock},
    time::Duration,
};

use ammonia::{Builder, UrlRelative};
use async_trait::async_trait;
use molecule_api_http::outbound::is_private_host;
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use url::Url;

use crate::{
    FetchCode, FetchError, FetchOptions, NetworkPolicy,
    fetch::Transport,
    html::{Metadata, public_link},
    validate_url,
};

pub const DEFAULT_USER_AGENT: &str = "Mozilla/5.0 (compatible; oEmbedBot/1.0)";

#[derive(Clone, Debug)]
pub struct Provider {
    pub name: String,
    pattern: Regex,
    endpoint: Url,
}

impl Provider {
    pub fn new(name: impl Into<String>, pattern: Regex, endpoint: Url) -> Result<Self, FetchError> {
        validate_url(&endpoint, NetworkPolicy::AllowPrivate)?;
        Ok(Self {
            name: name.into(),
            pattern,
            endpoint,
        })
    }

    pub fn endpoint(&self) -> &Url {
        &self.endpoint
    }
}

pub static BUILTIN_PROVIDERS: LazyLock<Vec<Provider>> = LazyLock::new(|| {
    [
        (
            "YouTube",
            r"(?i)^https?://(?:www\.)?youtube\.com/(?:watch\?|embed/|shorts/|playlist\?)",
            "https://www.youtube.com/oembed?format=json",
        ),
        (
            "YouTube",
            r"(?i)^https?://youtu\.be/",
            "https://www.youtube.com/oembed?format=json",
        ),
        (
            "Vimeo",
            r"(?i)^https?://(?:www\.)?vimeo\.com/(?:\d+|channels/|groups/)",
            "https://vimeo.com/api/oembed.json",
        ),
        (
            "Twitter",
            r"(?i)^https?://(?:www\.)?(?:twitter\.com|x\.com)/[^/]+/status/\d+",
            "https://publish.twitter.com/oembed?format=json",
        ),
        (
            "SoundCloud",
            r"(?i)^https?://(?:www\.)?soundcloud\.com/",
            "https://soundcloud.com/oembed?format=json",
        ),
        (
            "Spotify",
            r"(?i)^https?://open\.spotify\.com/(?:track|album|artist|playlist|episode|show)/",
            "https://open.spotify.com/oembed",
        ),
        (
            "CodePen",
            r"(?i)^https?://codepen\.io/[^/]+/(?:pen|details|full)/",
            "https://codepen.io/api/oembed?format=json",
        ),
    ]
    .into_iter()
    .map(|(name, pattern, url)| {
        Provider::new(
            name,
            Regex::new(pattern).expect("built-in provider regex"),
            Url::parse(url).expect("built-in provider URL"),
        )
        .expect("built-in HTTP endpoint")
    })
    .collect()
});

#[derive(Clone, Copy, Debug, Default)]
pub struct Dimensions {
    pub max_width: Option<u32>,
    pub max_height: Option<u32>,
}

pub fn find_provider<'a>(url: &str, providers: &'a [Provider]) -> Option<&'a Provider> {
    providers
        .iter()
        .chain(BUILTIN_PROVIDERS.iter())
        .find(|provider| provider.pattern.is_match(url))
}

pub fn build_provider_endpoint(provider: &Provider, input: &str, dimensions: Dimensions) -> Url {
    let mut endpoint = provider.endpoint.clone();
    endpoint
        .query_pairs_mut()
        .append_pair("url", input)
        .extend_pairs(dimension_pairs(dimensions));
    endpoint
}

pub fn discover_oembed_url(html: &str, base_url: &str) -> Option<String> {
    public_link(Metadata::discover_oembed(html).as_deref(), base_url)
}

fn dimension_pairs(dimensions: Dimensions) -> impl Iterator<Item = (&'static str, String)> {
    [
        ("maxwidth", dimensions.max_width),
        ("maxheight", dimensions.max_height),
    ]
    .into_iter()
    .filter_map(|(name, value)| value.map(|value| (name, value.to_string())))
}

fn set_dimensions(endpoint: &mut Url, dimensions: Dimensions) {
    let mut pairs = endpoint.query_pairs().into_owned().collect::<Vec<_>>();
    for (name, value) in dimension_pairs(dimensions) {
        let mut replaced = false;
        pairs.retain_mut(|(key, previous)| {
            if key != name {
                return true;
            }
            if replaced {
                return false;
            }
            previous.clone_from(&value);
            replaced = true;
            true
        });
        if !replaced {
            pairs.push((name.to_owned(), value));
        }
    }
    if !pairs.is_empty() {
        endpoint.query_pairs_mut().clear().extend_pairs(&pairs);
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EmbedType {
    Photo,
    Video,
    Link,
    Rich,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct OEmbedResponse {
    #[serde(rename = "type")]
    pub media_type: EmbedType,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
    #[serde(flatten)]
    pub attributes: Map<String, Value>,
}

pub enum OEmbedError {
    Fetch(FetchError),
    NoEndpoint(String),
    InvalidPayload(String),
}

impl OEmbedError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Fetch(error) => error.code.as_str(),
            Self::NoEndpoint(_) => "no-oembed-endpoint",
            Self::InvalidPayload(_) => "invalid-oembed-payload",
        }
    }

    /// Request location for trusted diagnostics. The formatted error omits this field.
    pub fn url(&self) -> &str {
        match self {
            Self::Fetch(error) => error.url(),
            Self::NoEndpoint(url) | Self::InvalidPayload(url) => url,
        }
    }
}

impl fmt::Debug for OEmbedError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("OEmbedError")
            .field("code", &self.code())
            .finish_non_exhaustive()
    }
}

impl fmt::Display for OEmbedError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Fetch(error) => fmt::Display::fmt(error, formatter),
            Self::NoEndpoint(_) => formatter.write_str("No oEmbed discovery link found on page"),
            Self::InvalidPayload(_) => formatter.write_str("Invalid oEmbed payload"),
        }
    }
}

impl std::error::Error for OEmbedError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Fetch(error) => Some(error),
            _ => None,
        }
    }
}

impl From<FetchError> for OEmbedError {
    fn from(error: FetchError) -> Self {
        Self::Fetch(error)
    }
}

#[async_trait]
pub trait OEmbedCache: Send + Sync {
    async fn get(&self, url: &str) -> Result<Option<OEmbedResponse>, OEmbedError>;
    async fn set(
        &self,
        url: &str,
        response: &OEmbedResponse,
        ttl: Duration,
    ) -> Result<(), OEmbedError>;
}

pub struct OEmbedOptions {
    pub fetch: FetchOptions,
    pub max_body_bytes: Option<usize>,
    pub providers: Vec<Provider>,
    pub dimensions: Dimensions,
    pub cache: Option<Arc<dyn OEmbedCache>>,
    pub cache_ttl: Duration,
}

impl Default for OEmbedOptions {
    fn default() -> Self {
        Self {
            fetch: FetchOptions {
                user_agent: DEFAULT_USER_AGENT.to_owned(),
                ..FetchOptions::default()
            },
            max_body_bytes: None,
            providers: Vec::new(),
            dimensions: Dimensions::default(),
            cache: None,
            cache_ttl: Duration::from_secs(600),
        }
    }
}

pub struct OEmbed {
    html: Transport,
    json: Transport,
    network: NetworkPolicy,
    providers: Vec<Provider>,
    dimensions: Dimensions,
    cache: Option<Arc<dyn OEmbedCache>>,
    cache_ttl: Duration,
}

impl OEmbed {
    pub fn new(options: OEmbedOptions) -> Result<Self, OEmbedError> {
        let default_html_limit = FetchOptions::default().max_body_bytes;
        let html_limit = options
            .max_body_bytes
            .unwrap_or(options.fetch.max_body_bytes);
        let json_limit = options.max_body_bytes.unwrap_or(
            if options.fetch.max_body_bytes != default_html_limit {
                options.fetch.max_body_bytes
            } else {
                256 * 1024
            },
        );
        let html = Transport::new(
            FetchOptions {
                max_body_bytes: html_limit,
                accepted_content_types: vec!["text/html".into(), "application/xhtml+xml".into()],
                ..options.fetch.clone()
            },
            "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
        )?;
        let network = options.fetch.network;
        let json = Transport::new(
            FetchOptions {
                max_body_bytes: json_limit,
                accepted_content_types: vec![
                    "application/json".into(),
                    "text/javascript".into(),
                    "application/javascript".into(),
                ],
                ..options.fetch
            },
            "application/json,*/*;q=0.1",
        )?;
        Ok(Self {
            html,
            json,
            network,
            providers: options.providers,
            dimensions: options.dimensions,
            cache: options.cache,
            cache_ttl: options.cache_ttl,
        })
    }

    pub async fn resolve(&self, url: &str) -> Result<OEmbedResponse, OEmbedError> {
        if let Some(cache) = &self.cache {
            if let Some(response) = cache.get(url).await? {
                return Ok(response);
            }
        }
        let input = Url::parse(url).map_err(|_| FetchError::new(FetchCode::InvalidUrl, url))?;
        validate_url(&input, self.network)?;
        let endpoint = match find_provider(url, &self.providers) {
            Some(provider) => build_provider_endpoint(provider, url, self.dimensions),
            None => {
                let html = self.html.get(url).await?;
                let raw_href = Metadata::discover_oembed(&html.body)
                    .ok_or_else(|| OEmbedError::NoEndpoint(url.to_owned()))?;
                let raw_href = raw_href.trim();
                let mut endpoint = Url::parse(raw_href)
                    .or_else(|_| html.final_url.join(raw_href))
                    .map_err(|_| FetchError::new(FetchCode::InvalidUrl, raw_href))?;
                validate_url(&endpoint, self.network)?;
                if self.dimensions.max_width.is_some() || self.dimensions.max_height.is_some() {
                    set_dimensions(&mut endpoint, self.dimensions);
                }
                endpoint
            }
        };
        let document = self.json.get(endpoint.as_str()).await?;
        let response = parse_oembed(&document.body, endpoint.as_str())?;
        if let Some(cache) = &self.cache {
            cache.set(url, &response, self.cache_ttl).await?;
        }
        Ok(response)
    }
}

pub fn parse_oembed(raw: &str, source: &str) -> Result<OEmbedResponse, OEmbedError> {
    let invalid = || OEmbedError::InvalidPayload(source.to_owned());
    let mut attributes: Map<String, Value> = serde_json::from_str(raw).map_err(|_| invalid())?;
    let media_type = serde_json::from_value(attributes.remove("type").ok_or_else(invalid)?)
        .map_err(|_| invalid())?;
    let version = attributes
        .remove("version")
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_else(|| "1.0".into());
    let html = attributes
        .remove("html")
        .and_then(|value| value.as_str().map(sanitize_html));
    for field in [
        "width",
        "height",
        "thumbnail_width",
        "thumbnail_height",
        "cache_age",
    ] {
        if let Some(value) = attributes.get_mut(field) {
            if let Some(text) = value
                .as_str()
                .filter(|text| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
            {
                *value = text
                    .parse::<u64>()
                    .ok()
                    .filter(|&number| number <= (1 << 53))
                    .map_or_else(
                        || Value::from(text.parse::<f64>().unwrap_or(f64::INFINITY)),
                        Value::from,
                    );
            }
        }
    }
    Ok(OEmbedResponse {
        media_type,
        version,
        html,
        attributes,
    })
}

/// Return an allowlisted HTML fragment with restrictive iframe isolation.
pub fn sanitize_html(input: &str) -> String {
    static SANITIZER: LazyLock<Builder<'static>> = LazyLock::new(|| {
        let mut sanitizer = Builder::default();
        sanitizer
            .add_tags(&["iframe"])
            .add_tag_attributes(
                "iframe",
                &[
                    "src",
                    "width",
                    "height",
                    "title",
                    "frameborder",
                    "allowfullscreen",
                    "loading",
                ],
            )
            .set_tag_attribute_value("iframe", "sandbox", "allow-scripts allow-presentation")
            .set_tag_attribute_value("iframe", "referrerpolicy", "no-referrer")
            .url_schemes(["http", "https"].into_iter().collect())
            .url_relative(UrlRelative::Deny)
            .attribute_filter(|element, attribute, value| {
                if matches!((element, attribute), ("iframe" | "img", "src")) {
                    let url = Url::parse(value).ok()?;
                    if !matches!(url.scheme(), "http" | "https")
                        || url.host_str().is_none_or(is_private_host)
                        || !url.username().is_empty()
                        || url.password().is_some()
                    {
                        return None;
                    }
                }
                Some(Cow::Borrowed(value))
            });
        sanitizer
    });
    SANITIZER.clean(input).to_string()
}
