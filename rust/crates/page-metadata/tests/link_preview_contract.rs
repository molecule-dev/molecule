use std::{
    collections::HashMap,
    path::PathBuf,
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Router,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{Html, IntoResponse, Redirect, Response},
    routing::get,
};
use molecule_api_page_metadata::{
    DEFAULT_USER_AGENT, FetchCode, FetchError, FetchOptions, LinkPreview, LinkPreviews,
    NetworkPolicy, PreviewCache, PreviewOptions, parse_html, resolve_url,
};
use serde_json::json;
use tokio::net::TcpListener;

#[test]
fn preview_parses_metadata_in_order_and_resolves_only_web_links() {
    let html = r#"<head><title>Fallback &#x1f4d6;</title>
        <!-- <meta property="og:title" content="Ignored"> -->
        <script>var sample = '<meta property="og:title" content="Also ignored">';</script>
        <meta CONTENT='Read &amp; enjoy > yesterday' PROPERTY='og:title'>
        <meta property="og:title" content="duplicate">
        <meta name="twitter:title" content="twitter">
        <meta name="description" content="Description &quot;quoted&quot;">
        <meta property="og:image:secure_url" content="../cover.png">
        <meta property="og:site_name" content="Site">
        <meta property="og:type" content="article">
        <link href="/oembed?x=1&amp;y=2" type="application/json+oembed" rel="alternate">
        </head><meta property="og:description" content="outside head">"#;
    let base = "https://example.test/posts/2026/item";
    let preview = parse_html(html, base);
    assert_eq!(
        serde_json::to_value(preview).unwrap(),
        json!({
            "title":"Read & enjoy > yesterday",
            "description":"Description \"quoted\"",
            "image":"https://example.test/posts/cover.png",
            "siteName":"Site",
            "url":base,
            "type":"article",
            "oembedUrl":"https://example.test/oembed?x=1&y=2",
        })
    );
    let fallback = parse_html(
        r#"<title>Book &#x1f4d6; &apos;title&apos;</title><meta name="twitter:image" content="javascript:void(0)">"#,
        base,
    );
    assert_eq!(fallback.title.as_deref(), Some("Book 📖 'title'"));
    assert_eq!(fallback.site_name.as_deref(), Some("example.test"));
    assert_eq!(fallback.media_type, "website");
    assert!(fallback.image.is_none());
    assert_eq!(
        resolve_url(Some("//assets.example.test/cover"), base).as_deref(),
        Some("https://assets.example.test/cover")
    );
    assert!(resolve_url(Some("ftp://assets.example.test/cover"), base).is_none());
}

#[tokio::test]
async fn preview_follows_a_checked_redirect_caps_bodies_and_caches_successes() {
    let service = Receiver::open().await;
    let cache = Arc::new(Cache::default());
    let input = service.uri("/start");
    let client = LinkPreviews::new(PreviewOptions {
        fetch: FetchOptions {
            network: NetworkPolicy::LoopbackOnly(service.address),
            ..FetchOptions::default()
        },
        cache: Some(cache.clone()),
        cache_ttl: Duration::from_millis(15_125),
    })
    .unwrap();
    let preview = client.preview(&input).await.unwrap();
    assert_eq!(preview.url, service.uri("/pages/final"));
    assert_eq!(preview.title.as_deref(), Some("Loopback page"));
    assert_eq!(preview.image, Some(service.uri("/pages/cover.png")));
    assert_eq!(client.preview(&input).await.unwrap(), preview);
    assert_eq!(service.hits.load(Ordering::SeqCst), 1);
    let ttl = cache.entries.lock().unwrap()[&input].1;
    assert_eq!(ttl, Duration::from_millis(15_125));
    let complete = client.preview(&service.uri("/late-head")).await.unwrap();
    assert_eq!(
        complete.title.as_deref(),
        Some("Rust closed head with late metadata")
    );
    assert_eq!(
        complete.description.as_deref(),
        Some("Rust late description")
    );
    let incomplete = late_head_markup().trim_end_matches("</head>").to_owned();
    assert!(parse_html(&incomplete, &input).title.is_none());
    if let Some(reference) = std::env::var_os("MOLECULE_TEST_LINK_PREVIEW_JS_FIXTURE") {
        let observed = published_preview(PathBuf::from(reference), &service).await;
        assert_eq!(observed["redirected"], json!(preview));
        assert_eq!(observed["lateHead"], json!(complete));
        assert_eq!(observed["ttl"], json!(ttl.as_millis()));
        assert_eq!(
            observed["image"],
            json!(resolve_url(Some("../cover.png"), &preview.url))
        );
        let limited = LinkPreviews::new(PreviewOptions {
            fetch: FetchOptions {
                network: NetworkPolicy::LoopbackOnly(service.address),
                max_redirects: 1,
                ..FetchOptions::default()
            },
            ..PreviewOptions::default()
        })
        .unwrap();
        let mut refusals = Vec::new();
        for path in ["/json", "/loop", "/unavailable"] {
            refusals.push(
                limited
                    .preview(&service.uri(path))
                    .await
                    .unwrap_err()
                    .code
                    .as_str(),
            );
        }
        assert_eq!(observed["refusals"], json!(refusals));
        assert_eq!(service.hits.load(Ordering::SeqCst), 2);
    }

    let truncated = LinkPreviews::new(PreviewOptions {
        fetch: FetchOptions {
            network: NetworkPolicy::LoopbackOnly(service.address),
            user_agent: "Rust configured preview robot".into(),
            max_body_bytes: 58,
            ..FetchOptions::default()
        },
        ..PreviewOptions::default()
    })
    .unwrap();
    let returned = truncated.fetch_html(&service.uri("/large")).await.unwrap();
    assert_eq!(returned.body.len(), 58);
    assert_eq!(
        parse_html(&returned.body, returned.final_url.as_str())
            .title
            .as_deref(),
        Some("Usable prefix")
    );
}

async fn published_preview(fixture: PathBuf, service: &Receiver) -> serde_json::Value {
    let origin = service.uri("/");
    let result = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(fixture.join("reference.mjs"))
            .arg(origin)
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        result.status.success(),
        "published link preview fixture failed"
    );
    serde_json::from_slice(&result.stdout).unwrap()
}

#[tokio::test]
async fn preview_decodes_utf8_bom_and_the_partial_character_at_the_byte_limit() {
    let service = Receiver::open().await;
    let fetch = |max_body_bytes| {
        LinkPreviews::new(PreviewOptions {
            fetch: FetchOptions {
                network: NetworkPolicy::LoopbackOnly(service.address),
                max_body_bytes,
                ..FetchOptions::default()
            },
            ..PreviewOptions::default()
        })
        .unwrap()
    };
    let uri = service.uri("/utf8");
    assert_eq!(fetch(32).fetch_html(&uri).await.unwrap().body, "A📖Z");
    assert_eq!(fetch(7).fetch_html(&uri).await.unwrap().body, "A\u{fffd}");
    assert_eq!(fetch(3).fetch_html(&uri).await.unwrap().body, "");
}

#[tokio::test]
async fn preview_enforces_network_content_redirect_and_timeout_errors() {
    let service = Receiver::open().await;
    let public = LinkPreviews::new(PreviewOptions::default()).unwrap();
    assert_eq!(
        public
            .preview(&service.uri("/pages/final"))
            .await
            .unwrap_err()
            .code,
        FetchCode::PrivateNetworkBlocked,
    );
    assert_eq!(
        public
            .preview("file:///tmp/rust-meta")
            .await
            .unwrap_err()
            .code,
        FetchCode::UnsupportedProtocol
    );
    assert_eq!(
        public.preview("not a url").await.unwrap_err().code,
        FetchCode::InvalidUrl
    );
    let client = LinkPreviews::new(PreviewOptions {
        fetch: FetchOptions {
            network: NetworkPolicy::LoopbackOnly(service.address),
            max_redirects: 1,
            timeout: Duration::from_millis(100),
            ..FetchOptions::default()
        },
        ..PreviewOptions::default()
    })
    .unwrap();
    for (path, code) in [
        ("/foreign", FetchCode::PrivateNetworkBlocked),
        ("/loop", FetchCode::TooManyRedirects),
        ("/json", FetchCode::UnsupportedContentType),
        ("/slow", FetchCode::Timeout),
    ] {
        assert_eq!(
            client.preview(&service.uri(path)).await.unwrap_err().code,
            code,
            "{path}"
        );
    }
    let failure = client
        .preview(&service.uri("/unavailable?token=synthetic-redacted"))
        .await
        .unwrap_err();
    assert_eq!(failure.status, Some(503));
    assert_eq!(failure.code, FetchCode::HttpError);
    assert!(!format!("{failure:?} {failure}").contains("synthetic-redacted"));
    assert!(failure.url().ends_with("token=synthetic-redacted"));
    assert_eq!(service.hits.load(Ordering::SeqCst), 0);
}

#[derive(Default)]
struct Cache {
    entries: Mutex<HashMap<String, (LinkPreview, Duration)>>,
}

#[async_trait]
impl PreviewCache for Cache {
    async fn get(&self, url: &str) -> Result<Option<LinkPreview>, FetchError> {
        Ok(self
            .entries
            .lock()
            .unwrap()
            .get(url)
            .map(|(preview, _)| preview.clone()))
    }

    async fn set(&self, url: &str, preview: &LinkPreview, ttl: Duration) -> Result<(), FetchError> {
        self.entries
            .lock()
            .unwrap()
            .insert(url.to_owned(), (preview.clone(), ttl));
        Ok(())
    }
}

struct Receiver {
    address: std::net::SocketAddr,
    hits: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Receiver {
    async fn open() -> Self {
        let hits = Arc::new(AtomicUsize::new(0));
        let router = Router::new()
            .route(
                "/start",
                get(|| async { Redirect::temporary("/pages/final") }),
            )
            .route("/pages/final", get(final_page))
            .route("/late-head", get(|| async { Html(late_head_markup()) }))
            .route("/large", get(large_page))
            .route("/utf8", get(|| async { Html("\u{feff}A📖Z") }))
            .route(
                "/foreign",
                get(|| async { Redirect::temporary("https://example.test") }),
            )
            .route("/loop", get(|| async { Redirect::temporary("/loop") }))
            .route("/json", get(|| async { axum::Json(json!({"not":"html"})) }))
            .route(
                "/slow",
                get(|| async {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    Html("late")
                }),
            )
            .route(
                "/unavailable",
                get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
            )
            .with_state(hits.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self {
            address,
            hits,
            task,
        }
    }

    fn uri(&self, path: &str) -> String {
        format!("http://{}{path}", self.address)
    }
}

fn late_head_markup() -> String {
    format!(
        r#"<head><!-- {} --><title>Rust closed head with late metadata</title><meta name="description" content="Rust late description"></head>"#,
        "x".repeat(270_000)
    )
}

impl Drop for Receiver {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn final_page(State(hits): State<Arc<AtomicUsize>>, headers: HeaderMap) -> Response {
    if headers[header::USER_AGENT] != DEFAULT_USER_AGENT
        || headers[header::ACCEPT] != "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1"
        || headers[header::ACCEPT_LANGUAGE] != "en;q=0.9, *;q=0.5"
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    hits.fetch_add(1, Ordering::SeqCst);
    Html(r#"<title>Loopback page</title><meta property="og:image" content="cover.png">"#)
        .into_response()
}

async fn large_page(headers: HeaderMap) -> Response {
    if headers[header::USER_AGENT] != "Rust configured preview robot" {
        return StatusCode::BAD_REQUEST.into_response();
    }
    Html(format!(
        "<head><title>Usable prefix</title></head>{}",
        "x".repeat(100_000)
    ))
    .into_response()
}

#[tokio::test]
async fn preview_blocks_special_hostnames_handles_locationless_redirects_and_allows_private_opt_in()
{
    use molecule_api_page_metadata::is_private_host;

    for host in [
        "",
        ".",
        "localhost",
        "sub.localhost",
        "broadcasthost",
        "printer.local",
        "api.internal",
        "corp.intranet",
        "999.999.999.999",
        "fe80::1%eth0",
        "127.0.0.1",
        "169.254.169.254",
        "::1",
        "::ffff:a9fe:a9fe",
    ] {
        assert!(is_private_host(host), "expected private host: {host}");
    }

    // Self-closing unquoted attributes strip trailing `/`, and leading `</head>` at byte 0 still parses.
    let unquoted = parse_html(
        "<meta name=description content=hello/>",
        "https://example.test/p",
    );
    assert_eq!(unquoted.description.as_deref(), Some("hello"));
    let leading_close = parse_html(
        "</head><title>After leading close</title>",
        "https://example.test/p",
    );
    assert_eq!(leading_close.title.as_deref(), Some("After leading close"));

    let router = Router::new()
        .route("/no-location", get(|| async { StatusCode::FOUND }))
        .route(
            "/custom-type",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
                    "<title>Plain Title</title>",
                )
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let client = LinkPreviews::new(PreviewOptions {
        fetch: FetchOptions {
            network: NetworkPolicy::AllowPrivate,
            accepted_content_types: vec!["text/html".into(), "text/plain".into()],
            ..FetchOptions::default()
        },
        ..PreviewOptions::default()
    })
    .unwrap();

    let no_loc = client
        .preview(&format!("http://{address}/no-location"))
        .await
        .unwrap_err();
    assert_eq!(no_loc.code, FetchCode::HttpError);
    assert_eq!(no_loc.status, Some(302));

    let custom = client
        .preview(&format!("http://{address}/custom-type"))
        .await
        .unwrap();
    assert_eq!(custom.title.as_deref(), Some("Plain Title"));

    server.abort();
}
