//! RSS 2.0, Atom 1.0 and JSON Feed serializers with an optional cached HTTP handler.

mod handler;
mod json_feed;
mod xml;

use std::fmt;

use chrono::{DateTime, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};

pub use handler::{FeedHandler, FeedHandlerOptions};
pub use json_feed::serialize_json_feed;
pub use xml::{
    XmlOptions, escape_attr, escape_url, escape_xml, indent, serialize_atom, serialize_rss,
    wrap_cdata,
};

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
pub enum Format {
    #[serde(rename = "rss-2.0")]
    Rss,
    #[serde(rename = "atom-1.0")]
    Atom,
    #[serde(rename = "json-feed")]
    JsonFeed,
}

impl Format {
    pub const fn content_type(self) -> &'static str {
        match self {
            Self::Rss => "application/rss+xml; charset=utf-8",
            Self::Atom => "application/atom+xml; charset=utf-8",
            Self::JsonFeed => "application/feed+json; charset=utf-8",
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Feed {
    pub title: String,
    pub link: String,
    pub description: String,
    pub feed_url: Option<String>,
    pub language: Option<String>,
    pub updated_at: Option<String>,
    pub authors: Vec<Author>,
    pub copyright: Option<String>,
    pub image_url: Option<String>,
    pub categories: Vec<String>,
    pub itunes: Option<ChannelItunes>,
    pub items: Vec<Item>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Item {
    pub id: String,
    pub title: String,
    pub link: Option<String>,
    pub summary: Option<String>,
    pub content: Option<String>,
    pub content_is_html: Option<bool>,
    pub authors: Vec<Author>,
    pub published_at: Option<String>,
    pub updated_at: Option<String>,
    pub categories: Vec<String>,
    pub enclosures: Vec<Enclosure>,
    pub itunes: Option<ItemItunes>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Author {
    pub name: String,
    pub email: Option<String>,
    pub url: Option<String>,
    pub avatar_url: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Enclosure {
    pub url: String,
    #[serde(rename = "type")]
    pub media_type: Option<String>,
    pub length: Option<f64>,
    pub title: Option<String>,
    pub duration_seconds: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChannelItunes {
    pub author: Option<String>,
    pub owner: Option<Owner>,
    pub image_url: Option<String>,
    pub explicit: Option<bool>,
    pub categories: Vec<String>,
    pub summary: Option<String>,
    #[serde(rename = "type")]
    pub show_type: Option<ShowType>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Owner {
    pub name: String,
    pub email: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ShowType {
    Episodic,
    Serial,
}

impl ShowType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Episodic => "episodic",
            Self::Serial => "serial",
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ItemItunes {
    pub duration_seconds: Option<f64>,
    pub image_url: Option<String>,
    pub author: Option<String>,
    pub explicit: Option<bool>,
    pub episode: Option<f64>,
    pub season: Option<f64>,
    pub summary: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FeedError {
    pub message: String,
    pub format: Option<Format>,
}

impl FeedError {
    pub fn new(message: impl Into<String>, format: Option<Format>) -> Self {
        Self {
            message: message.into(),
            format,
        }
    }
}

impl fmt::Display for FeedError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for FeedError {}

pub fn serialize_feed(feed: &Feed, format: Format) -> Result<String, FeedError> {
    match format {
        Format::Rss => serialize_rss(feed, &XmlOptions::default()),
        Format::Atom => serialize_atom(feed, &XmlOptions::default()),
        Format::JsonFeed => serialize_json_feed(feed, false),
    }
}

pub fn assert_feed_shape(feed: &Feed, format: Format) -> Result<(), FeedError> {
    for (present, field) in [
        (!feed.title.is_empty(), "feed.title is required"),
        (!feed.link.is_empty(), "feed.link is required"),
        (
            format != Format::Rss || !feed.description.is_empty(),
            "feed.description is required for RSS 2.0",
        ),
    ] {
        if !present {
            return Err(FeedError::new(field, Some(format)));
        }
    }
    for (index, item) in feed.items.iter().enumerate() {
        if item.id.is_empty() {
            return Err(FeedError::new(
                format!("feed.items[{index}].id is required"),
                Some(format),
            ));
        }
    }
    Ok(())
}

fn date(value: &str) -> Option<DateTime<Utc>> {
    let value = value.trim();
    DateTime::parse_from_rfc3339(value)
        .or_else(|_| DateTime::parse_from_rfc2822(value))
        .or_else(|error| {
            // Several feeds have a stale weekday next to an otherwise valid date.
            // Web clients use the calendar date and offset in that case.
            if let Some((weekday, rest)) = value.split_once(',')
                && ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
                    .iter()
                    .any(|day| weekday.eq_ignore_ascii_case(day))
            {
                DateTime::parse_from_rfc2822(rest.trim_start())
            } else {
                Err(error)
            }
        })
        .ok()
        .map(|date| date.with_timezone(&Utc))
        .or_else(|| {
            NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f")
                .ok()
                .map(|date| date.and_utc())
        })
        .or_else(|| {
            NaiveDate::parse_from_str(value, "%Y-%m-%d")
                .ok()
                .and_then(|date| date.and_hms_opt(0, 0, 0))
                .map(|date| date.and_utc())
        })
}

pub fn to_iso(value: Option<&str>) -> Option<String> {
    value
        .and_then(date)
        .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
}

pub fn to_rfc822(value: Option<&str>) -> Option<String> {
    value
        .and_then(date)
        .map(|date| date.format("%a, %d %b %Y %H:%M:%S GMT").to_string())
}

pub fn to_duration(seconds: Option<f64>) -> Option<String> {
    let seconds = seconds
        .filter(|time| time.is_finite() && *time >= 0.0)?
        .floor();
    let hour = (seconds / 3600.0).floor();
    let minute = ((seconds % 3600.0) / 60.0).floor();
    let second = seconds % 60.0;
    Some(format!("{hour:02.0}:{minute:02.0}:{second:02.0}"))
}

pub fn looks_like_http_url(value: Option<&str>) -> bool {
    value.is_some_and(|text| {
        let prefix = text.trim().split_once("://").map(|(scheme, _)| scheme);
        prefix.is_some_and(|scheme| {
            scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
        })
    })
}

pub(crate) fn nonempty(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.is_empty())
}
