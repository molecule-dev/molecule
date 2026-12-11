use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
};

use chrono::{Local, SecondsFormat, TimeDelta, TimeZone};
use molecule_api::bond::Registry;
use molecule_api::content::{
    CONTENT, CONTENT_VALIDATION, ContentProvider, ContentReadOptions, ContentSource,
};
use molecule_api_content_markdown::{
    Markdown, MarkdownConfig, SlugSource, content_error, parse_front_matter, split_front_matter,
    valid_slug,
};
use serde_json::json;
use uuid::Uuid;

const POST: &str = "---\ntitle: Hello\ndate: 2026-09-07\ndescription: The first post.\ntags: [intro]\n---\n\nThe body.\n\nMore body.\n";

#[test]
fn content_records_and_validation_errors_match_the_public_markdown_contract() {
    let registry = Registry::default();
    assert!(registry.require(CONTENT).is_err());
    registry.bond(CONTENT, Arc::new(Markdown::default()));
    let provider = registry.require(CONTENT).expect("registered provider");
    assert_eq!(provider.name(), "markdown");
    let options = ContentReadOptions::default();
    let record = provider
        .parse(
            ContentSource {
                source: POST,
                path: "/posts/Hello-World.md",
            },
            &options,
        )
        .expect("parsed post");
    assert_eq!(
        serde_json::to_value(record).expect("serialized record"),
        json!({
            "slug":"hello-world","path":"/posts/Hello-World.md",
            "frontMatter":{"title":"Hello","date":"2026-09-07","description":"The first post.","tags":["intro"]},
            "body":"The body.\n\nMore body.\n","draft":false,
            "date":"2026-09-07T00:00:00.000Z","title":"Hello"
        })
    );
    let plain = provider
        .parse(
            ContentSource {
                source: "# Heading\r\n",
                path: "/posts/Plain.md",
            },
            &options,
        )
        .expect("plain body");
    assert!(plain.front_matter.is_empty());
    assert_eq!(plain.body, "# Heading\r\n");
    assert!(plain.date.is_none());
    assert!(plain.title.is_none());

    let source = "\u{feff}---\r\nslug: custom-slug\r\nhidden: true\r\npublished: 2026-09-07T03:00:00+03:00\r\n---\r\n\r\nbody";
    let draft = Markdown::new(MarkdownConfig {
        slug_from: SlugSource::Filename,
        draft_field: "hidden".to_owned(),
        date_field: "published".to_owned(),
        ..MarkdownConfig::default()
    });
    let draft = draft
        .parse(
            ContentSource {
                source,
                path: "/posts/File-Name.md",
            },
            &options,
        )
        .expect("metadata overrides");
    assert_eq!(draft.slug, "file-name");
    assert_eq!(draft.body, "body");
    assert_eq!(draft.date.as_deref(), Some("2026-09-07T00:00:00.000Z"));
    assert!(draft.draft);
    assert!(valid_slug("abc-1"));
    assert!(!valid_slug("Abc"));
    assert!(!valid_slug("-abc"));
    assert_eq!(
        split_front_matter("---\na: 1\n---\n\nbody", "/x.md")
            .expect("split")
            .body_line,
        5
    );
    assert_eq!(
        parse_front_matter("a: [1, 2]\nb: text", "/x.md").expect("mapping")["a"],
        json!([1, 2])
    );
    assert!(
        parse_front_matter("  ", "/x.md")
            .expect("empty mapping")
            .is_empty()
    );

    for (source, reason, line) in [
        (
            "---\ntitle: x\nno end",
            "opened with --- but never closed",
            Some(1),
        ),
        (
            "---\n- a\n- b\n---\nbody",
            "must be a YAML mapping",
            Some(2),
        ),
        ("---\nslug: -leading\n---\nbody", "is not lowercase", None),
        ("---\nslug: 123\n---\nbody", "slug must be a string", None),
        (
            "---\ndraft: yes please\n---\nbody",
            "draft must be true or false",
            None,
        ),
        (
            "---\ndate: not a date\n---\nbody",
            "date is not a date",
            None,
        ),
    ] {
        let error = provider
            .parse(
                ContentSource {
                    source,
                    path: "/posts/invalid.md",
                },
                &options,
            )
            .expect_err("invalid fields");
        assert_eq!(error.code(), CONTENT_VALIDATION);
        assert_eq!(error.path, "/posts/invalid.md");
        assert!(error.reason.contains(reason), "{}", error.reason);
        assert_eq!(error.line, line);
    }
    let yaml = parse_front_matter("title: x\ntags: [a, b", "/x.md").expect_err("malformed YAML");
    assert!(yaml.reason.contains("not valid YAML"));
    assert!(yaml.line.is_some());
    let duplicate_key =
        parse_front_matter("title: x\ntitle: y", "/x.md").expect_err("duplicate key");
    assert!(duplicate_key.reason.contains("not valid YAML"));
    let required = ContentReadOptions {
        required_fields: vec!["title".to_owned(), "description".to_owned()],
        ..ContentReadOptions::default()
    };
    for source in [
        "---\ntitle: x\n---\nbody",
        "---\ntitle: x\ndescription: '  '\n---\nbody",
    ] {
        let error = provider
            .parse(
                ContentSource {
                    source,
                    path: "/posts/required.md",
                },
                &required,
            )
            .expect_err("missing field");
        assert!(
            error
                .reason
                .contains("required front-matter field \"description\" is missing or empty")
        );
    }
}

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("rust-content-{}", Uuid::new_v4()));
        fs::create_dir(&path).expect("fixture directory");
        Self(path)
    }

    fn write(&self, name: &str, content: &str) {
        let target = self.0.join(name);
        fs::create_dir_all(target.parent().expect("fixture parent"))
            .expect("fixture parent directory");
        fs::write(target, content).expect("fixture file");
    }

    fn directory(&self) -> &str {
        self.0.to_str().expect("UTF-8 fixture path")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn front_matter_dates_follow_iso_precision_and_local_timestamp_rules() {
    let markdown = Markdown::default();
    let options = ContentReadOptions::default();
    let parse = |value: &str| {
        markdown.parse(
            ContentSource {
                source: &format!("---\ndate: {value}\n---\nRust content"),
                path: "/posts/rust-calendar.md",
            },
            &options,
        )
    };
    for (value, expected) in [
        ("2026", "2026-01-01T00:00:00.000Z"),
        ("'2026-12'", "2026-12-01T00:00:00.000Z"),
        ("'2026-12-22T22:00:00-02:00'", "2026-12-23T00:00:00.000Z"),
        ("'2026-06-31T09:30Z'", "2026-07-01T09:30:00.000Z"),
        ("'2026-06-31t09:30+0230'", "2026-07-01T07:00:00.000Z"),
        ("'2026-06-31T24:00:00.000z'", "2026-07-02T00:00:00.000Z"),
        (
            "'2026-06-31T09:30:01.999999999999Z'",
            "2026-07-01T09:30:01.999Z",
        ),
    ] {
        assert_eq!(parse(value).unwrap().date.as_deref(), Some(expected));
    }
    for (value, day, hour, minutes) in [("' 2026-12 '", 1, 0, 0), ("'2026-12-22T09:30'", 22, 9, 30)]
    {
        let expected = Local
            .with_ymd_and_hms(2026, 12, day, hour, minutes, 0)
            .earliest()
            .unwrap()
            .to_utc()
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        assert_eq!(parse(value).unwrap().date, Some(expected));
    }
    for (value, year, month, day, hour, minute) in [
        ("'2026/02/29'", 2026, 3, 1, 0, 0),
        ("'02/29/26'", 2026, 3, 1, 0, 0),
        ("'2026-3-7'", 2026, 3, 7, 0, 0),
        ("'2026.3.7'", 2026, 3, 7, 0, 0),
        ("'4/5'", 2001, 4, 5, 0, 0),
        ("'50-2-1'", 1950, 2, 1, 0, 0),
        ("'2026-03-07 09:30'", 2026, 3, 7, 9, 30),
    ] {
        let expected = Local
            .with_ymd_and_hms(year, month, day, hour, minute, 0)
            .earliest()
            .unwrap()
            .to_utc()
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        assert_eq!(parse(value).unwrap().date, Some(expected));
    }
    let spring_forward = Local
        .with_ymd_and_hms(2026, 3, 29, 3, 30, 0)
        .earliest()
        .map(|timestamp| timestamp.to_utc())
        .unwrap_or_else(|| {
            Local
                .with_ymd_and_hms(2026, 3, 28, 3, 30, 0)
                .earliest()
                .unwrap()
                .to_utc()
                + TimeDelta::days(1)
        });
    assert_eq!(
        parse("'2026-03-29T03:30'").unwrap().date,
        Some(spring_forward.to_rfc3339_opts(SecondsFormat::Millis, true))
    );
    assert!(
        parse("'2026-13'")
            .unwrap_err()
            .reason
            .contains("date is not a date")
    );
    assert!(parse("false").is_err());
    for invalid in [
        "'2026-06-31T24:00:00.0001Z'",
        "'2026-06-31T09:30:60Z'",
        "'2026-06-31T09:30:00+02:60'",
        "'2026-06-32T00:00Z'",
        "'26-2-1'",
        "'2026/02/32'",
    ] {
        assert!(parse(invalid).is_err(), "accepted invalid date {invalid}");
    }
}

#[test]
#[ignore = "requires the exact published Markdown content provider"]
fn front_matter_calendar_and_whitespace_match_the_published_provider() {
    let path = "/posts/rust-markdown.md";
    let sources = [
        " \u{feff}---\u{a0}\r\ntitle: Calendar\r\ndate: 2026-06-31\r\n\u{feff}---\r\n\r\nBody",
        "---\ntitle: \"\\uFEFF\"\n---\nBody",
        "---\ntitle: \"\\u0085\"\n---\nBody",
        "---\ntitle: Calendar\ndate: 2026-06-32\n---\nBody",
        "---\ntitle: Calendar\n\u{85}---\nBody",
        "---\ntitle: Calendar\ndate: 0\n---\nBody",
        "---\ntitle: Calendar\ndate: '012'\n---\nBody",
        "---\ntitle: Calendar\ndate: 49\n---\nBody",
        "---\ntitle: Calendar\ndate: '050'\n---\nBody",
        "---\ntitle: Calendar\ndate: '013'\n---\nBody",
        "---\ntitle: Calendar\ndate: '0001'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026-06-31T09:30Z'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026-06-31T09:30-0230'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026-06-31t09:30'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026-06-31T24:00:00.000z'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026-06-31T09:30:01.999999999999Z'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026-06-31T24:00:00.0001Z'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026-06-31T09:30:60Z'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026-06-31T09:30:00+24:00'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026-06-32T00:00Z'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026/02/29'\n---\nBody",
        "---\ntitle: Calendar\ndate: '02/29/26'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026-3-7'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026.3.7'\n---\nBody",
        "---\ntitle: Calendar\ndate: '4/5'\n---\nBody",
        "---\ntitle: Calendar\ndate: '50-2-1'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026-03-07 09:30'\n---\nBody",
        "---\ntitle: Calendar\ndate: '26-2-1'\n---\nBody",
        "---\ntitle: Calendar\ndate: '2026/02/32'\n---\nBody",
    ];
    let markdown = Markdown::default();
    let options = ContentReadOptions {
        required_fields: vec!["title".to_owned()],
        ..Default::default()
    };
    let native =
        sources.map(
            |source| match markdown.parse(ContentSource { source, path }, &options) {
                Ok(record) => json!({"record": record}),
                Err(error) => json!({"error": error}),
            },
        );
    assert_eq!(native[0]["record"]["date"], "2026-07-01T00:00:00.000Z");
    assert_eq!(native[1]["error"]["code"], CONTENT_VALIDATION);
    assert_eq!(native[2]["record"]["title"], "\u{85}");
    assert_eq!(native[3]["error"]["code"], CONTENT_VALIDATION);
    assert_eq!(native[4]["error"]["line"], 1);
    assert_eq!(native[9]["error"]["code"], CONTENT_VALIDATION);
    assert_eq!(native[10]["record"]["date"], "0001-01-01T00:00:00.000Z");

    let published = std::env::var_os("MOLECULE_TEST_MARKDOWN_JS_MODULE").unwrap();
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/markdown-calendar-reference.mjs");
    let mut command = Command::new("node");
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap());
    if let Some(timezone) = std::env::var_os("TZ") {
        command.env("TZ", timezone);
    }
    let mut child = command
        .arg(fixture)
        .arg(published)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&json!({"sources": sources, "path": path})).unwrap())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "published Markdown fixture failed");
    assert_eq!(
        native.as_slice(),
        serde_json::from_slice::<Vec<serde_json::Value>>(&output.stdout).unwrap()
    );
}

#[tokio::test]
#[ignore = "requires the exact published Markdown content provider"]
async fn directory_scan_matches_published_unicode_extensions_and_duplicate_paths() {
    let root = Fixture::new();
    let first = "rust-\u{10000}.ÄMD";
    let second = "rust-\u{e000}.ämd";
    let extensions = vec![".ÄMD".to_owned()];
    root.write(second, "---\nslug: rust-second\n---\nRust second");
    fs::write(
        root.0.join(first),
        b"---\nslug: rust-first\n---\nRust \xf0\x90\x80 content \xff",
    )
    .unwrap();
    let provider = Markdown::new(MarkdownConfig {
        extensions: extensions.clone(),
        ..MarkdownConfig::default()
    });
    let published = std::env::var_os("MOLECULE_TEST_MARKDOWN_JS_MODULE").unwrap();
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/markdown-calendar-reference.mjs");
    let reference = || {
        let output = Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(&fixture)
            .arg(&published)
            .arg(root.directory())
            .args(&extensions)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "published Markdown directory fixture failed"
        );
        serde_json::from_slice::<serde_json::Value>(&output.stdout).unwrap()
    };
    let options = ContentReadOptions::default();
    let records = provider
        .read_directory(root.directory(), &options)
        .await
        .unwrap();
    assert_eq!(
        records
            .iter()
            .map(|record| record.slug.as_str())
            .collect::<Vec<_>>(),
        ["rust-first", "rust-second"]
    );
    assert_eq!(records[0].body, "Rust \u{fffd} content \u{fffd}");
    assert_eq!(json!({"records": records}), reference());

    root.write(second, "---\nslug: rust-first\n---\nRust duplicate");
    let error = provider
        .read_directory(root.directory(), &options)
        .await
        .unwrap_err();
    assert!(error.path.ends_with(second));
    assert!(error.reason.ends_with(first));
    assert_eq!(json!({"error": error}), reference());
}

#[cfg(unix)]
#[tokio::test]
async fn markdown_directory_uses_regular_files_within_the_content_tree() {
    let root = Fixture::new();
    let outside = Fixture::new();
    root.write("rust-post.md", "Rust article");
    outside.write("rust-other.md", "Separate fixture");
    std::os::unix::fs::symlink(outside.0.join("rust-other.md"), root.0.join("rust-link.md"))
        .unwrap();
    std::os::unix::fs::symlink(&outside.0, root.0.join("rust-linked-directory")).unwrap();
    let records = Markdown::default()
        .read_directory(root.directory(), &ContentReadOptions::default())
        .await
        .unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].slug, "rust-post");
    assert_eq!(records[0].body, "Rust article");
}

#[tokio::test]
async fn directory_scan_is_sorted_recursive_and_fails_on_duplicate_or_malformed_content() {
    let root = Fixture::new();
    let provider = Markdown::default();
    let options = ContentReadOptions::default();
    root.write("old.md", "---\ntitle: Old\ndate: 2024-01-01\n---\nold");
    root.write("new.MD", "---\ntitle: New\ndate: 2026-09-07\n---\nnew");
    root.write(
        "nested/mid.markdown",
        "---\ntitle: Mid\ndate: 2025-06-01\n---\nmid",
    );
    root.write(
        "draft.md",
        "---\ntitle: Draft\ndate: 2026-12-31\ndraft: true\n---\ndraft",
    );
    root.write("notes.txt", "ignored");
    root.write("undated.md", "body");
    let records = provider
        .read_directory(root.directory(), &options)
        .await
        .expect("directory records");
    assert_eq!(
        records
            .iter()
            .map(|record| record.slug.as_str())
            .collect::<Vec<_>>(),
        ["new", "mid", "old", "undated"]
    );
    let all = provider
        .read_directory(
            root.directory(),
            &ContentReadOptions {
                include_drafts: true,
                ..options.clone()
            },
        )
        .await
        .expect("records with drafts");
    assert_eq!(all[0].slug, "draft");
    let flat = Markdown::new(MarkdownConfig {
        recursive: false,
        ..MarkdownConfig::default()
    });
    assert_eq!(
        flat.read_directory(root.directory(), &options)
            .await
            .expect("non-recursive records")
            .len(),
        3
    );

    root.write(
        "nested/priority.md",
        "---\nslug: draft\n---\nduplicate filtered draft",
    );
    let duplicate = provider
        .read_directory(root.directory(), &options)
        .await
        .expect_err("duplicate slug must fail even when draft is filtered");
    assert!(
        duplicate
            .reason
            .contains("slug \"draft\" is already used by")
    );
    root.write("a-malformed.md", "---\ntitle: unclosed\n");
    let malformed = provider
        .read_directory(root.directory(), &options)
        .await
        .expect_err("first error in deterministic path order");
    assert!(malformed.path.ends_with("a-malformed.md"));
    assert_eq!(malformed.line, Some(1));
    let missing = root.0.join("no-such-directory");
    let absent = provider
        .read_directory(missing.to_str().expect("path"), &options)
        .await
        .expect_err("missing directory");
    assert!(absent.reason.contains("content directory cannot be read"));
}

#[tokio::test]
async fn markdown_helpers_custom_extensions_non_directory_and_month_dates() {
    let err = content_error("/x.md", "because", Some(3));
    assert_eq!(err.code(), CONTENT_VALIDATION);
    assert_eq!(err.to_string(), "/x.md:3: because");
    assert_eq!(
        content_error("/x.md", "plain", None).to_string(),
        "/x.md: plain"
    );

    // Empty front matter parses as empty mapping.
    let empty_fm = Markdown::default()
        .parse(
            ContentSource {
                source: "---\n---\nBody",
                path: "/posts/empty-fm.md",
            },
            &ContentReadOptions::default(),
        )
        .unwrap();
    assert!(empty_fm.front_matter.is_empty());
    assert_eq!(empty_fm.body, "Body");

    // Null slug / null draft fail loudly just like TS.
    for (source, expected) in [
        ("---\nslug: null\n---\nbody", "slug must be a string"),
        ("---\ndraft: null\n---\nbody", "draft must be true or false"),
    ] {
        let err = Markdown::default()
            .parse(
                ContentSource {
                    source,
                    path: "/posts/nulls.md",
                },
                &ContentReadOptions::default(),
            )
            .unwrap_err();
        assert!(err.reason.contains(expected), "{}", err.reason);
    }

    // English month-name dates parse as local midnight matching JS Date.
    for value in ["'Sep 7, 2026'", "'September 7, 2026'", "'7 Sep 2026'"] {
        let record = Markdown::default()
            .parse(
                ContentSource {
                    source: &format!("---\ndate: {value}\n---\nbody"),
                    path: "/posts/month.md",
                },
                &ContentReadOptions::default(),
            )
            .unwrap();
        let expected = Local
            .with_ymd_and_hms(2026, 9, 7, 0, 0, 0)
            .earliest()
            .unwrap()
            .to_utc()
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        assert_eq!(record.date, Some(expected));
    }

    // read_directory rejects a regular file path, supports custom extensions + filename slugs + tie-break by slug.
    let root = Fixture::new();
    root.write("b-post.mdx", "---\nslug: ignored\ndate: 2026-09-07\n---\nb");
    root.write("a-post.mdx", "---\nslug: ignored\ndate: 2026-09-07\n---\na");
    let file_path = root.0.join("a-post.mdx");
    let not_dir = Markdown::default()
        .read_directory(file_path.to_str().unwrap(), &ContentReadOptions::default())
        .await
        .unwrap_err();
    assert!(not_dir.reason.contains("content path is not a directory"));

    let custom = Markdown::new(MarkdownConfig {
        extensions: vec![".MDX".to_owned()],
        slug_from: SlugSource::Filename,
        ..MarkdownConfig::default()
    });
    let records = custom
        .read_directory(root.directory(), &ContentReadOptions::default())
        .await
        .unwrap();
    assert_eq!(
        records.iter().map(|r| r.slug.as_str()).collect::<Vec<_>>(),
        ["a-post", "b-post"]
    );
}
