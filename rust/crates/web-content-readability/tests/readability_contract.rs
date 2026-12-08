use std::{fmt::Write, net::SocketAddr, time::Duration};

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
    HtmlResponse(ARTICLE)
}
