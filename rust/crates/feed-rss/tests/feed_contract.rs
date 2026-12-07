use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use http::{StatusCode, header};
use molecule_api_feed_rss::{
    Feed, FeedError, FeedHandler, FeedHandlerOptions, Format, XmlOptions, escape_attr, escape_url,
    escape_xml, indent, looks_like_http_url, serialize_atom, serialize_feed, serialize_json_feed,
    serialize_rss, to_duration, to_iso, to_rfc822, wrap_cdata,
};
use serde::Deserialize;

#[derive(Deserialize)]
struct Fixture {
    input: Feed,
    expected: BTreeMap<String, String>,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!("fixtures/upstream-formats.json"))
        .expect("TypeScript upstream artifact")
}

#[test]
fn all_feed_formats_match_typescript_with_and_without_pretty_printing() {
    let Fixture { input, expected } = fixture();
    for (format, key) in [
        (Format::Rss, "rss"),
        (Format::Atom, "atom"),
        (Format::JsonFeed, "json"),
    ] {
        assert_eq!(
            serialize_feed(&input, format).expect("formatted feed"),
            expected[key]
        );
    }
    let compact = XmlOptions {
        pretty: false,
        ..XmlOptions::default()
    };
    assert_eq!(
        serialize_rss(&input, &compact).expect("compact RSS"),
        expected["rssCompact"]
    );
    assert_eq!(
        serialize_atom(&input, &compact).expect("compact Atom"),
        expected["atomCompact"]
    );
    assert_eq!(
        serialize_json_feed(&input, true).expect("pretty JSON Feed"),
        expected["jsonPretty"]
    );
    let mut invalid = input.clone();
    invalid.description.clear();
    let error = serialize_feed(&invalid, Format::Rss).expect_err("RSS description required");
    assert_eq!(error.format, Some(Format::Rss));
    assert!(error.message.contains("feed.description"));
    assert!(serialize_feed(&invalid, Format::Atom).is_ok());
    invalid.items[0].id.clear();
    assert_eq!(
        serialize_feed(&invalid, Format::JsonFeed)
            .expect_err("required id")
            .message,
        "feed.items[0].id is required"
    );
}

#[test]
fn feed_helpers_handle_dates_durations_url_schemes_and_xml_boundaries() {
    assert_eq!(
        escape_xml(Some("a < b & \"q\" 's'\u{0}")),
        "a &lt; b &amp; &quot;q&quot; &apos;s&apos;"
    );
    assert_eq!(escape_attr(None), "");
    assert_eq!(
        escape_url(Some("HttPS://example.org/?x=1&y=2")),
        "HttPS://example.org/?x=1&amp;y=2"
    );
    for denied in [
        "javascript:example",
        "jav\tascript:example",
        "data:text/plain,example",
        "VbScript:example",
    ] {
        assert_eq!(escape_url(Some(denied)), "about:blank");
    }
    assert_eq!(
        wrap_cdata(Some("a]]>b\u{1}")),
        "<![CDATA[a]]]]><![CDATA[>b]]>"
    );
    assert_eq!(wrap_cdata(None), "<![CDATA[]]>");
    assert_eq!(indent("line 1\n\nline 2", 2), "  line 1\n\n  line 2");
    assert_eq!(
        to_iso(Some("2026-08-31T14:15:01.43-04:00")).as_deref(),
        Some("2026-08-31T18:15:01.430Z")
    );
    assert_eq!(
        to_rfc822(Some("2026-08-31")).as_deref(),
        Some("Mon, 31 Aug 2026 00:00:00 GMT")
    );
    assert!(to_iso(Some("invalid date")).is_none());
    assert_eq!(to_duration(Some(3671.9)).as_deref(), Some("01:01:11"));
    assert!(to_duration(Some(f64::NAN)).is_none());
    assert!(looks_like_http_url(Some(" HTTPS://site.example ")));
    assert!(!looks_like_http_url(Some("//site.example")));
}

#[tokio::test]
async fn feed_handler_maps_extensions_reuses_etags_and_reports_temporary_unavailability() {
    let Fixture { input, expected } = fixture();
    let loads = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&loads);
    let handler = FeedHandler::new(
        move || {
            counter.fetch_add(1, Ordering::SeqCst);
            let input = input.clone();
            async move { Ok(input) }
        },
        FeedHandlerOptions {
            extensions: BTreeMap::from([("xml".to_owned(), Format::Rss)]),
            ..FeedHandlerOptions::default()
        },
    );
    let (first, second) = tokio::join!(handler.handle("RSS", None), handler.handle("xml", None));
    assert_eq!(first.status(), StatusCode::OK);
    assert_eq!(first.body(), &expected["rss"]);
    assert_eq!(
        first.headers()[header::CONTENT_TYPE],
        Format::Rss.content_type()
    );
    assert_eq!(first.headers()[header::CACHE_CONTROL], "public, max-age=60");
    assert_eq!(first.headers()[header::ETAG], expected["etag"]);
    assert_eq!(first.body(), second.body());
    assert_eq!(loads.load(Ordering::SeqCst), 1);
    let unchanged = handler.handle("rss", Some(&expected["etag"])).await;
    assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
    assert!(unchanged.body().is_empty());
    assert_eq!(unchanged.headers().len(), 1);
    assert_eq!(loads.load(Ordering::SeqCst), 1);
    assert_eq!(
        handler.handle("rss", Some("other")).await.status(),
        StatusCode::OK
    );
    assert_eq!(
        handler.handle("aep", None).await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(handler.handle("atom", None).await.body(), &expected["atom"]);
    assert_eq!(loads.load(Ordering::SeqCst), 2);

    let reports = Arc::new(AtomicUsize::new(0));
    let errors = Arc::clone(&reports);
    let available = Arc::new(AtomicUsize::new(0));
    let requests = Arc::clone(&available);
    let no_cache = FeedHandler::new(
        move || {
            let number = requests.fetch_add(1, Ordering::SeqCst);
            async move {
                if number == 0 {
                    return Err(FeedError::new("fixture unavailable", None));
                }
                Ok(fixture().input)
            }
        },
        FeedHandlerOptions {
            cache_ttl: Duration::ZERO,
            on_error: Some(Arc::new(move |error| {
                assert_eq!(error.message, "fixture unavailable");
                errors.fetch_add(1, Ordering::SeqCst);
            })),
            ..FeedHandlerOptions::default()
        },
    );
    let failure = no_cache.handle("json", None).await;
    assert_eq!(failure.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(failure.body().is_empty());
    assert_eq!(reports.load(Ordering::SeqCst), 1);
    let available_again = no_cache.handle("json", None).await;
    assert_eq!(available_again.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(no_cache.handle("json", None).await.status(), StatusCode::OK);
    assert_eq!(available.load(Ordering::SeqCst), 3);
}
