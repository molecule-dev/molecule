//! XML sitemap and feed rendering with escaped text and attribute values.

use std::{
    fmt::Write as _,
    sync::{Mutex, PoisonError},
};

use async_trait::async_trait;
use chrono::{DateTime, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use molecule_api::sitemap::{
    AtomAuthor, AtomEntry, AtomFeed, FeedDate, RssFeed, RssItem, SitemapProvider, SitemapUrl,
};

const DECLARATION: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>";
const SITEMAP_NS: &str = "http://www.sitemaps.org/schemas/sitemap/0.9";
const ALT_NS: &str = "http://www.w3.org/1999/xhtml";
const IMAGE_NS: &str = "http://www.google.com/schemas/sitemap-image/1.1";
const ATOM_NS: &str = "http://www.w3.org/2005/Atom";

#[derive(Default)]
pub struct XmlSitemapConfig {
    pub pretty: bool,
    pub xsl_url: Option<String>,
}

#[derive(Default)]
pub struct XmlSitemap {
    config: XmlSitemapConfig,
    urls: Mutex<Vec<SitemapUrl>>,
}

impl XmlSitemap {
    pub fn new(config: XmlSitemapConfig) -> Self {
        Self {
            config,
            urls: Mutex::new(Vec::new()),
        }
    }

    fn layout(&self) -> Layout {
        Layout {
            indent: if self.config.pretty { "  " } else { "" },
            newline: if self.config.pretty { "\n" } else { "" },
        }
    }
}

#[async_trait]
impl SitemapProvider for XmlSitemap {
    fn add_url(&self, url: SitemapUrl) {
        self.urls
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(url);
    }

    async fn generate(&self) -> String {
        let urls = std::mem::take(&mut *self.urls.lock().unwrap_or_else(PoisonError::into_inner));
        let layout = self.layout();
        let mut declaration = DECLARATION.to_owned();
        if let Some(xsl) = self.config.xsl_url.as_deref().filter(|url| !url.is_empty()) {
            let _ = write!(
                declaration,
                "{}<?xml-stylesheet type=\"text/xsl\" href=\"{}\"?>",
                layout.newline,
                escape_xml(xsl)
            );
        }
        let mut attributes = vec![("xmlns", SITEMAP_NS)];
        if urls.iter().any(|url| !url.alternates.is_empty()) {
            attributes.push(("xmlns:xhtml", ALT_NS));
        }
        if urls.iter().any(|url| !url.images.is_empty()) {
            attributes.push(("xmlns:image", IMAGE_NS));
        }
        let entries = urls
            .into_iter()
            .map(|url| layout.url_entry(url))
            .collect::<Vec<_>>()
            .join(layout.newline);
        format!(
            "{declaration}{}{}",
            layout.newline,
            layout.block("urlset", &attributes, &entries, 0)
        )
    }

    async fn generate_index(&self, sitemaps: &[String]) -> String {
        let layout = self.layout();
        let entries = sitemaps
            .iter()
            .map(|loc| {
                let inner = layout.lines([xml_element("loc", Some(loc), &[])], 2);
                format!(
                    "{}{}",
                    layout.indent,
                    layout.block("sitemap", &[], &inner, 1)
                )
            })
            .collect::<Vec<_>>()
            .join(layout.newline);
        layout.document("sitemapindex", &[("xmlns", SITEMAP_NS)], entries)
    }

    async fn rss(&self, feed: &RssFeed) -> String {
        let layout = self.layout();
        let mut content = layout.lines(
            [
                xml_element("title", Some(&feed.title), &[]),
                xml_element("description", Some(&feed.description), &[]),
                xml_element("link", Some(&feed.link), &[]),
                xml_element("language", feed.language.as_deref(), &[]),
            ],
            2,
        );
        layout.append_entries(
            &mut content,
            feed.items.iter().map(|item| layout.rss_item(item)),
        );
        let channel = format!(
            "{}{}",
            layout.indent,
            layout.block("channel", &[], &content, 1)
        );
        layout.document("rss", &[("version", "2.0")], channel)
    }

    async fn atom(&self, feed: &AtomFeed) -> String {
        let layout = self.layout();
        let updated = feed.updated.as_ref().map(to_iso_date);
        let mut fields = vec![
            xml_element("title", Some(&feed.title), &[]),
            xml_element("subtitle", feed.subtitle.as_deref(), &[]),
            xml_self_closing("link", &[("href", &feed.link)]),
            xml_element("id", Some(&feed.id), &[]),
            xml_element("updated", updated.as_deref(), &[]),
        ];
        if let Some(author) = &feed.author {
            fields.push(layout.author(author, 1));
        }
        let mut content = layout.lines(fields, 1);
        layout.append_entries(
            &mut content,
            feed.entries.iter().map(|entry| layout.atom_entry(entry)),
        );
        layout.document("feed", &[("xmlns", ATOM_NS)], content)
    }
}

#[derive(Clone, Copy)]
struct Layout {
    indent: &'static str,
    newline: &'static str,
}

impl Layout {
    fn lines(self, fields: impl IntoIterator<Item = String>, depth: usize) -> String {
        join_lines(fields, self.indent, depth)
    }

    fn block(self, tag: &str, attributes: &[(&str, &str)], content: &str, depth: usize) -> String {
        let attrs = xml_attributes(attributes);
        let newline = self.newline;
        let close = self.indent.repeat(depth);
        format!("<{tag}{attrs}>{newline}{content}{newline}{close}</{tag}>")
    }

    fn document(self, tag: &str, attributes: &[(&str, &str)], content: String) -> String {
        format!(
            "{DECLARATION}{}{}",
            self.newline,
            self.block(tag, attributes, &content, 0)
        )
    }

    fn append_entries(self, content: &mut String, entries: impl IntoIterator<Item = String>) {
        for entry in entries {
            content.push_str(self.newline);
            content.push_str(&entry);
        }
    }

    fn url_entry(self, url: SitemapUrl) -> String {
        let lastmod = url.lastmod.as_ref().map(to_iso_date);
        let priority = url.priority.map(|priority| {
            if priority == 0.0 {
                "0".to_owned()
            } else {
                priority.to_string()
            }
        });
        let mut fields = vec![
            xml_element("loc", Some(&url.loc), &[]),
            xml_element("lastmod", lastmod.as_deref(), &[]),
            xml_element(
                "changefreq",
                url.changefreq.map(|frequency| frequency.as_str()),
                &[],
            ),
            xml_element("priority", priority.as_deref(), &[]),
        ];
        fields.extend(url.alternates.iter().map(|alternate| {
            xml_self_closing(
                "xhtml:link",
                &[
                    ("rel", "alternate"),
                    ("hreflang", &alternate.hreflang),
                    ("href", &alternate.href),
                ],
            )
        }));
        fields.extend(url.images.iter().map(|image| {
            let content = self.lines(
                [
                    xml_element("image:loc", Some(&image.loc), &[]),
                    xml_element("image:caption", image.caption.as_deref(), &[]),
                    xml_element("image:title", image.title.as_deref(), &[]),
                ],
                4,
            );
            self.block("image:image", &[], &content, 3)
        }));
        let lines = self.lines(fields, 2);
        format!("{}{}", self.indent, self.block("url", &[], &lines, 1))
    }

    fn rss_item(self, item: &RssItem) -> String {
        let date = item
            .pub_date
            .as_ref()
            .filter(|date| !matches!(date, FeedDate::Iso(value) if value.is_empty()))
            .map(to_rfc822);
        let mut fields = vec![
            xml_element("title", Some(&item.title), &[]),
            xml_element("description", Some(&item.description), &[]),
            xml_element("link", Some(&item.link), &[]),
            xml_element("pubDate", date.as_deref(), &[]),
            xml_element(
                "guid",
                Some(item.guid.as_deref().unwrap_or(&item.link)),
                &[],
            ),
            xml_element("author", item.author.as_deref(), &[]),
        ];
        fields.extend(
            item.categories
                .iter()
                .map(|category| xml_element("category", Some(category), &[])),
        );
        let fields = self.lines(fields, 3);
        format!(
            "{}{}",
            self.indent.repeat(2),
            self.block("item", &[], &fields, 2)
        )
    }

    fn atom_entry(self, entry: &AtomEntry) -> String {
        let updated = entry.updated.as_ref().map(to_iso_date);
        let mut fields = vec![
            xml_element("title", Some(&entry.title), &[]),
            xml_self_closing("link", &[("href", &entry.link)]),
            xml_element("id", Some(entry.id.as_deref().unwrap_or(&entry.link)), &[]),
            xml_element("updated", updated.as_deref(), &[]),
            xml_element("summary", entry.summary.as_deref(), &[]),
            xml_element("content", entry.content.as_deref(), &[("type", "html")]),
        ];
        if let Some(author) = &entry.author {
            fields.push(self.author(author, 3));
        }
        fields.extend(
            entry
                .categories
                .iter()
                .map(|category| xml_self_closing("category", &[("term", category)])),
        );
        let fields = self.lines(fields, 2);
        format!("{}{}", self.indent, self.block("entry", &[], &fields, 1))
    }

    fn author(self, author: &AtomAuthor, depth: usize) -> String {
        let body = self.lines(
            [
                xml_element("name", Some(&author.name), &[]),
                xml_element("email", author.email.as_deref(), &[]),
                xml_element("uri", author.uri.as_deref(), &[]),
            ],
            depth + 1,
        );
        self.block("author", &[], &body, depth)
    }
}

pub fn join_lines(
    lines: impl IntoIterator<Item = impl AsRef<str>>,
    indent: &str,
    depth: usize,
) -> String {
    let prefix = indent.repeat(depth);
    let mut output = String::new();
    for line in lines {
        let line = line.as_ref();
        if line.is_empty() {
            continue;
        }
        if !output.is_empty() {
            output.push('\n');
        }
        output.push_str(&prefix);
        output.push_str(line);
    }
    output
}

pub fn escape_xml(input: &str) -> String {
    let mut encoded = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => encoded.push_str("&amp;"),
            '<' => encoded.push_str("&lt;"),
            '>' => encoded.push_str("&gt;"),
            '"' => encoded.push_str("&quot;"),
            '\'' => encoded.push_str("&apos;"),
            '\u{0}'..='\u{8}'
            | '\u{b}'
            | '\u{c}'
            | '\u{e}'..='\u{1f}'
            | '\u{fffe}'
            | '\u{ffff}' => encoded.push('\u{fffd}'),
            ch => encoded.push(ch),
        }
    }
    encoded
}

pub fn xml_element(tag: &str, content: Option<&str>, attributes: &[(&str, &str)]) -> String {
    let Some(content) = content.filter(|content| !content.is_empty()) else {
        return String::new();
    };
    if !valid_name(tag) || attributes.iter().any(|(name, _)| !valid_name(name)) {
        return String::new();
    }
    format!(
        "<{tag}{}>{}</{tag}>",
        xml_attributes(attributes),
        escape_xml(content)
    )
}

pub fn xml_self_closing(tag: &str, attributes: &[(&str, &str)]) -> String {
    if !valid_name(tag) || attributes.iter().any(|(name, _)| !valid_name(name)) {
        return String::new();
    }
    if attributes.is_empty() {
        format!("<{tag} />")
    } else {
        format!("<{tag}{}/>", xml_attributes(attributes))
    }
}

fn xml_attributes(attributes: &[(&str, &str)]) -> String {
    let mut result = String::new();
    for (name, value) in attributes {
        let _ = write!(result, " {name}=\"{}\"", escape_xml(value));
    }
    result
}

fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    let first = |ch: char| ch.is_alphabetic() || matches!(ch, '_' | ':');
    chars.next().is_some_and(first)
        && chars.all(|ch| first(ch) || ch.is_ascii_digit() || matches!(ch, '-' | '.'))
}

pub fn to_iso_date(date: &FeedDate) -> String {
    match date {
        FeedDate::Iso(value) => value.clone(),
        FeedDate::Timestamp(date) => date.to_rfc3339_opts(SecondsFormat::Millis, true),
    }
}

pub fn to_rfc822(date: &FeedDate) -> String {
    let parsed = match date {
        FeedDate::Timestamp(date) => Some(*date),
        FeedDate::Iso(value) => DateTime::parse_from_rfc3339(value)
            .or_else(|_| DateTime::parse_from_rfc2822(value))
            .map(|value| value.with_timezone(&Utc))
            .ok()
            .or_else(|| {
                NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f")
                    .ok()
                    .map(|value| value.and_utc())
            })
            .or_else(|| {
                NaiveDate::parse_from_str(value, "%Y-%m-%d")
                    .ok()
                    .and_then(|date| date.and_hms_opt(0, 0, 0))
                    .map(|value| value.and_utc())
            }),
    };
    parsed.map_or_else(
        || "Invalid Date".to_owned(),
        |date| date.format("%a, %d %b %Y %H:%M:%S GMT").to_string(),
    )
}
