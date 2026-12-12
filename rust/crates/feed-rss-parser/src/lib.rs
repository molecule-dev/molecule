//! Parse RSS, Atom, RDF, or JSON Feed into one normalized model.

mod json_feed;
mod xml;

use std::{fmt, sync::LazyLock};

use molecule_api::middleware::validation::{coerce_numeric_text, trim_coercion_whitespace};
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};

pub use molecule_api_feed_rss::to_iso as to_iso_date;

const MAX_BYTES: usize = 16 * 1024 * 1024;
static RSS_ROOT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<rss\b").expect("RSS root pattern"));
static ATOM_ROOT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<feed\b").expect("Atom root pattern"));
static RDF_ROOT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<(?:rdf:)?RDF\b").expect("RDF root pattern"));

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum FeedFormat {
    #[serde(rename = "rss-2.0")]
    Rss,
    #[serde(rename = "atom-1.0")]
    Atom,
    #[serde(rename = "rdf-1.0")]
    Rdf,
    #[serde(rename = "json-feed")]
    JsonFeed,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedFeed {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feed_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copyright: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_url: Option<String>,
    pub format: FeedFormat,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FeedItem {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub categories: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub enclosures: Vec<Enclosure>,
}

impl FeedItem {
    fn set_id(&mut self, preferred: Option<&str>) {
        self.id = preferred.or(self.link.as_deref()).map_or_else(
            || synthesize_item_id(&self.title, self.published_at.as_deref()),
            str::to_owned,
        );
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Enclosure {
    pub url: String,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub length: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ParsedFeed {
    pub feed: NormalizedFeed,
    pub items: Vec<FeedItem>,
}

pub struct ParseOptions<'a> {
    pub content_type: Option<&'a str>,
    pub format: Option<FeedFormat>,
    pub sanitize_html: bool,
}

impl Default for ParseOptions<'_> {
    fn default() -> Self {
        Self {
            content_type: None,
            format: None,
            sanitize_html: true,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParseError {
    pub message: &'static str,
    pub format: Option<FeedFormat>,
}

impl ParseError {
    fn new(message: &'static str, format: Option<FeedFormat>) -> Self {
        Self { message, format }
    }
}

impl fmt::Display for ParseError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message)
    }
}

impl std::error::Error for ParseError {}

pub fn detect_feed_format(body: &str, content_type: Option<&str>) -> Option<FeedFormat> {
    let body = trim_coercion_whitespace(body);
    if content_type.is_some_and(|kind| kind.to_ascii_lowercase().contains("json"))
        || body.starts_with(['{', '['])
    {
        return Some(FeedFormat::JsonFeed);
    }
    let mut code_units = 0;
    let last = body
        .char_indices()
        .find_map(|(index, character)| {
            code_units += character.len_utf16();
            (code_units > 2048).then_some(index)
        })
        .unwrap_or(body.len());
    let sample = &body[..last];
    if RSS_ROOT.is_match(sample) {
        Some(FeedFormat::Rss)
    } else if ATOM_ROOT.is_match(sample) {
        Some(FeedFormat::Atom)
    } else if RDF_ROOT.is_match(sample) {
        Some(FeedFormat::Rdf)
    } else {
        None
    }
}

pub fn parse_feed(body: &str, options: ParseOptions<'_>) -> Result<ParsedFeed, ParseError> {
    if trim_coercion_whitespace(body).is_empty() {
        return Err(ParseError::new("Feed body is empty", None));
    }
    if body.len() > MAX_BYTES {
        return Err(ParseError::new(
            "Feed exceeds the supported size",
            options.format,
        ));
    }
    let format = options
        .format
        .or_else(|| detect_feed_format(body, options.content_type))
        .ok_or_else(|| {
            ParseError::new(
                "Unable to detect feed format — pass options.format to override",
                None,
            )
        })?;
    if format == FeedFormat::JsonFeed {
        json_feed::parse(body, options.sanitize_html)
    } else {
        xml::parse(body, format, options.sanitize_html)
    }
}

pub fn synthesize_item_id(title: &str, published_at: Option<&str>) -> String {
    let mut hash = Sha1::new();
    hash.update(title.as_bytes());
    hash.update([1]);
    hash.update(published_at.unwrap_or_default().as_bytes());
    format!("{:x}", hash.finalize())
}

pub fn parse_itunes_duration(value: Option<&str>) -> Option<f64> {
    let value = trim_coercion_whitespace(value?);
    if value.is_empty() {
        return None;
    }
    if value.bytes().all(|value| value.is_ascii_digit()) {
        return value
            .parse::<f64>()
            .ok()
            .filter(|result| result.is_finite());
    }
    let parts: Vec<_> = value.split(':').map(coerce_numeric_text).collect();
    let seconds = match parts.as_slice() {
        [minutes, seconds] => minutes * 60.0 + seconds,
        [hours, minutes, seconds] => hours * 3600.0 + minutes * 60.0 + seconds,
        _ => return None,
    };
    if seconds.is_finite() {
        Some(seconds)
    } else {
        None
    }
}

pub fn sanitize_html(input: Option<&str>) -> Option<String> {
    input.map(|html| {
        if html.contains(['<', '&']) {
            ammonia::Builder::default()
                .link_rel(None)
                .clean(html)
                .to_string()
        } else {
            html.to_owned()
        }
    })
}

fn content(input: Option<&str>, sanitize: bool) -> Option<String> {
    if sanitize {
        sanitize_html(input).filter(|html| !html.is_empty())
    } else {
        input.map(str::to_owned)
    }
}
