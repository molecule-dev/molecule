use std::sync::Arc;

use chrono::{TimeZone, Utc};
use molecule_api::bond::{Configure, Registry};
use molecule_api::sitemap::{
    AtomAuthor, AtomEntry, AtomFeed, ChangeFrequency, FeedDate, RssFeed, RssItem, SitemapAlternate,
    SitemapClient, SitemapImage, SitemapProvider, SitemapUrl,
};
use molecule_api_utilities::sitemap_xml::{
    XmlSitemap, XmlSitemapConfig, escape_xml, join_lines, to_rfc822, xml_element, xml_self_closing,
};
use serde_json::{Value, json};

#[tokio::test]
async fn xml_sitemaps_indexes_rss_and_atom_match_typescript_bytes() {
    let expected: Value = serde_json::from_str(include_str!("fixtures/sitemap-xml-upstream.json"))
        .expect("upstream fixture");
    let url = SitemapUrl {
        loc: "https://example.org/?name=A&B=2".to_owned(),
        lastmod: Some(FeedDate::Timestamp(
            Utc.with_ymd_and_hms(2026, 3, 28, 12, 0, 0)
                .single()
                .expect("fixture date"),
        )),
        changefreq: Some(ChangeFrequency::Daily),
        priority: Some(0.0),
        alternates: vec![SitemapAlternate {
            hreflang: "en-US".to_owned(),
            href: "https://example.org/en?q=\"hello\"".to_owned(),
        }],
        images: vec![SitemapImage {
            loc: "https://example.org/image.png".to_owned(),
            caption: Some("One < two".to_owned()),
            title: Some("Reader's view".to_owned()),
        }],
    };
    let rss = RssFeed {
        title: "Reads & reviews".to_owned(),
        description: "<b>Daily news</b>".to_owned(),
        link: "https://example.org".to_owned(),
        language: Some("en-US".to_owned()),
        items: vec![RssItem {
            title: "New article".to_owned(),
            description: "A & B".to_owned(),
            link: "https://example.org/article".to_owned(),
            pub_date: Some(FeedDate::Iso("2026-03-28T08:30:01-04:00".to_owned())),
            author: Some("author@example.org".to_owned()),
            categories: vec!["news".to_owned(), "R&D".to_owned()],
            ..RssItem::default()
        }],
    };
    let atom = AtomFeed {
        title: "Updates".to_owned(),
        subtitle: Some("<latest>".to_owned()),
        link: "https://example.org/blog".to_owned(),
        id: "urn:rust:fixture".to_owned(),
        updated: Some(FeedDate::Iso("2026-03-28".to_owned())),
        author: Some(AtomAuthor {
            name: "Molecule".to_owned(),
            uri: Some("https://example.org".to_owned()),
            ..AtomAuthor::default()
        }),
        entries: vec![AtomEntry {
            title: "Entry".to_owned(),
            link: "https://example.org/?a=1&b=2".to_owned(),
            summary: Some("A & B".to_owned()),
            content: Some("<strong>Hello</strong>".to_owned()),
            author: Some(AtomAuthor {
                name: "A B".to_owned(),
                email: Some("a@example.org".to_owned()),
                ..AtomAuthor::default()
            }),
            categories: vec!["news".to_owned(), "&tech".to_owned()],
            ..AtomEntry::default()
        }],
    };
    let indexes = [
        "https://example.org/a.xml".to_owned(),
        "https://example.org/b.xml?format=1&v=2".to_owned(),
    ];
    for pretty in [false, true] {
        let registry = Registry::default();
        let client = SitemapClient::new(&registry);
        client
            .set_provider(Arc::new(XmlSitemap::new(XmlSitemapConfig {
                pretty,
                xsl_url: Some("/sitemap.xsl?a=1&b=2".to_owned()),
            })))
            .unwrap();
        client.add_url(url.clone()).unwrap();
        let actual = json!({
            "sitemap":client.generate().await.unwrap(), "empty":client.generate().await.unwrap(),
            "index":client.generate_index(&indexes).await.unwrap(),
            "rss":client.rss(&rss).await.unwrap(), "atom":client.atom(&atom).await.unwrap()
        });
        assert_eq!(actual, expected[pretty.to_string()]);
    }
}

#[tokio::test]
async fn sitemap_clients_report_unwired_providers_and_keep_application_state_separate() {
    let registry = Registry::default();
    let client = SitemapClient::new(&registry);
    let other_registry = Registry::default();
    let other = SitemapClient::new(&other_registry);
    assert!(!client.has_provider());
    assert_eq!(registry.validate_bonds().unwrap_err().missing, ["sitemap"]);
    let failures = [
        client.provider().err().unwrap(),
        client.add_url(SitemapUrl::default()).unwrap_err(),
        client.generate().await.unwrap_err(),
        client.generate_index(&[]).await.unwrap_err(),
        client.rss(&RssFeed::default()).await.unwrap_err(),
        client.atom(&AtomFeed::default()).await.unwrap_err(),
    ];
    for failure in failures {
        assert_eq!(
            failure.to_string(),
            "Sitemap provider not configured. Bond one first using bond('sitemap', provider)."
        );
    }

    let provider: Arc<dyn SitemapProvider> = Arc::new(XmlSitemap::new(XmlSitemapConfig::default()));
    client.set_provider(provider.clone()).unwrap();
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &provider));
    assert!(client.has_provider());
    assert!(!other.has_provider());
    assert!(registry.validate_bonds().is_ok());
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(client.set_provider(provider).is_err());
}

#[test]
fn xml_helpers_escape_data_and_validate_element_and_attribute_names() {
    assert_eq!(
        join_lines(["start", "", "end"], "  ", 2),
        "    start\n    end"
    );
    assert_eq!(xml_self_closing("empty", &[]), "<empty />");
    assert_eq!(escape_xml("x<&\"' >\u{0}"), "x&lt;&amp;&quot;&apos; &gt;�");
    assert_eq!(xml_element("link", None, &[]), "");
    assert_eq!(
        xml_element("link", Some("bad"), &[("href\" injected", "1")]),
        ""
    );
    assert_eq!(
        xml_self_closing("xhtml:link", &[("href", "before&after")]),
        "<xhtml:link href=\"before&amp;after\"/>"
    );
    assert_eq!(
        to_rfc822(&FeedDate::Iso("2026-03-28".to_owned())),
        "Sat, 28 Mar 2026 00:00:00 GMT"
    );
    assert_eq!(
        to_rfc822(&FeedDate::Iso("not a date".to_owned())),
        "Invalid Date"
    );
}
