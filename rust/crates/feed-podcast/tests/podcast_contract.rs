use chrono::{TimeZone, Utc};
use http::{StatusCode, header};
use molecule_api_feed_podcast::{
    HandlerError, Options, Podcast, PodcastError, PodcastFeedHandler, format_itunes_duration,
    format_rfc822, serialize_podcast,
};
use serde::Deserialize;

#[derive(Deserialize)]
struct Fixture {
    input: Podcast,
    expected: String,
    strict: String,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!("fixtures/upstream-podcast.json"))
        .expect("TypeScript upstream artifact")
}

#[test]
fn podcast_serialization_matches_typescript_for_itunes_and_podcast_index() {
    let Fixture {
        input,
        expected,
        strict,
    } = fixture();
    assert_eq!(
        serialize_podcast(&input, &Options::default()).expect("podcast feed"),
        expected
    );
    let options = Options {
        include_podcast_namespace: false,
        build_date: Some(
            Utc.with_ymd_and_hms(2026, 12, 8, 13, 8, 7)
                .single()
                .expect("fixture date"),
        ),
    };
    let output = serialize_podcast(&input, &options).expect("strict iTunes feed");
    assert_eq!(output, strict);
    assert!(!output.contains("<podcast:transcript"));
    assert_eq!(format_itunes_duration(64.9).expect("minutes"), "01:04");
    assert_eq!(format_itunes_duration(3661.2).expect("hours"), "01:01:01");
    assert_eq!(
        format_itunes_duration(-1.0),
        Err(PodcastError::InvalidDuration)
    );
    assert_eq!(
        format_itunes_duration(f64::NAN),
        Err(PodcastError::InvalidDuration)
    );
    assert_eq!(
        format_rfc822("2026-12-07T13:08:07Z").expect("podcast date"),
        "Mon, 07 Dec 2026 13:08:07 GMT"
    );
    assert_eq!(format_rfc822("invalid"), Err(PodcastError::InvalidDate));
}

#[tokio::test]
async fn podcast_http_handler_distinguishes_missing_load_failures_and_serialization_failures() {
    let handler = PodcastFeedHandler::new(
        |id: &str| {
            let resolved = match id {
                "rust-present" => Ok(Some(fixture().input)),
                "rust-invalid" => {
                    let mut input = fixture().input;
                    input.last_build_date = Some("bad date".to_owned());
                    Ok(Some(input))
                }
                "rust-failure" => Err(std::io::Error::other("fixture loader unavailable")),
                _ => Ok(None),
            };
            std::future::ready(resolved)
        },
        Options::default(),
    );
    let success = handler.handle("rust-present").await.expect("ready podcast");
    assert_eq!(success.status(), StatusCode::OK);
    assert_eq!(
        success.headers()[header::CONTENT_TYPE],
        "application/rss+xml; charset=utf-8"
    );
    assert_eq!(success.body(), &fixture().expected);
    let missing = handler.handle("missing").await.expect("clean not-found");
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        missing.headers()[header::CONTENT_TYPE],
        "text/plain; charset=utf-8"
    );
    assert_eq!(missing.body(), "Podcast not found");
    assert!(matches!(
        handler.handle("rust-failure").await,
        Err(HandlerError::Load(_))
    ));
    assert!(matches!(
        handler.handle("rust-invalid").await,
        Err(HandlerError::Serialize(PodcastError::InvalidDate))
    ));
}
