use std::collections::BTreeMap;

use molecule_api_feed_rss_parser::{
    FeedFormat, ParseOptions, ParsedFeed, detect_feed_format, parse_feed, parse_itunes_duration,
    sanitize_html, synthesize_item_id,
};

#[test]
fn upstream_rss_atom_rdf_and_json_fixtures_match_the_typescript_parser() {
    // These are the original inputs from the TypeScript package, including feeds
    // with stale weekdays. The snapshot is from its pinned fast-xml-parser 5.12.1.
    macro_rules! upstream {
        ($name:literal) => {
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../../packages/api/utilities/feed-rss-parser/src/__tests__/fixtures/",
                $name
            ))
        };
    }
    let original = [
        ("blog-rss-2.0.xml", upstream!("blog-rss-2.0.xml")),
        (
            "github-releases-atom.xml",
            upstream!("github-releases-atom.xml"),
        ),
        ("jsonfeed-1.1.json", upstream!("jsonfeed-1.1.json")),
        ("podcast-itunes.xml", upstream!("podcast-itunes.xml")),
        ("rdf-1.0.xml", upstream!("rdf-1.0.xml")),
    ];
    let expected: BTreeMap<String, ParsedFeed> =
        serde_json::from_str(include_str!("fixtures/typescript-normalized.json")).unwrap();
    assert_eq!(expected.len(), original.len());
    for (name, body) in original {
        let parsed = parse_feed(body, ParseOptions::default()).unwrap();
        assert_eq!(parsed, expected[name], "fixture {name}");
    }
}

#[test]
fn feed_html_cleanup_is_idempotent_and_preserves_relative_links() {
    let html = r#"<p>Rust release</p><script>ignored</script><style>ignored</style>
        <a href="/rust-notes" onclick="ignored">notes</a><a href="javascript:void(0)">plain</a>"#;
    let cleaned = sanitize_html(Some(html)).unwrap();
    assert!(cleaned.contains("<p>Rust release</p>"));
    assert!(cleaned.contains(r#"<a href="/rust-notes">notes</a>"#));
    assert!(cleaned.contains(">plain</a>"));
    for stripped in ["<script", "<style", "onclick", "javascript:", "ignored"] {
        assert!(!cleaned.contains(stripped));
    }
    assert_eq!(
        sanitize_html(Some(&cleaned)).as_deref(),
        Some(cleaned.as_str())
    );
}

#[test]
fn empty_xml_metadata_preserves_the_selected_format_and_rdf_items() {
    let rss = parse_feed("<rss version=\"2.0\"/>", ParseOptions::default()).unwrap();
    assert_eq!(rss.feed.format, FeedFormat::Rss);
    assert!(rss.feed.title.is_empty() && rss.items.is_empty());

    let rdf = parse_feed(
        "<RDF><item><title>Rust notes</title><link>https://example.test/rust</link></item></RDF>",
        ParseOptions::default(),
    )
    .unwrap();
    assert_eq!(rdf.feed.format, FeedFormat::Rdf);
    assert!(rdf.feed.title.is_empty());
    assert_eq!(rdf.items[0].id, "https://example.test/rust");

    let forced_atom = parse_feed(
        "<rss><channel><title>Ignored</title></channel></rss>",
        ParseOptions {
            format: Some(FeedFormat::Atom),
            ..ParseOptions::default()
        },
    )
    .unwrap();
    assert_eq!(forced_atom.feed.format, FeedFormat::Atom);
    assert!(forced_atom.feed.title.is_empty() && forced_atom.items.is_empty());
}

#[test]
fn rss_and_atom_normalize_namespaces_enclosures_dates_and_source_order() {
    let rss = r#"<?xml version="1.0"?>
        <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
          <channel>
            <title>Rust &amp; friends</title><description>Daily notes</description><link>https://example.org</link>
            <atom:link rel="self" href="https://example.org/feed"/><language>en-us</language>
            <lastBuildDate>Mon, 28 Apr 2025 15:00:00 GMT</lastBuildDate><itunes:author>Rust team</itunes:author><itunes:image href="https://example.org/cover.png"/>
            <item><title>New</title><guid>rust-item-one</guid><link>https://example.org/one</link><pubDate>Mon, 28 Apr 2025 15:00:00 GMT</pubDate>
                <description><![CDATA[<p>First</p>]]></description><content:encoded><![CDATA[<p>More</p>]]></content:encoded>
                <dc:creator>Author</dc:creator><dc:date>2025-04-28T16:00:00Z</dc:date>
                <category>Libraries</category><itunes:category text="Technology"/><itunes:duration>01:02:03</itunes:duration>
                <enclosure url="https://example.org/ep.mp3" type="audio/mpeg" length="512"/>
            </item>
            <item><title>Second</title><link>https://example.org/two</link><pubDate>invalid</pubDate></item>
            <item><title>No link</title><pubDate>2025-04-01T12:00:00Z</pubDate></item>
          </channel>
        </rss>"#;
    let result = parse_feed(rss, ParseOptions::default()).expect("RSS feed");
    assert_eq!(result.feed.format, FeedFormat::Rss);
    assert_eq!(result.feed.title, "Rust & friends");
    assert_eq!(
        result.feed.feed_url.as_deref(),
        Some("https://example.org/feed")
    );
    assert_eq!(
        result.feed.image_url.as_deref(),
        Some("https://example.org/cover.png")
    );
    assert_eq!(result.feed.author.as_deref(), Some("Rust team"));
    assert_eq!(
        result.feed.updated_at.as_deref(),
        Some("2025-04-28T15:00:00.000Z")
    );
    assert_eq!(
        result
            .items
            .iter()
            .map(|item| item.title.as_str())
            .collect::<Vec<_>>(),
        ["New", "Second", "No link"]
    );
    let first = &result.items[0];
    assert_eq!(first.id, "rust-item-one");
    assert_eq!(
        first.updated_at.as_deref(),
        Some("2025-04-28T16:00:00.000Z")
    );
    assert_eq!(first.categories, ["Libraries", "Technology"]);
    assert_eq!(first.author.as_deref(), Some("Author"));
    assert_eq!(first.content.as_deref(), Some("<p>More</p>"));
    assert_eq!(first.enclosures[0].duration_seconds, Some(3723.0));
    assert_eq!(first.enclosures[0].length, Some(512.0));
    assert_eq!(result.items[1].id, "https://example.org/two");
    assert!(result.items[1].published_at.is_none());
    assert_eq!(
        result.items[2].id,
        synthesize_item_id("No link", Some("2025-04-01T12:00:00.000Z"))
    );

    let atom = r#"<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en-GB">
          <title>Atom feed</title><subtitle>Entries</subtitle><updated>2026-01-01T12:00:00Z</updated>
          <link rel="self" href="https://example.org/atom"/><link href="https://example.org/"/>
          <author><name>Rust contributor</name></author><logo>https://example.org/logo.png</logo>
          <entry><title>One</title><id>urn:rust:1</id><link rel="alternate" href="https://example.org/one"/>
            <published>2025-12-31T10:00:00Z</published><author><email>rust@example.org</email></author>
            <link rel="enclosure" href="https://example.org/song" type="audio/mpeg" length="-5" title="Audio"/>
            <category term="Notes"/><category label="QA"/><summary type="html">&lt;p&gt;Fine&lt;/p&gt;</summary>
          </entry>
        </feed>"#;
    let result = parse_feed(atom, ParseOptions::default()).expect("Atom feed");
    assert_eq!(result.feed.format, FeedFormat::Atom);
    assert_eq!(result.feed.language.as_deref(), Some("en-GB"));
    assert_eq!(result.feed.link.as_deref(), Some("https://example.org/"));
    assert_eq!(result.feed.author.as_deref(), Some("Rust contributor"));
    assert_eq!(result.items[0].id, "urn:rust:1");
    assert_eq!(result.items[0].categories, ["Notes", "QA"]);
    assert_eq!(result.items[0].summary.as_deref(), Some("<p>Fine</p>"));
    assert_eq!(result.items[0].author.as_deref(), Some("rust@example.org"));
    assert_eq!(result.items[0].enclosures[0].length, None);
    assert_eq!(
        result.items[0].enclosures[0].title.as_deref(),
        Some("Audio")
    );
}

#[test]
fn rdf_and_json_normalize_authors_and_tags_and_strip_unsafe_html_by_default() {
    let rdf = r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel rdf:about="https://example.org"><title>RDF docs</title><dc:language>en</dc:language><link>https://example.org</link><dc:creator>Maintainer</dc:creator></channel>
        <item><title>Item</title><link>https://example.org/item</link><dc:subject>Releases</dc:subject><dc:date>2026-01-06</dc:date></item>
      </rdf:RDF>"#;
    let parsed = parse_feed(rdf, ParseOptions::default()).expect("RDF");
    assert_eq!(parsed.feed.format, FeedFormat::Rdf);
    assert_eq!(parsed.feed.author.as_deref(), Some("Maintainer"));
    assert_eq!(parsed.items[0].id, "https://example.org/item");
    assert_eq!(parsed.items[0].categories, ["Releases"]);
    assert_eq!(
        parsed.items[0].published_at.as_deref(),
        Some("2026-01-06T00:00:00.000Z")
    );

    let json = serde_json::json!({"version":"https://jsonfeed.org/version/1.1","title":"JSON entries","authors":[{"name":"Rust writer"}],"items":[null,42,{"title":" Posted ","external_url":"https://example.org/posted","summary":"<p>Good</p><script>placeholder</script>","content_html":"<strong>Text</strong>","author":{"url":"https://example.org/author"},"tags":["tech", "", 1],"attachments":[{"url":"https://example.org/media","mime_type":"audio/mpeg","duration_in_seconds":41.5,"size_in_bytes":200,"title":"Audio"}]}]}).to_string();
    let parsed = parse_feed(&json, ParseOptions::default()).expect("JSON Feed");
    assert_eq!(parsed.feed.format, FeedFormat::JsonFeed);
    assert_eq!(parsed.feed.author.as_deref(), Some("Rust writer"));
    assert_eq!(parsed.items.len(), 1);
    let item = &parsed.items[0];
    assert_eq!(item.id, "https://example.org/posted");
    assert_eq!(item.title, "Posted");
    assert_eq!(item.summary.as_deref(), Some("<p>Good</p>"));
    assert_eq!(item.content.as_deref(), Some("<strong>Text</strong>"));
    assert_eq!(item.categories, ["tech"]);
    assert_eq!(item.enclosures[0].duration_seconds, Some(41.5));
    assert_eq!(item.enclosures[0].length, Some(200.0));
    let explicit = ParseOptions {
        format: Some(FeedFormat::JsonFeed),
        sanitize_html: false,
        ..ParseOptions::default()
    };
    let unsanitized = parse_feed(&json, explicit).expect("explicit opt-out");
    assert!(
        unsanitized.items[0]
            .summary
            .as_deref()
            .expect("summary")
            .contains("<script>")
    );
}

#[test]
fn feed_metadata_uses_source_whitespace_and_numeric_coercion() {
    let rss = r#"<rss><channel><title>&#xFEFF;Rust feed&#xFEFF;</title><item>
        <title>Release</title><enclosure url="https://example.org/media" length="0x100" />
      </item></channel></rss>"#;
    let parsed = parse_feed(rss, ParseOptions::default()).unwrap();
    assert_eq!(parsed.feed.title, "Rust feed");
    assert_eq!(parsed.items[0].enclosures[0].length, Some(256.0));

    let atom = r#"<feed xmlns="http://www.w3.org/2005/Atom"><entry>
        <title>Release</title><link rel="enclosure" href="https://example.org/media" length="0b100" />
      </entry></feed>"#;
    let parsed = parse_feed(atom, ParseOptions::default()).unwrap();
    assert_eq!(parsed.items[0].enclosures[0].length, Some(4.0));

    let json = serde_json::json!({
        "title": "\u{FEFF}Unmodified feed name",
        "items": [{"id":"\u{FEFF}rust-entry\u{FEFF}","title":"\u{0085}Rust title\u{0085}"}],
    });
    let parsed = parse_feed(&json.to_string(), ParseOptions::default()).unwrap();
    assert_eq!(parsed.feed.title, "\u{FEFF}Unmodified feed name");
    assert_eq!(parsed.items[0].title, "\u{0085}Rust title\u{0085}");
    assert_eq!(parsed.items[0].id, "rust-entry");
}

#[test]
fn format_detection_and_parser_errors_are_typed() {
    assert_eq!(
        detect_feed_format("42", Some("application/feed+json")),
        Some(FeedFormat::JsonFeed)
    );
    assert_eq!(
        detect_feed_format("\u{feff}<rss>", None),
        Some(FeedFormat::Rss)
    );
    assert_eq!(
        detect_feed_format(&format!("{}<rss>", "📰".repeat(1022)), None),
        Some(FeedFormat::Rss)
    );
    assert_eq!(
        detect_feed_format(&format!("{}<rss>", "📰".repeat(1023)), None),
        None
    );
    assert_eq!(
        parse_feed("\u{feff}", ParseOptions::default())
            .unwrap_err()
            .to_string(),
        "Feed body is empty"
    );
    assert_eq!(
        parse_feed("unstructured content", ParseOptions::default())
            .unwrap_err()
            .to_string(),
        "Unable to detect feed format — pass options.format to override"
    );
    assert_eq!(
        parse_feed("<rss><channel></rss>", ParseOptions::default())
            .expect_err("malformed XML")
            .format,
        Some(FeedFormat::Rss)
    );
    assert_eq!(
        parse_feed("{invalid", ParseOptions::default())
            .expect_err("malformed JSON")
            .format,
        Some(FeedFormat::JsonFeed)
    );
    assert_eq!(parse_itunes_duration(Some("02:17")), Some(137.0));
    assert_eq!(parse_itunes_duration(Some("367")), Some(367.0));
    assert_eq!(parse_itunes_duration(Some("1:")), Some(60.0));
    assert_eq!(parse_itunes_duration(Some("01:0x10: ")), Some(4560.0));
    assert!(parse_itunes_duration(Some("3:bad")).is_none());
    assert_eq!(
        sanitize_html(Some("Plain text")).as_deref(),
        Some("Plain text")
    );
    assert!(sanitize_html(None).is_none());
}
