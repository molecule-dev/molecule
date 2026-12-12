use chrono::{SecondsFormat, Utc};

use crate::{
    Author, ChannelItunes, Feed, FeedError, Format, Item, ItemItunes, assert_feed_shape,
    looks_like_http_url, nonempty, to_duration, to_iso, to_rfc822,
};

const XML_DECLARATION: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>";
const MEDIA_TYPE: &str = "application/octet-stream";
const ATOM_NS: &str = "http://www.w3.org/2005/Atom";
const ITUNES_NS: &str = "http://www.itunes.com/dtds/podcast-1.0.dtd";

pub struct XmlOptions {
    pub xml_declaration: Option<String>,
    pub pretty: bool,
}

impl Default for XmlOptions {
    fn default() -> Self {
        Self {
            xml_declaration: None,
            pretty: true,
        }
    }
}

pub fn serialize_rss(feed: &Feed, options: &XmlOptions) -> Result<String, FeedError> {
    assert_feed_shape(feed, Format::Rss)?;
    let pretty = options.pretty;
    let mut attributes = format!(
        " version=\"2.0\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:content=\"http://purl.org/rss/1.0/modules/content/\" xmlns:atom=\"{ATOM_NS}\""
    );
    if feed.itunes.is_some() {
        attributes.push_str(&format!(" xmlns:itunes=\"{ITUNES_NS}\""));
    }
    let mut fields = vec![
        text("title", &feed.title),
        url_text("link", &feed.link),
        text("description", &feed.description),
    ];
    push_text(&mut fields, "language", feed.language.as_deref());
    push_text(&mut fields, "copyright", feed.copyright.as_deref());
    if let Some(author) = feed.authors.first().and_then(rss_author) {
        fields.push(text("managingEditor", &author));
    }
    push_text(
        &mut fields,
        "lastBuildDate",
        to_rfc822(feed.updated_at.as_deref()).as_deref(),
    );
    if let Some(link) = nonempty(feed.feed_url.as_deref()) {
        fields.push(format!(
            "<atom:link href=\"{}\" rel=\"self\" type=\"application/rss+xml\"/>",
            escape_url(Some(link))
        ));
    }
    if let Some(image) = nonempty(feed.image_url.as_deref()) {
        fields.push(block(
            "image",
            "",
            [
                url_text("url", image),
                text("title", &feed.title),
                url_text("link", &feed.link),
            ],
            pretty,
        ));
    }
    fields.extend(
        feed.categories
            .iter()
            .map(|category| text("category", category)),
    );
    if let Some(itunes) = &feed.itunes {
        rss_channel_itunes(&mut fields, itunes, pretty);
    }
    fields.extend(
        feed.items
            .iter()
            .map(|item| rss_item(item, feed.itunes.is_some(), pretty)),
    );
    Ok(document(
        "rss",
        &attributes,
        [block("channel", "", fields, pretty)],
        options,
    ))
}

fn rss_item(item: &Item, podcast: bool, pretty: bool) -> String {
    let mut fields = vec![text("title", &item.title)];
    if let Some(link) = nonempty(item.link.as_deref()) {
        fields.push(url_text("link", link));
    }
    fields.push(format!(
        "<guid isPermaLink=\"{}\">{}</guid>",
        looks_like_http_url(Some(&item.id)),
        escape_xml(Some(&item.id))
    ));
    push_text(
        &mut fields,
        "pubDate",
        to_rfc822(item.published_at.as_deref()).as_deref(),
    );
    if let Some(author) = item.authors.first() {
        if let Some(name) = rss_author(author) {
            fields.push(text("author", &name));
        } else if !author.name.is_empty() {
            fields.push(text("dc:creator", &author.name));
        }
    }
    fields.extend(
        item.categories
            .iter()
            .map(|category| text("category", category)),
    );
    if let Some(summary) = &item.summary {
        fields.push(cdata("description", "", summary));
    }
    if let Some(content) = &item.content {
        fields.push(cdata("content:encoded", "", content));
    }
    for enclosure in &item.enclosures {
        let href = escape_url(Some(&enclosure.url));
        let kind = escape_attr(Some(enclosure.media_type.as_deref().unwrap_or(MEDIA_TYPE)));
        let length = enclosure
            .length
            .filter(|length| length.is_finite())
            .unwrap_or(0.0);
        fields.push(format!(
            "<enclosure url=\"{href}\" length=\"{length}\" type=\"{kind}\"/>"
        ));
    }
    if let Some(itunes) = item.itunes.as_ref().filter(|_| podcast) {
        rss_item_itunes(&mut fields, itunes);
    }
    block("item", "", fields, pretty)
}

fn rss_author(author: &Author) -> Option<String> {
    let email = nonempty(author.email.as_deref())?;
    Some(if author.name.is_empty() {
        email.to_owned()
    } else {
        format!("{email} ({})", author.name)
    })
}

fn rss_channel_itunes(fields: &mut Vec<String>, itunes: &ChannelItunes, pretty: bool) {
    push_text(fields, "itunes:author", itunes.author.as_deref());
    if let Some(summary) = nonempty(itunes.summary.as_deref()) {
        fields.push(cdata("itunes:summary", "", summary));
    }
    if let Some(explicit) = itunes.explicit {
        fields.push(text(
            "itunes:explicit",
            if explicit { "true" } else { "false" },
        ));
    }
    itunes_image(fields, itunes.image_url.as_deref());
    push_text(
        fields,
        "itunes:type",
        itunes.show_type.map(|kind| kind.as_str()),
    );
    if let Some(owner) = &itunes.owner {
        fields.push(block(
            "itunes:owner",
            "",
            [
                text("itunes:name", &owner.name),
                text("itunes:email", &owner.email),
            ],
            pretty,
        ));
    }
    fields.extend(itunes.categories.iter().map(|category| {
        format!(
            "<itunes:category text=\"{}\"/>",
            escape_attr(Some(category))
        )
    }));
}

fn rss_item_itunes(fields: &mut Vec<String>, itunes: &ItemItunes) {
    push_text(fields, "itunes:author", itunes.author.as_deref());
    push_text(
        fields,
        "itunes:duration",
        to_duration(itunes.duration_seconds).as_deref(),
    );
    if let Some(explicit) = itunes.explicit {
        fields.push(text(
            "itunes:explicit",
            if explicit { "true" } else { "false" },
        ));
    }
    itunes_image(fields, itunes.image_url.as_deref());
    for (tag, value) in [
        ("itunes:episode", itunes.episode),
        ("itunes:season", itunes.season),
    ] {
        if let Some(value) = value.filter(|value| value.is_finite()) {
            fields.push(text(tag, &value.to_string()));
        }
    }
    if let Some(summary) = nonempty(itunes.summary.as_deref()) {
        fields.push(cdata("itunes:summary", "", summary));
    }
}

fn itunes_image(fields: &mut Vec<String>, image: Option<&str>) {
    if let Some(image) = nonempty(image) {
        fields.push(format!(
            "<itunes:image href=\"{}\"/>",
            escape_url(Some(image))
        ));
    }
}

pub fn serialize_atom(feed: &Feed, options: &XmlOptions) -> Result<String, FeedError> {
    assert_feed_shape(feed, Format::Atom)?;
    let pretty = options.pretty;
    let updated = to_iso(feed.updated_at.as_deref())
        .unwrap_or_else(|| Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true));
    let mut fields = vec![
        text("id", feed.feed_url.as_deref().unwrap_or(&feed.link)),
        text("title", &feed.title),
    ];
    push_text(&mut fields, "subtitle", Some(&feed.description));
    fields.push(text("updated", &updated));
    fields.push(format!(
        "<link rel=\"alternate\" href=\"{}\"/>",
        escape_url(Some(&feed.link))
    ));
    if let Some(url) = nonempty(feed.feed_url.as_deref()) {
        fields.push(format!(
            "<link rel=\"self\" href=\"{}\" type=\"application/atom+xml\"/>",
            escape_url(Some(url))
        ));
    }
    if let Some(image) = nonempty(feed.image_url.as_deref()) {
        fields.extend([url_text("logo", image), url_text("icon", image)]);
    }
    push_text(&mut fields, "rights", feed.copyright.as_deref());
    fields.extend(
        feed.authors
            .iter()
            .map(|author| atom_author(author, pretty)),
    );
    fields.extend(
        feed.items
            .iter()
            .map(|item| atom_item(item, &updated, pretty)),
    );
    let mut attributes = format!(" xmlns=\"{ATOM_NS}\"");
    if let Some(language) = nonempty(feed.language.as_deref()) {
        attributes.push_str(&format!(" xml:lang=\"{}\"", escape_attr(Some(language))));
    }
    Ok(document("feed", &attributes, fields, options))
}

fn atom_author(author: &Author, pretty: bool) -> String {
    let mut fields = vec![text(
        "name",
        nonempty(Some(&author.name)).unwrap_or("Anonymous"),
    )];
    push_text(&mut fields, "email", author.email.as_deref());
    if let Some(url) = nonempty(author.url.as_deref()) {
        fields.push(url_text("uri", url));
    }
    block("author", "", fields, pretty)
}

fn atom_item(item: &Item, feed_updated: &str, pretty: bool) -> String {
    let mut fields = vec![text("id", &item.id), text("title", &item.title)];
    if let Some(link) = nonempty(item.link.as_deref()) {
        fields.push(format!(
            "<link rel=\"alternate\" href=\"{}\"/>",
            escape_url(Some(link))
        ));
    }
    let written = to_iso(item.published_at.as_deref());
    let updated = to_iso(item.updated_at.as_deref());
    fields.push(text(
        "updated",
        updated
            .as_deref()
            .or(written.as_deref())
            .unwrap_or(feed_updated),
    ));
    push_text(&mut fields, "published", written.as_deref());
    fields.extend(
        item.authors
            .iter()
            .map(|author| atom_author(author, pretty)),
    );
    fields.extend(
        item.categories
            .iter()
            .map(|category| format!("<category term=\"{}\"/>", escape_attr(Some(category)))),
    );
    if let Some(summary) = &item.summary {
        fields.push(cdata("summary", " type=\"html\"", summary));
    }
    if let Some(content) = &item.content {
        if item.content_is_html == Some(false) {
            fields.push(format!(
                "<content type=\"text\">{}</content>",
                escape_xml(Some(content))
            ));
        } else {
            fields.push(cdata("content", " type=\"html\"", content));
        }
    }
    for enclosure in &item.enclosures {
        let href = escape_url(Some(&enclosure.url));
        let kind = escape_attr(Some(enclosure.media_type.as_deref().unwrap_or(MEDIA_TYPE)));
        let mut attributes = format!("rel=\"enclosure\" href=\"{href}\" type=\"{kind}\"");
        if let Some(length) = enclosure.length.filter(|length| length.is_finite()) {
            attributes.push_str(&format!(" length=\"{length}\""));
        }
        if let Some(title) = nonempty(enclosure.title.as_deref()) {
            attributes.push_str(&format!(" title=\"{}\"", escape_attr(Some(title))));
        }
        fields.push(format!("<link {attributes}/>"));
    }
    block("entry", "", fields, pretty)
}

fn text(tag: &str, value: &str) -> String {
    format!("<{tag}>{}</{tag}>", escape_xml(Some(value)))
}

fn url_text(tag: &str, value: &str) -> String {
    format!("<{tag}>{}</{tag}>", escape_url(Some(value)))
}

fn cdata(tag: &str, attributes: &str, value: &str) -> String {
    format!("<{tag}{attributes}>{}</{tag}>", wrap_cdata(Some(value)))
}

fn push_text(fields: &mut Vec<String>, tag: &str, value: Option<&str>) {
    if let Some(value) = nonempty(value) {
        fields.push(text(tag, value));
    }
}

fn document(
    tag: &str,
    attributes: &str,
    fields: impl IntoIterator<Item = String>,
    options: &XmlOptions,
) -> String {
    let declaration = options
        .xml_declaration
        .as_deref()
        .unwrap_or(XML_DECLARATION);
    let start = if options.pretty { "\n" } else { "" };
    format!(
        "{declaration}{start}{}",
        block(tag, attributes, fields, options.pretty)
    )
}

fn block(
    tag: &str,
    attributes: &str,
    fields: impl IntoIterator<Item = String>,
    pretty: bool,
) -> String {
    let separator = if pretty { "\n" } else { "" };
    let body = fields.into_iter().collect::<Vec<_>>().join(separator);
    if pretty {
        format!("<{tag}{attributes}>\n{}\n</{tag}>", indent(&body, 2))
    } else {
        format!("<{tag}{attributes}>{body}</{tag}>")
    }
}

pub fn indent(body: &str, pad: usize) -> String {
    let prefix = " ".repeat(pad);
    body.split('\n')
        .map(|line| {
            if line.is_empty() {
                String::new()
            } else {
                format!("{prefix}{line}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn escape_xml(value: Option<&str>) -> String {
    let value = value.unwrap_or_default();
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars().filter(|ch| legal_xml(*ch)) {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            ch => escaped.push(ch),
        }
    }
    escaped
}

pub fn escape_attr(value: Option<&str>) -> String {
    escape_xml(value)
}

pub fn wrap_cdata(value: Option<&str>) -> String {
    let clean: String = value
        .unwrap_or_default()
        .chars()
        .filter(|ch| legal_xml(*ch))
        .collect();
    format!("<![CDATA[{}]]>", clean.replace("]]>", "]]]]><![CDATA[>"))
}

pub fn escape_url(value: Option<&str>) -> String {
    let value = value.unwrap_or_default().trim();
    let scheme_ready: String = value
        .chars()
        .filter(|ch| legal_xml(*ch) && !matches!(ch, '\r' | '\n' | '\t'))
        .collect();
    if let Some((scheme, _)) = scheme_ready.split_once(':') {
        let mut chars = scheme.bytes();
        if chars.next().is_some_and(|byte| byte.is_ascii_alphabetic())
            && chars.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'.' | b'-'))
            && !["http", "https", "mailto", "ftp", "tel"]
                .iter()
                .any(|allowed| scheme.eq_ignore_ascii_case(allowed))
        {
            return "about:blank".to_owned();
        }
    }
    escape_xml(Some(value))
}

fn legal_xml(ch: char) -> bool {
    matches!(ch,'\t'|'\n'|'\r'|'\u{20}'..='\u{d7ff}'|'\u{e000}'..='\u{fffd}'|'\u{10000}'..='\u{10ffff}')
}
