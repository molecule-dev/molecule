use molecule_api::middleware::validation::{coerce_numeric_text, trim_coercion_whitespace};
use roxmltree::{Document, Node, ParsingOptions};

use crate::{
    Enclosure, FeedFormat, FeedItem, NormalizedFeed, ParseError, ParsedFeed, content,
    parse_itunes_duration, to_iso_date,
};

const ATOM: &str = "http://www.w3.org/2005/Atom";
const RSS: &str = "http://purl.org/rss/1.0/";
const DC: &str = "http://purl.org/dc/elements/1.1/";
const ITUNES: &str = "http://www.itunes.com/dtds/podcast-1.0.dtd";
const XML: &str = "http://www.w3.org/XML/1998/namespace";
const XHTML: &str = "http://www.w3.org/1999/xhtml";
const CONTENT: &str = "http://purl.org/rss/1.0/modules/content/";

pub(crate) fn parse(
    body: &str,
    format: FeedFormat,
    sanitize: bool,
) -> Result<ParsedFeed, ParseError> {
    let options = ParsingOptions {
        nodes_limit: 150_000,
        ..ParsingOptions::default()
    };
    let document = Document::parse_with_options(body, options)
        .map_err(|_| ParseError::new("Malformed XML feed", Some(format)))?;
    let root = document.root_element();
    let parsed = match (format, root.tag_name().name()) {
        (FeedFormat::Rss, "rss") => child(root, "channel")
            .map_or_else(|| empty_feed(format), |channel| rss(channel, sanitize)),
        (FeedFormat::Atom, "feed") => atom(root, sanitize),
        (FeedFormat::Rdf, "RDF") => rdf(root, sanitize),
        _ => empty_feed(format),
    };
    Ok(parsed)
}

fn empty_feed(format: FeedFormat) -> ParsedFeed {
    ParsedFeed {
        feed: NormalizedFeed {
            title: String::new(),
            description: None,
            link: None,
            feed_url: None,
            language: None,
            updated_at: None,
            author: None,
            copyright: None,
            image_url: None,
            format,
        },
        items: Vec::new(),
    }
}

fn rss(channel: Node<'_, '_>, sanitize: bool) -> ParsedFeed {
    let updated = text(channel, "lastBuildDate");
    let published = text(channel, "pubDate");
    let feed = NormalizedFeed {
        title: text(channel, "title").unwrap_or_default(),
        description: text(channel, "description"),
        link: text(channel, "link"),
        language: text(channel, "language"),
        updated_at: to_iso_date(updated.as_deref()).or_else(|| to_iso_date(published.as_deref())),
        author: text(channel, "managingEditor")
            .or_else(|| namespace_text(channel, ITUNES, "author")),
        copyright: text(channel, "copyright"),
        image_url: child(channel, "image")
            .and_then(|image| text(image, "url"))
            .or_else(|| {
                namespaced(channel, ITUNES, "image")
                    .next()
                    .and_then(|image| attr(image, "href"))
                    .map(str::to_owned)
            }),
        feed_url: namespaced(channel, ATOM, "link")
            .next()
            .and_then(|link| attr(link, "href"))
            .map(str::to_owned),
        format: FeedFormat::Rss,
    };
    let items = children(channel, "item")
        .map(|item| rss_item(item, sanitize))
        .collect();
    ParsedFeed { feed, items }
}

fn rss_item(node: Node<'_, '_>, sanitize: bool) -> FeedItem {
    let summary = text(node, "description");
    let body = namespace_text(node, CONTENT, "encoded")
        .or_else(|| text(node, "content"))
        .or_else(|| namespace_text(node, XHTML, "body"));
    let updated = namespace_text(node, ATOM, "updated")
        .or_else(|| namespace_text(node, DC, "date"))
        .or_else(|| text(node, "updated"));
    let duration = namespace_text(node, ITUNES, "duration");
    let duration = parse_itunes_duration(duration.as_deref());
    let mut item = FeedItem {
        title: text(node, "title").unwrap_or_default(),
        link: text(node, "link"),
        summary: content(summary.as_deref(), sanitize),
        content: content(body.as_deref(), sanitize),
        author: text(node, "author")
            .or_else(|| namespace_text(node, DC, "creator"))
            .or_else(|| namespace_text(node, ITUNES, "author")),
        published_at: to_iso_date(text(node, "pubDate").as_deref()),
        updated_at: to_iso_date(updated.as_deref()),
        categories: children(node, "category")
            .filter_map(node_text)
            .chain(
                namespaced(node, ITUNES, "category")
                    .filter_map(|cat| attr(cat, "text").map(str::to_owned)),
            )
            .collect(),
        enclosures: children(node, "enclosure")
            .filter_map(|source| enclosure(source, "url", duration))
            .collect(),
        ..FeedItem::default()
    };
    item.set_id(text(node, "guid").as_deref());
    item
}

fn atom(root: Node<'_, '_>, sanitize: bool) -> ParsedFeed {
    let feed = NormalizedFeed {
        title: text(root, "title").unwrap_or_default(),
        description: text(root, "subtitle").or_else(|| text(root, "summary")),
        link: atom_link(root, "alternate"),
        feed_url: atom_link(root, "self"),
        language: root
            .attribute((XML, "lang"))
            .map(trim_coercion_whitespace)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .or_else(|| text(root, "language")),
        updated_at: to_iso_date(text(root, "updated").as_deref()),
        author: atom_author(root),
        copyright: text(root, "rights"),
        image_url: text(root, "logo").or_else(|| text(root, "icon")),
        format: FeedFormat::Atom,
    };
    let items = children(root, "entry")
        .map(|entry| atom_item(entry, sanitize))
        .collect();
    ParsedFeed { feed, items }
}

fn atom_item(node: Node<'_, '_>, sanitize: bool) -> FeedItem {
    let published = text(node, "published").or_else(|| text(node, "issued"));
    let updated = text(node, "updated").or_else(|| text(node, "modified"));
    let mut item = FeedItem {
        title: text(node, "title").unwrap_or_default(),
        link: atom_link(node, "alternate"),
        summary: content(text(node, "summary").as_deref(), sanitize),
        content: content(text(node, "content").as_deref(), sanitize),
        author: atom_author(node),
        published_at: to_iso_date(published.as_deref()),
        updated_at: to_iso_date(updated.as_deref()),
        categories: children(node, "category")
            .filter_map(|cat| {
                attr(cat, "term")
                    .or_else(|| attr(cat, "label"))
                    .map(str::to_owned)
                    .or_else(|| node_text(cat))
            })
            .collect(),
        enclosures: children(node, "link")
            .filter(|link| attr(*link, "rel") == Some("enclosure"))
            .filter_map(|link| enclosure(link, "href", None))
            .collect(),
        ..FeedItem::default()
    };
    item.set_id(text(node, "id").as_deref());
    item
}

fn atom_link(node: Node<'_, '_>, rel: &str) -> Option<String> {
    children(node, "link").find_map(|link| {
        let kind = attr(link, "rel").unwrap_or("alternate");
        if kind != rel {
            return None;
        }
        attr(link, "href")
            .map(str::to_owned)
            .or_else(|| (rel == "alternate").then(|| node_text(link)).flatten())
    })
}

fn atom_author(node: Node<'_, '_>) -> Option<String> {
    let person = child(node, "author")?;
    text(person, "name")
        .or_else(|| text(person, "email"))
        .or_else(|| node_text(person))
}

fn rdf(root: Node<'_, '_>, sanitize: bool) -> ParsedFeed {
    let feed =
        child(root, "channel").map_or_else(|| empty_feed(FeedFormat::Rdf).feed, rdf_metadata);
    let items = children(root, "item")
        .map(|node| {
            let published = namespace_text(node, DC, "date").or_else(|| text(node, "pubDate"));
            let mut item = FeedItem {
                title: text(node, "title").unwrap_or_default(),
                link: text(node, "link"),
                summary: content(text(node, "description").as_deref(), sanitize),
                content: content(
                    namespace_text(node, CONTENT, "encoded").as_deref(),
                    sanitize,
                ),
                author: namespace_text(node, DC, "creator"),
                published_at: to_iso_date(published.as_deref()),
                categories: namespaced(node, DC, "subject")
                    .filter_map(node_text)
                    .chain(children(node, "category").filter_map(node_text))
                    .collect(),
                ..FeedItem::default()
            };
            item.set_id(None);
            item
        })
        .collect();
    ParsedFeed { feed, items }
}

fn rdf_metadata(channel: Node<'_, '_>) -> NormalizedFeed {
    let build = namespace_text(channel, DC, "date").or_else(|| text(channel, "lastBuildDate"));
    NormalizedFeed {
        title: text(channel, "title").unwrap_or_default(),
        description: text(channel, "description"),
        link: text(channel, "link"),
        feed_url: None,
        language: namespace_text(channel, DC, "language").or_else(|| text(channel, "language")),
        updated_at: to_iso_date(build.as_deref()),
        author: namespace_text(channel, DC, "creator").or_else(|| text(channel, "managingEditor")),
        copyright: namespace_text(channel, DC, "rights").or_else(|| text(channel, "copyright")),
        image_url: None,
        format: FeedFormat::Rdf,
    }
}

fn enclosure(
    source: Node<'_, '_>,
    url_name: &str,
    duration_seconds: Option<f64>,
) -> Option<Enclosure> {
    Some(Enclosure {
        url: attr(source, url_name)?.to_owned(),
        media_type: attr(source, "type").map(str::to_owned),
        title: attr(source, "title").map(str::to_owned),
        length: attr(source, "length")
            .map(coerce_numeric_text)
            .filter(|length| length.is_finite() && *length >= 0.0),
        duration_seconds,
    })
}

fn attr<'a>(node: Node<'a, '_>, name: &str) -> Option<&'a str> {
    node.attribute(name)
        .map(trim_coercion_whitespace)
        .filter(|value| !value.is_empty())
}

fn child<'a, 'i>(node: Node<'a, 'i>, name: &'static str) -> Option<Node<'a, 'i>> {
    children(node, name).next()
}

fn children<'a, 'i>(node: Node<'a, 'i>, name: &'static str) -> impl Iterator<Item = Node<'a, 'i>> {
    let namespace = node.tag_name().namespace();
    node.children().filter(move |child| {
        let tag = child.tag_name();
        child.is_element()
            && tag.name() == name
            && (tag.namespace().is_none()
                || tag.namespace() == namespace
                || tag.namespace() == Some(RSS))
    })
}

fn namespaced<'a, 'i>(
    node: Node<'a, 'i>,
    namespace: &'static str,
    name: &'static str,
) -> impl Iterator<Item = Node<'a, 'i>> {
    node.children().filter(move |child| {
        let tag = child.tag_name();
        child.is_element() && tag.name() == name && tag.namespace() == Some(namespace)
    })
}

fn text(node: Node<'_, '_>, name: &'static str) -> Option<String> {
    children(node, name).find_map(node_text)
}

fn namespace_text(
    node: Node<'_, '_>,
    namespace: &'static str,
    name: &'static str,
) -> Option<String> {
    namespaced(node, namespace, name).find_map(node_text)
}

fn node_text(node: Node<'_, '_>) -> Option<String> {
    let raw = node
        .children()
        .filter(|child| child.is_text())
        .filter_map(|child| child.text())
        .collect::<String>();
    let raw = trim_coercion_whitespace(&raw);
    if raw.is_empty() {
        None
    } else {
        Some(raw.to_owned())
    }
}
