use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Json, Router,
    extract::{Query, RawQuery, State},
    http::{HeaderMap, StatusCode, header},
    response::{Html, IntoResponse, Redirect, Response},
    routing::get,
};
use molecule_api_page_metadata::{
    FetchOptions, NetworkPolicy,
    oembed::{
        DEFAULT_USER_AGENT, Dimensions, EmbedType, OEmbed, OEmbedCache, OEmbedError, OEmbedOptions,
        OEmbedResponse, Provider, build_provider_endpoint, discover_oembed_url, find_provider,
        parse_oembed, sanitize_html,
    },
};
use regex_lite::Regex;
use serde_json::json;
use tokio::net::TcpListener;
use url::Url;

#[test]
fn standard_oembed_providers_match_only_their_supported_urls() {
    for (input, provider) in [
        ("https://www.youtube.com/watch?v=rust", "YouTube"),
        ("https://youtu.be/rust", "YouTube"),
        ("https://vimeo.com/123", "Vimeo"),
        ("https://x.com/rust/status/123", "Twitter"),
        ("https://soundcloud.com/rust/track", "SoundCloud"),
        ("https://open.spotify.com/track/rust", "Spotify"),
        ("https://codepen.io/rust/pen/rust", "CodePen"),
    ] {
        let selected = find_provider(input, &[]).unwrap();
        assert_eq!(selected.name, provider);
        let endpoint = build_provider_endpoint(
            selected,
            input,
            Dimensions {
                max_width: Some(640),
                max_height: Some(480),
            },
        );
        let query = endpoint
            .query_pairs()
            .into_owned()
            .collect::<BTreeMap<_, _>>();
        assert_eq!(query["url"], input);
        assert_eq!(query["maxwidth"], "640");
        assert_eq!(query["maxheight"], "480");
    }
    for input in [
        "https://www.youtube.com.evil.test/watch?v=rust",
        "https://www.youtube.com/channel/rust",
        "https://open.spotify.com/settings/rust",
    ] {
        assert!(find_provider(input, &[]).is_none());
    }
    let custom = Provider::new(
        "rust-provider",
        Regex::new("/rust$").unwrap(),
        Url::parse("https://example.test/oembed?url=original&maxwidth=100&color=rust%20blue")
            .unwrap(),
    )
    .unwrap();
    let endpoint = build_provider_endpoint(
        &custom,
        "https://video.test/rust",
        Dimensions {
            max_width: Some(420),
            max_height: None,
        },
    );
    assert_eq!(
        endpoint.query(),
        Some(
            "url=original&maxwidth=100&color=rust%20blue&url=https%3A%2F%2Fvideo.test%2Frust&maxwidth=420"
        )
    );
}

#[test]
fn oembed_discovery_reads_long_closed_heads_and_bounds_incomplete_documents() {
    let base = "https://example.test/rust/article";
    let prefix = format!("<head><!--{}-->", "rust ".repeat(55_000));
    let link = r#"<link rel="alternate" type="application/json+oembed" href="../oembed?first=1&amp;second=2">"#;
    let complete = format!("{prefix}{link}</HeAd >");
    assert_eq!(
        discover_oembed_url(&complete, base).as_deref(),
        Some("https://example.test/oembed?first=1&second=2")
    );
    assert_eq!(discover_oembed_url(&format!("{prefix}{link}"), base), None);
}

#[test]
fn oembed_payloads_keep_provider_fields_and_sanitize_markup_with_frame_isolation() {
    let markup = r#"<blockquote>Public &amp; safe <script>synthetic_script()</script>
       <a href="javascript:void(0)" onclick="synthetic_click()">link</a></blockquote>
       <iframe src="https://media.example.test/embed" sandbox="allow-same-origin" srcdoc="unsafe" allowfullscreen></iframe>
       <img src="http://127.0.0.1/rust-only" onerror="synthetic_error()">
       <div style="color: red">content</div>"#;
    let cleaned = sanitize_html(markup);
    assert!(!cleaned.contains("javascript:"));
    assert!(!cleaned.contains("synthetic_"));
    assert!(!cleaned.contains("allow-same-origin"));
    assert!(!cleaned.contains("srcdoc"));
    assert!(!cleaned.contains("127.0.0.1"));
    assert!(!cleaned.contains("style="));
    assert!(cleaned.contains(r#"sandbox="allow-scripts allow-presentation""#));
    assert!(cleaned.contains(r#"referrerpolicy="no-referrer""#));
    assert!(cleaned.contains(r#"src="https://media.example.test/embed""#));
    assert!(cleaned.contains("Public &amp; safe"));
    let payload = json!({"type":"video","version":1,"width":"640","thumbnail_height":"216","cache_age":"60",
        "height":"auto","custom":{"kept":true},"html":markup});
    let parsed = parse_oembed(&payload.to_string(), "https://example.test/embed").unwrap();
    assert_eq!(parsed.media_type, EmbedType::Video);
    assert_eq!(parsed.version, "1.0");
    assert_eq!(parsed.html.as_deref(), Some(cleaned.as_str()));
    assert_eq!(parsed.attributes["width"], 640);
    assert_eq!(parsed.attributes["thumbnail_height"], 216);
    assert_eq!(parsed.attributes["cache_age"], 60);
    assert_eq!(parsed.attributes["height"], "auto");
    assert_eq!(parsed.attributes["custom"], json!({"kept":true}));
    let digits = json!({"type":"video","width":"9007199254740993","height":"18446744073709551616","cache_age":"9".repeat(400)});
    let numbers = parse_oembed(&digits.to_string(), "https://example.test/embed").unwrap();
    assert_eq!(
        numbers.attributes["width"].as_f64(),
        Some(9007199254740992.0)
    );
    assert_eq!(
        numbers.attributes["height"].as_f64(),
        Some(18446744073709551616.0)
    );
    assert!(numbers.attributes["cache_age"].is_null());
    assert!(
        parse_oembed(r#"{"type":"link","html":7}"#, "https://example.test")
            .unwrap()
            .html
            .is_none()
    );
    for invalid in ["[1]", r#"{"type":"unknown"}"#, "{bad}"] {
        let error = parse_oembed(invalid, "https://example.test/?token=synthetic").unwrap_err();
        assert_eq!(error.code(), "invalid-oembed-payload");
        assert!(!format!("{error:?} {error}").contains("synthetic"));
    }
}

#[tokio::test]
async fn oembed_discovers_over_http_preserves_query_and_caches_only_valid_responses() {
    let endpoint = Service::open().await;
    let cache = Arc::new(Cache::default());
    let options = OEmbedOptions {
        fetch: FetchOptions {
            network: NetworkPolicy::LoopbackOnly(endpoint.address),
            user_agent: "Rust fixture oEmbed robot".into(),
            ..OEmbedOptions::default().fetch
        },
        cache: Some(cache.clone()),
        cache_ttl: Duration::from_secs(87),
        dimensions: Dimensions {
            max_width: Some(420),
            max_height: None,
        },
        ..OEmbedOptions::default()
    };
    let client = OEmbed::new(options).unwrap();
    let input = endpoint.uri("/start");
    let first = client.resolve(&input).await.unwrap();
    assert_eq!(first.media_type, EmbedType::Rich);
    assert_eq!(first.attributes["width"], 420);
    assert_eq!(
        first.attributes["query"],
        json!({"color":"blue","maxwidth":"420","style":"rust compact"})
    );
    assert_eq!(
        first.attributes["queryString"],
        "color=blue&maxwidth=420&style=rust+compact"
    );
    assert_eq!(first.attributes["agent"], "Rust fixture oEmbed robot");
    assert_eq!(client.resolve(&input).await.unwrap(), first);
    assert_eq!(endpoint.fetches.load(Ordering::SeqCst), 1);
    let redirected = client
        .resolve(&endpoint.uri("/invalid-page"))
        .await
        .unwrap_err();
    assert_eq!(redirected.code(), "invalid-oembed-payload");
    assert_eq!(
        redirected.url(),
        endpoint.uri("/invalid-start?maxwidth=420")
    );
    let ttl = cache.entries.lock().unwrap()[&input].1;
    assert_eq!(ttl, Duration::from_secs(87));
    let absent = client.resolve(&endpoint.uri("/no")).await.unwrap_err();
    assert_eq!(absent.code(), "no-oembed-endpoint");
    let rejected = client.resolve(&endpoint.uri("/foreign")).await.unwrap_err();
    assert_eq!(rejected.code(), "private-network-blocked");
    assert_eq!(endpoint.fetches.load(Ordering::SeqCst), 1);
    let html = r#"<link type="text/xml+oembed" href="/xml"><link type='application/json+oembed' href='../data?q=a&amp;amp=2'>"#;
    assert_eq!(
        discover_oembed_url(html, &endpoint.uri("/pages/article")),
        Some(endpoint.uri("/data?q=a&amp=2"))
    );
}

#[tokio::test]
async fn oembed_uses_the_custom_provider_before_html_discovery() {
    let endpoint = Service::open().await;
    let source = endpoint.uri("/known");
    let provider = Provider::new(
        "Fixture",
        Regex::new("/known$").unwrap(),
        Url::parse(&endpoint.uri("/pages/embed?color=green")).unwrap(),
    )
    .unwrap();
    let client = OEmbed::new(OEmbedOptions {
        providers: vec![provider],
        dimensions: Dimensions {
            max_width: None,
            max_height: Some(90),
        },
        fetch: FetchOptions {
            network: NetworkPolicy::LoopbackOnly(endpoint.address),
            ..OEmbedOptions::default().fetch
        },
        ..OEmbedOptions::default()
    })
    .unwrap();
    let response = client.resolve(&source).await.unwrap();
    assert_eq!(
        response.attributes["query"],
        json!({"color":"green","maxheight":"90","url":source})
    );
    assert_eq!(response.attributes["agent"], DEFAULT_USER_AGENT);
}

#[derive(Default)]
struct Cache {
    entries: Mutex<BTreeMap<String, (OEmbedResponse, Duration)>>,
}

#[async_trait]
impl OEmbedCache for Cache {
    async fn get(&self, url: &str) -> Result<Option<OEmbedResponse>, OEmbedError> {
        Ok(self
            .entries
            .lock()
            .unwrap()
            .get(url)
            .map(|(value, _)| value.clone()))
    }
    async fn set(
        &self,
        url: &str,
        value: &OEmbedResponse,
        ttl: Duration,
    ) -> Result<(), OEmbedError> {
        self.entries
            .lock()
            .unwrap()
            .insert(url.to_owned(), (value.clone(), ttl));
        Ok(())
    }
}

struct Service {
    address: std::net::SocketAddr,
    fetches: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Service {
    async fn open() -> Self {
        let fetches = Arc::new(AtomicUsize::new(0));
        let routes=Router::new()
            .route("/start",get(||async {Redirect::temporary("/pages/article")}))
            .route("/pages/article",get(||async{Html(r#"<link rel="alternate" type="application/json+oembed" href="embed?color=blue&amp;maxwidth=999&amp;style=rust%20compact&amp;maxwidth=101">"#)}))
            .route("/pages/embed",get(embed))
            .route("/invalid-page",get(||async{Html(r#"<link rel="alternate" type="application/json+oembed" href="/invalid-start">"#)}))
            .route("/invalid-start",get(||async{Redirect::temporary("/invalid-json")}))
            .route("/invalid-json",get(||async{Json(json!({"type":"rust-invalid"}))}))
            .route("/no",get(||async{Html("<title>No embed</title>")}))
            .route("/foreign",get(||async{Html(r#"<link type="application/json+oembed" href="https://example.test/oembed">"#)}))
            .with_state(fetches.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
        Self {
            address,
            fetches,
            task,
        }
    }
    fn uri(&self, path: &str) -> String {
        format!("http://{}{path}", self.address)
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn embed(
    State(fetches): State<Arc<AtomicUsize>>,
    Query(query): Query<BTreeMap<String, String>>,
    RawQuery(query_string): RawQuery,
    headers: HeaderMap,
) -> Response {
    if !headers[header::ACCEPT]
        .to_str()
        .unwrap()
        .starts_with("application/json")
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    fetches.fetch_add(1, Ordering::SeqCst);
    let agent = headers[header::USER_AGENT].to_str().unwrap();
    Json(
        json!({"type":"rich","width":"420","query":query,"queryString":query_string,"agent":agent}),
    )
    .into_response()
}

#[tokio::test]
async fn oembed_enforces_url_protocol_redirect_content_type_http_and_timeout_contracts() {
    let router = Router::new()
        .route("/loop", get(|| async { Redirect::temporary("/loop") }))
        .route(
            "/js-page",
            get(|| async {
                Html(r#"<link rel="alternate" type="application/json+oembed" href="/js-oembed">"#)
            }),
        )
        .route(
            "/js-oembed",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    r#"{"type":"photo","url":"https://cdn.example.test/p.jpg","width":"320","height":"240"}"#,
                )
            }),
        )
        .route(
            "/bad-type-page",
            get(|| async {
                Html(r#"<link rel="alternate" type="application/json+oembed" href="/xml-oembed">"#)
            }),
        )
        .route(
            "/xml-oembed",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "application/xml")],
                    "<oembed><type>link</type></oembed>",
                )
            }),
        )
        .route(
            "/ftp-page",
            get(|| async {
                Html(r#"<link rel="alternate" type="application/json+oembed" href="ftp://example.test/oembed">"#)
            }),
        )
        .route("/gone", get(|| async { StatusCode::NOT_FOUND }))
        .route(
            "/slow",
            get(|| async {
                tokio::time::sleep(Duration::from_secs(1)).await;
                Html("<title>Slow</title>")
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let uri = |path: &str| format!("http://{address}{path}");

    let public = OEmbed::new(OEmbedOptions::default()).unwrap();
    assert_eq!(
        public.resolve("not a url").await.unwrap_err().code(),
        "invalid-url"
    );
    assert_eq!(
        public
            .resolve("ftp://example.test/v")
            .await
            .unwrap_err()
            .code(),
        "unsupported-protocol"
    );
    assert_eq!(
        public.resolve(&uri("/js-page")).await.unwrap_err().code(),
        "private-network-blocked"
    );

    let local = OEmbed::new(OEmbedOptions {
        fetch: FetchOptions {
            network: NetworkPolicy::AllowPrivate,
            max_redirects: 1,
            timeout: Duration::from_millis(120),
            ..OEmbedOptions::default().fetch
        },
        ..OEmbedOptions::default()
    })
    .unwrap();

    // Accepts text/javascript content-type for JSON oEmbed endpoints and coerces dimensions.
    let js = local.resolve(&uri("/js-page")).await.unwrap();
    assert_eq!(js.media_type, EmbedType::Photo);
    assert_eq!(js.attributes["width"], 320);
    assert_eq!(js.attributes["height"], 240);

    assert_eq!(
        local.resolve(&uri("/loop")).await.unwrap_err().code(),
        "too-many-redirects"
    );
    assert_eq!(
        local
            .resolve(&uri("/bad-type-page"))
            .await
            .unwrap_err()
            .code(),
        "unsupported-content-type"
    );
    assert_eq!(
        local.resolve(&uri("/ftp-page")).await.unwrap_err().code(),
        "unsupported-protocol"
    );
    assert_eq!(
        local.resolve(&uri("/gone")).await.unwrap_err().code(),
        "http-error"
    );
    assert_eq!(
        local.resolve(&uri("/slow")).await.unwrap_err().code(),
        "timeout"
    );

    // OEmbedOptions.fetch.max_body_bytes is honored when OEmbedOptions.max_body_bytes is None.
    let tiny = OEmbed::new(OEmbedOptions {
        fetch: FetchOptions {
            network: NetworkPolicy::AllowPrivate,
            max_body_bytes: 16,
            ..OEmbedOptions::default().fetch
        },
        max_body_bytes: None,
        ..OEmbedOptions::default()
    })
    .unwrap();
    assert_eq!(
        tiny.resolve(&uri("/js-page")).await.unwrap_err().code(),
        "no-oembed-endpoint"
    );

    server.abort();
}
