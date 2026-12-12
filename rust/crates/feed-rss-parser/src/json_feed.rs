use molecule_api::middleware::validation::trim_coercion_whitespace;
use serde_json::Value;

use crate::{
    Enclosure, FeedFormat, FeedItem, NormalizedFeed, ParseError, ParsedFeed, content, to_iso_date,
};

pub(crate) fn parse(body: &str, sanitize: bool) -> Result<ParsedFeed, ParseError> {
    let format = Some(FeedFormat::JsonFeed);
    let root: Value = serde_json::from_str(body)
        .map_err(|_| ParseError::new("Invalid JSON Feed body", format))?;
    if !root.is_object() && !root.is_array() {
        return Err(ParseError::new("JSON Feed body is not an object", format));
    }
    let feed = NormalizedFeed {
        title: root["title"].as_str().unwrap_or_default().to_owned(),
        description: field(&root, "description").map(str::to_owned),
        link: field(&root, "home_page_url").map(str::to_owned),
        feed_url: field(&root, "feed_url").map(str::to_owned),
        language: field(&root, "language").map(str::to_owned),
        updated_at: None,
        author: author(
            root.get("author")
                .filter(|value| !value.is_null())
                .or_else(|| root.get("authors")),
        )
        .map(str::to_owned),
        copyright: None,
        image_url: field(&root, "icon")
            .or_else(|| field(&root, "favicon"))
            .map(str::to_owned),
        format: FeedFormat::JsonFeed,
    };
    let items = root
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| item.is_object() || item.is_array())
        .map(|item| item_record(item, sanitize))
        .collect();
    Ok(ParsedFeed { feed, items })
}

fn item_record(value: &Value, sanitize: bool) -> FeedItem {
    let mut item = FeedItem {
        title: field(value, "title").unwrap_or_default().to_owned(),
        link: field(value, "url")
            .or_else(|| field(value, "external_url"))
            .map(str::to_owned),
        summary: content(field(value, "summary"), sanitize),
        content: content(
            field(value, "content_html").or_else(|| field(value, "content_text")),
            sanitize,
        ),
        author: author(
            value
                .get("author")
                .filter(|value| !value.is_null())
                .or_else(|| value.get("authors")),
        )
        .map(str::to_owned),
        published_at: to_iso_date(field(value, "date_published")),
        updated_at: to_iso_date(field(value, "date_modified")),
        categories: value
            .get("tags")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|tag| !tag.is_empty())
            .map(str::to_owned)
            .collect(),
        enclosures: value
            .get("attachments")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(attachment)
            .collect(),
        ..FeedItem::default()
    };
    item.set_id(field(value, "id"));
    item
}

fn attachment(value: &Value) -> Option<Enclosure> {
    let number = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_f64)
            .filter(|number| number.is_finite() && *number >= 0.0)
    };
    Some(Enclosure {
        url: field(value, "url")?.to_owned(),
        media_type: field(value, "mime_type").map(str::to_owned),
        length: number("size_in_bytes"),
        title: field(value, "title").map(str::to_owned),
        duration_seconds: number("duration_in_seconds"),
    })
}

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(text)
}

fn text(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(trim_coercion_whitespace)
        .filter(|text| !text.is_empty())
}

fn author(value: Option<&Value>) -> Option<&str> {
    let mut value = value?;
    while let Some(values) = value.as_array() {
        value = values.first()?;
    }
    if value.is_object() {
        field(value, "name").or_else(|| field(value, "url"))
    } else {
        text(value)
    }
}
