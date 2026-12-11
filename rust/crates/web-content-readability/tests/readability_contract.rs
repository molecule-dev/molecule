use std::{
    fmt::Write,
    io::Write as _,
    net::SocketAddr,
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};

use axum::{
    Router,
    http::{HeaderMap, StatusCode, header},
    response::{Html as HtmlResponse, IntoResponse, Redirect},
    routing::get,
};
use molecule_api::{
    http::HttpError,
    web_content::{Format, Html, MAX_CONTENT_CHARS, MAX_LINKS, Mode, Options, WebContentProvider},
};
use molecule_api_web_content_readability::{
    Config, DEFAULT_USER_AGENT, NetworkPolicy, Readability,
};

const ARTICLE: &str = r#"<!doctype html><html>
<head><title>Rust field notes</title><meta name="description" content=" An article fixture "></head>
<body><nav><a href="/catalog">Catalog</a></nav>
<article><h1>Rust field notes</h1>
<p>Rust application developers use the type system to encode where data belongs
and which operations can change it. This example article provides enough prose
to exercise the reader's scoring logic and render a useful paragraph.</p>
<p>Read the <a href="./guide"> Rust guide </a> for more examples.</p>
<a href="./guide">Duplicate link</a><a href="mailto:rust@example.test">Email</a>
<pre><code>let rust = true;</code></pre>
</article><script>rustScriptSentinel()</script></body></html>"#;

const WHITESPACE: &str = "<title>\u{feff} Rust fixtures \u{feff}</title>\
<meta name=\"description\" content=\"\u{feff} Rust description \u{feff}\">\
<a href=\"/rust-bom\">\u{feff}Rust\t guide\u{feff}</a>\
<a href=\"/rust-nel\">\u{0085}Rust next line\u{0085}</a>";

#[tokio::test]
async fn readability_uses_javascript_whitespace_at_metadata_and_link_boundaries() {
    let summary = whitespace_metadata(&Readability::new(Config::default()).unwrap()).await;
    assert_eq!(summary["description"], "Rust description");
    assert_eq!(summary["links"][0]["text"], "Rust guide");
    assert_eq!(
        summary["links"][1]["text"],
        "\u{0085}Rust next line\u{0085}"
    );
}

#[tokio::test]
#[ignore = "requires installing the exact published Readability provider"]
async fn readability_matches_published_metadata_and_link_whitespace() {
    let module = std::env::var_os("MOLECULE_TEST_READABILITY_JS_MODULE")
        .expect("set the installed published Readability module path");
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/readability-reference.mjs");
    let mut child = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .arg(script)
        .arg(module)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(WHITESPACE.as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "published Readability metadata fixture failed"
    );
    let published: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let native = whitespace_metadata(&Readability::new(Config::default()).unwrap()).await;
    assert_eq!(published, native);
}

async fn whitespace_metadata(reader: &Readability) -> serde_json::Value {
    let summary = reader
        .extract(
            &Html {
                html: WHITESPACE.to_owned(),
                base_url: Some("https://rust-fixture.example.test/article".to_owned()),
            },
            Some(&Options {
                include_links: Some(true),
                format: Some(Format::Text),
                ..Options::default()
            }),
        )
        .await
        .unwrap();
    serde_json::json!({"description":summary.description,"links":summary.links})
}

#[tokio::test]
async fn readability_extracts_metadata_article_markdown_text_and_original_links() {
    let reader = Readability::new(Config::default()).unwrap();
    assert_eq!(reader.name(), "readability");
    let base_url = "https://read.example.test/rust/notes";
    let input = Html {
        html: ARTICLE.to_owned(),
        base_url: Some(base_url.to_owned()),
    };
    let options = Options {
        include_links: Some(true),
        ..Options::default()
    };
    let article = reader.extract(&input, Some(&options)).await.unwrap();
    assert_eq!(article.title.as_deref(), Some("Rust field notes"));
    assert_eq!(article.description.as_deref(), Some("An article fixture"));
    assert_eq!(article.url.as_deref(), Some(base_url));
    assert!(article.final_url.is_none() && article.status_code.is_none());
    assert_eq!(article.bytes, ARTICLE.len() as u64);
    assert_eq!(article.format, Format::Markdown);
    assert!(article.content.contains("Rust application developers"));
    assert!(article.content.contains("```"));
    assert!(!article.content.contains("rustScriptSentinel"));
    let links = article.links.unwrap();
    assert_eq!(links.len(), 2);
    assert_eq!(links[0].url, "https://read.example.test/catalog");
    assert_eq!(links[1].url, "https://read.example.test/rust/guide");
    assert_eq!(links[1].text, "Rust guide");

    let options = Options {
        format: Some(Format::Text),
        ..Options::default()
    };
    let text = reader.extract(&input, Some(&options)).await.unwrap();
    assert_eq!(text.format, Format::Text);
    assert!(text.content.contains("Rust application developers"));
    assert!(!text.content.contains("```"));
    assert!(text.links.is_none());
}

#[tokio::test]
async fn readability_limits_content_and_link_text_to_complete_unicode_characters() {
    let reader = Readability::new(Config::default()).unwrap();
    let options = Options {
        format: Some(Format::Text),
        include_links: Some(true),
        ..Options::default()
    };
    let mut html = format!("<p>{}🦀Rust</p>", "a".repeat(MAX_CONTENT_CHARS - 1));
    for n in 0..(MAX_LINKS + 5) {
        write!(
            html,
            r#"<a href="https://read.example.test/rust-{n}">{}🦀</a>"#,
            "b".repeat(199)
        )
        .unwrap();
    }
    let input = Html {
        html,
        base_url: None,
    };
    let article = reader.extract(&input, Some(&options)).await.unwrap();
    assert!(article.truncated);
    assert_eq!(
        article.content.encode_utf16().count(),
        MAX_CONTENT_CHARS - 1
    );
    assert!(article.url.is_none());
    let links = article.links.unwrap();
    assert_eq!(links.len(), MAX_LINKS);
    assert_eq!(links[0].text, "b".repeat(199));
}

#[tokio::test]
async fn readability_fetches_bounded_raw_responses_and_checks_each_destination() {
    let fixture = Fixture::new().await;
    let public = Readability::new(Config::default()).unwrap();
    assert_eq!(
        public
            .fetch(&fixture.url("/article"), None)
            .await
            .err()
            .unwrap()
            .kind,
        HttpError::Rejected(403)
    );

    let reader = fixture.provider(Duration::from_secs(3), 4096);
    let start = fixture.url("/redirect");
    let page = reader.fetch(&start, None).await.unwrap();
    assert_eq!(page.url.as_deref(), Some(start.as_str()));
    assert_eq!(page.final_url.unwrap(), fixture.url("/article"));
    assert_eq!(page.status_code, Some(200));
    assert_eq!(
        page.content_type.as_deref(),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(page.bytes, ARTICLE.len() as u64);
    let page = reader.fetch(&fixture.url("/missing"), None).await.unwrap();
    assert_eq!(page.status_code, Some(404));
    assert!(page.content.contains("Rust missing entry"));

    let options = Options {
        mode: Some(Mode::Browser),
        ..Options::default()
    };
    for (path, options, expected) in [
        ("/article", Some(&options), HttpError::InvalidRequest),
        ("/other-origin", None, HttpError::Rejected(403)),
        ("/oversize", None, HttpError::Rejected(413)),
        ("/loop", None, HttpError::InvalidResponse),
    ] {
        let failure = reader
            .fetch(&fixture.url(path), options)
            .await
            .err()
            .unwrap();
        assert_eq!(failure.kind, expected);
    }
    let short = fixture.provider(Duration::from_millis(100), 4096);
    let timeout = short
        .fetch(&fixture.url("/slow"), None)
        .await
        .err()
        .unwrap();
    assert_eq!(timeout.kind, HttpError::TimedOut);
}

struct Fixture {
    address: SocketAddr,
    task: tokio::task::JoinHandle<()>,
}

impl Fixture {
    async fn new() -> Self {
        let app = Router::new()
            .route("/article", get(article))
            .route(
                "/redirect",
                get(|| async { Redirect::temporary("/article") }),
            )
            .route(
                "/other-origin",
                get(|| async { Redirect::temporary("http://127.0.0.1:1/rust-refused") }),
            )
            .route("/loop", get(|| async { Redirect::temporary("/loop") }))
            .route(
                "/missing",
                get(|| async {
                    (
                        StatusCode::NOT_FOUND,
                        HtmlResponse("<h1>Rust missing entry</h1>"),
                    )
                }),
            )
            .route(
                "/oversize",
                get(|| async { HtmlResponse("x".repeat(4097)) }),
            )
            .route(
                "/slow",
                get(|| async {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    "Rust slow response"
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self { address, task }
    }

    fn url(&self, route: &str) -> String {
        format!("http://{}{route}", self.address)
    }

    fn provider(&self, timeout: Duration, max_fetch_bytes: usize) -> Readability {
        Readability::new(Config {
            timeout,
            max_fetch_bytes,
            network: NetworkPolicy::LoopbackOnly(self.address),
            ..Config::default()
        })
        .unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn article(headers: HeaderMap) -> impl IntoResponse {
    assert_eq!(headers[header::USER_AGENT], DEFAULT_USER_AGENT);
    assert!(
        headers[header::ACCEPT]
            .to_str()
            .unwrap()
            .starts_with("text/html,")
    );
    assert!(!headers.contains_key(header::ACCEPT_LANGUAGE));
    HtmlResponse(ARTICLE)
}

#[tokio::test]
async fn readability_extract_readable_tables_fallback_validation_and_private_opt_in() {
    use molecule_api_web_content_readability::{ExtractOptions, extract_readable};

    // Standalone extract_readable with GFM tables, strikethrough, resolved markdown links, JSON-LD title, and first <title>.
    let table_html = r#"<!doctype html><html><head>
        <title>Schedule</title>
        <script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"JSON-LD Schedule"}</script>
        </head><body>
        <svg><title>Icon Title</title></svg>
        <article><h1>Schedule</h1>
        <p>Long enough article introduction paragraph describing how the weekly <del>old</del> schedule is organized across days and <a href="/rules">simple rules</a> applied <b>daily</b> for the engineering team.</p>
        <table><thead><tr><th>Day</th><th>Hours</th></tr></thead><tbody><tr><td>Mon</td><td>4</td></tr></tbody></table>
        </article></body></html>"#;
    let md = extract_readable(
        table_html,
        &ExtractOptions {
            base_url: Some("https://blog.example.test/posts/1".into()),
            format: Format::Markdown,
            include_links: false,
            max_content_chars: None,
        },
    );
    assert_eq!(md.title.as_deref(), Some("JSON-LD Schedule"));
    assert!(
        md.content.contains('|'),
        "expected markdown table pipes in: {}",
        md.content
    );
    assert!(
        md.content.contains("~~old~~"),
        "expected GFM strikethrough in: {}",
        md.content
    );
    assert!(
        md.content.contains("**daily**"),
        "expected bold emphasis in: {}",
        md.content
    );
    assert!(
        md.content
            .contains("[simple rules](https://blog.example.test/rules)"),
        "expected resolved absolute link in markdown: {}",
        md.content
    );

    // Multiple <title> elements (e.g. inline SVG) use only the first <title>.
    let svg_title = extract_readable(
        "<html><head><title>Primary</title></head><body><svg><title>SvgIcon</title></svg><p>Hi</p></body></html>",
        &ExtractOptions::default(),
    );
    assert_eq!(svg_title.title.as_deref(), Some("Primary"));

    // Non-article fallback returns body text; custom cap truncates cleanly.
    let shell = "<html><head><title>App</title></head><body><div id='root'></div><p>Enable JavaScript to continue.</p></body></html>";
    let fallback = extract_readable(
        shell,
        &ExtractOptions {
            max_content_chars: Some(12),
            ..ExtractOptions::default()
        },
    );
    assert!(fallback.truncated);
    assert_eq!(fallback.content.encode_utf16().count(), 12);

    // Provider input validation: empty html, bad base_url, settle_ms > 0, non-http url, redirect to file://.
    let reader = Readability::new(Config::default()).unwrap();
    assert_eq!(
        reader
            .extract(
                &Html {
                    html: String::new(),
                    base_url: None,
                },
                None,
            )
            .await
            .err()
            .unwrap()
            .kind,
        HttpError::InvalidRequest
    );
    assert_eq!(
        reader
            .extract(
                &Html {
                    html: "<p>ok</p>".into(),
                    base_url: Some("ftp://example.test/".into()),
                },
                None,
            )
            .await
            .err()
            .unwrap()
            .kind,
        HttpError::InvalidRequest
    );
    assert_eq!(
        reader
            .extract(
                &Html {
                    html: "<p>ok</p>".into(),
                    base_url: None,
                },
                Some(&Options {
                    settle_ms: Some(100),
                    ..Options::default()
                }),
            )
            .await
            .err()
            .unwrap()
            .kind,
        HttpError::InvalidRequest
    );
    assert_eq!(
        reader
            .fetch("file:///etc/passwd", None)
            .await
            .err()
            .unwrap()
            .kind,
        HttpError::InvalidRequest
    );

    // AllowPrivate opt-in reads loopback cleanly.
    let fixture = Fixture::new().await;
    let allow_private = Readability::new(Config {
        network: NetworkPolicy::AllowPrivate,
        ..Config::default()
    })
    .unwrap();
    let page = allow_private
        .fetch(&fixture.url("/article"), None)
        .await
        .unwrap();
    assert_eq!(page.title.as_deref(), Some("Rust field notes"));
    assert_eq!(page.status_code, Some(200));
}
