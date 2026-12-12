use std::{collections::BTreeMap, sync::LazyLock};

use regex_lite::{Captures, Regex};
use url::Url;

const HEAD_LIMIT: usize = 256 * 1024;

static HEAD_END: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)</head\s*>").expect("valid closing head tag regex"));

static TAGS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<!--.*?(?:-->|$)|<script\b[^>]*>.*?(?:</script\s*>|$)|<style\b[^>]*>.*?(?:</style\s*>|$)|<template\b[^>]*>.*?(?:</template\s*>|$)|<textarea\b[^>]*>.*?(?:</textarea\s*>|$)|</(?P<end>head)\s*>|<title\b[^>]*>(?P<title>.*?)</title\s*>|<(?P<tag>meta|link)\s+(?P<attrs>(?:[^"'<>]|"[^"]*"|'[^']*')*)>"#)
        .expect("valid, bounded HTML token regex")
});
static ATTRS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)([a-z_:-][a-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s<>"'`=]+))"#)
        .expect("valid HTML attribute regex")
});
static ENTITIES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)&(?:amp|lt|gt|quot|apos|nbsp|#(?P<decimal>[0-9]+)|#x(?P<hex>[a-f0-9]+));"#)
        .expect("valid HTML entity regex")
});

#[derive(Default)]
pub(crate) struct Metadata {
    pub title: Option<String>,
    pub properties: BTreeMap<String, String>,
    pub names: BTreeMap<String, String>,
    pub oembed: Option<String>,
}

impl Metadata {
    pub fn parse(html: &str) -> Self {
        let limit = if html.len() > HEAD_LIMIT && HEAD_END.is_match(html) {
            TAGS.captures_iter(html)
                .find_map(|capture| capture.name("end").and_then(|_| capture.get(0)))
                .map(|tag| tag.start())
                .filter(|end| *end > 0)
                .unwrap_or(HEAD_LIMIT)
        } else {
            HEAD_LIMIT
        };
        Self::parse_with_limit(html, limit)
    }

    pub fn discover_oembed(html: &str) -> Option<String> {
        Self::parse(html).oembed
    }

    fn parse_with_limit(html: &str, limit: usize) -> Self {
        let mut usable = html.len().min(limit);
        while !html.is_char_boundary(usable) {
            usable -= 1;
        }
        let mut parsed = Self::default();
        for capture in TAGS.captures_iter(&html[..usable]) {
            if capture.name("end").is_some() {
                if capture.get(0).is_some_and(|matched| matched.start() > 0) {
                    break;
                }
                continue;
            }
            if let Some(title) = capture.name("title") {
                if parsed.title.is_none() {
                    parsed.title = decoded_nonempty(title.as_str());
                }
                continue;
            }
            let (Some(tag), Some(attributes)) = (capture.name("tag"), capture.name("attrs")) else {
                continue;
            };
            let raw_attrs = attributes.as_str().trim_end();
            let raw_attrs = raw_attrs.strip_suffix('/').unwrap_or(raw_attrs);
            let attrs = attributes_of(raw_attrs);
            if tag.as_str().eq_ignore_ascii_case("link") {
                if parsed.oembed.is_none()
                    && attrs
                        .get("type")
                        .is_some_and(|value| value.eq_ignore_ascii_case("application/json+oembed"))
                {
                    parsed.oembed = attrs.get("href").cloned();
                }
            } else if let Some(content) = attrs.get("content") {
                if let Some(name) = attrs.get("property") {
                    parsed
                        .properties
                        .entry(name.to_ascii_lowercase())
                        .or_insert_with(|| content.clone());
                }
                if let Some(name) = attrs.get("name") {
                    parsed
                        .names
                        .entry(name.to_ascii_lowercase())
                        .or_insert_with(|| content.clone());
                }
            }
        }
        parsed
    }
}

pub(crate) fn public_link(relative: Option<&str>, base: &str) -> Option<String> {
    let source = relative?.trim();
    if source.is_empty() {
        return None;
    }
    let url = Url::parse(source)
        .or_else(|_| Url::parse(base)?.join(source))
        .ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none())
    .then(|| url.to_string())
}

fn attributes_of(input: &str) -> BTreeMap<String, String> {
    let mut attrs = BTreeMap::new();
    for captures in ATTRS.captures_iter(input) {
        let name = captures.get(1).expect("attribute has a name").as_str();
        if let Some(value) = (2..=4)
            .find_map(|group| captures.get(group))
            .and_then(|value| decoded_nonempty(value.as_str()))
        {
            attrs.entry(name.to_ascii_lowercase()).or_insert(value);
        }
    }
    attrs
}

fn decoded_nonempty(value: &str) -> Option<String> {
    let decoded = ENTITIES.replace_all(value, |found: &Captures<'_>| {
        let entity = found.get(0).expect("matched entity").as_str();
        match entity.to_ascii_lowercase().as_str() {
            "&amp;" => "&".into(),
            "&lt;" => "<".into(),
            "&gt;" => ">".into(),
            "&quot;" => "\"".into(),
            "&apos;" => "'".into(),
            "&nbsp;" => " ".into(),
            _ => {
                let point = found
                    .name("decimal")
                    .and_then(|digits| digits.as_str().parse().ok())
                    .or_else(|| {
                        found
                            .name("hex")
                            .and_then(|digits| u32::from_str_radix(digits.as_str(), 16).ok())
                    });
                point
                    .and_then(char::from_u32)
                    .filter(|value| *value != '\0')
                    .unwrap_or('\u{fffd}')
                    .to_string()
            }
        }
    });
    let text = decoded.trim();
    (!text.is_empty()).then(|| text.to_owned())
}
