use serde::Serialize;
use serde_json::Number;

use crate::{
    Author, Enclosure, Feed, FeedError, Format, Item, assert_feed_shape, nonempty, to_iso,
};

#[derive(Serialize)]
struct JsonFeed<'a> {
    version: &'static str,
    title: &'a str,
    home_page_url: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    feed_url: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    favicon: Option<&'a str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    authors: Vec<JsonAuthor<'a>>,
    items: Vec<JsonItem<'a>>,
}

#[derive(Serialize)]
struct JsonItem<'a> {
    id: &'a str,
    title: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    external_url: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    summary: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_html: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_text: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    date_published: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    date_modified: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    authors: Vec<JsonAuthor<'a>>,
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    tags: &'a [String],
    #[serde(skip_serializing_if = "Vec::is_empty")]
    attachments: Vec<JsonAttachment<'a>>,
}

impl<'a> From<&'a Item> for JsonItem<'a> {
    fn from(item: &'a Item) -> Self {
        let url = nonempty(item.link.as_deref());
        let (content_html, content_text) = if item.content_is_html == Some(false) {
            (None, item.content.as_deref())
        } else {
            (item.content.as_deref(), None)
        };
        Self {
            id: &item.id,
            title: &item.title,
            url,
            external_url: url,
            summary: item.summary.as_deref(),
            content_html,
            content_text,
            date_published: to_iso(item.published_at.as_deref()),
            date_modified: to_iso(item.updated_at.as_deref()),
            authors: item.authors.iter().map(JsonAuthor::from).collect(),
            tags: &item.categories,
            attachments: item.enclosures.iter().map(JsonAttachment::from).collect(),
        }
    }
}

#[derive(Serialize)]
struct JsonAuthor<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    avatar: Option<&'a str>,
}

impl<'a> From<&'a Author> for JsonAuthor<'a> {
    fn from(author: &'a Author) -> Self {
        Self {
            name: nonempty(Some(&author.name)),
            url: nonempty(author.url.as_deref()),
            avatar: nonempty(author.avatar_url.as_deref()),
        }
    }
}

#[derive(Serialize)]
struct JsonAttachment<'a> {
    url: &'a str,
    mime_type: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    size_in_bytes: Option<Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_in_seconds: Option<Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<&'a str>,
}

impl<'a> From<&'a Enclosure> for JsonAttachment<'a> {
    fn from(enclosure: &'a Enclosure) -> Self {
        Self {
            url: &enclosure.url,
            mime_type: enclosure
                .media_type
                .as_deref()
                .unwrap_or("application/octet-stream"),
            size_in_bytes: enclosure.length.and_then(number),
            duration_in_seconds: enclosure.duration_seconds.and_then(number),
            title: nonempty(enclosure.title.as_deref()),
        }
    }
}

fn number(value: f64) -> Option<Number> {
    if value.fract() == 0.0 && value.abs() < (1_u64 << 53) as f64 {
        return Some(Number::from(value as i64));
    }
    Number::from_f64(value)
}

pub fn serialize_json_feed(feed: &Feed, pretty: bool) -> Result<String, FeedError> {
    assert_feed_shape(feed, Format::JsonFeed)?;
    let image = nonempty(feed.image_url.as_deref());
    let document = JsonFeed {
        version: "https://jsonfeed.org/version/1.1",
        title: &feed.title,
        home_page_url: &feed.link,
        feed_url: nonempty(feed.feed_url.as_deref()),
        description: nonempty(Some(&feed.description)),
        language: nonempty(feed.language.as_deref()),
        icon: image,
        favicon: image,
        authors: feed.authors.iter().map(JsonAuthor::from).collect(),
        items: feed.items.iter().map(JsonItem::from).collect(),
    };
    if pretty {
        serde_json::to_string_pretty(&document)
    } else {
        serde_json::to_string(&document)
    }
    .map_err(|_| FeedError::new("Unable to serialize JSON Feed", Some(Format::JsonFeed)))
}
