use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    routing::post,
};
use molecule_api::{
    bond::Registry,
    http::HttpError,
    web_content::{
        Format, Html, MAX_CONTENT_CHARS, MAX_HTML_CHARS, Mode, Options, WEB_CONTENT,
        WebContentProvider, extract_content, fetch_content,
    },
};
use molecule_api_http::hosted_services::GatewayConfig;
use molecule_api_web_content::Hosted;
use serde_json::{Value, json};

const TOKEN: &str = "rust-web-content-fixture";
const ARTICLE: &str = "https://read.example.test/rust-article";
type Requests = Arc<Mutex<Vec<(String, Value)>>>;

#[tokio::test]
async fn hosted_web_content_wires_raw_browser_and_html_through_the_registry() {
    let fixture = Fixture::new().await;
    let bonds = Registry::default();
    let missing = fetch_content(&bonds, ARTICLE, None).await.err().unwrap();
    assert_eq!(missing.kind, HttpError::InvalidConfiguration);
    assert_eq!(
        missing.error_key.as_deref(),
        Some("web-content.error.noProvider")
    );
    bonds.bond(WEB_CONTENT, Arc::new(fixture.provider(Some(TOKEN))));
    assert_eq!(bonds.get(WEB_CONTENT).unwrap().name(), "molecule");

    let raw = fetch_content(&bonds, ARTICLE, None).await.unwrap();
    assert_eq!(raw.url.as_deref(), Some(ARTICLE));
    assert_eq!(raw.status_code, Some(200));
    assert_eq!(
        raw.content_type.as_deref(),
        Some("text/html; charset=UTF-8")
    );
    assert_eq!(raw.format, Format::Markdown);
    let options = Options {
        mode: Some(Mode::Browser),
        format: Some(Format::Text),
        include_links: Some(true),
        settle_ms: Some(500),
    };
    let rendered = fetch_content(&bonds, ARTICLE, Some(&options))
        .await
        .unwrap();
    assert_eq!(rendered.format, Format::Text);
    assert_eq!(rendered.content, "Rust rendered article");
    assert_eq!(rendered.links.unwrap()[0].text, "Rust link");
    let source = Html {
        html: "<p>Rust article</p>".into(),
        base_url: Some(ARTICLE.to_owned()),
    };
    let extracted = extract_content(&bonds, &source, None).await.unwrap();
    assert!(extracted.status_code.is_none());
    assert_eq!(extracted.bytes, 19);
    let observed = fixture.requests.lock().unwrap();
    assert_eq!(
        *observed,
        [
            ("fetch".to_owned(), json!({ "url": ARTICLE })),
            (
                "fetch".to_owned(),
                json!({
                    "url": ARTICLE,
                    "options": { "mode": "browser", "format": "text", "includeLinks": true, "settleMs": 500 }
                }),
            ),
            (
                "extract".to_owned(),
                json!({ "html": "<p>Rust article</p>", "baseUrl": ARTICLE }),
            ),
        ]
    );
}

#[tokio::test]
async fn hosted_web_content_refuses_invalid_inputs_and_redacts_gateway_failures() {
    let fixture = Fixture::new().await;
    let provider = fixture.provider(Some(TOKEN));
    let unconfigured = fixture.provider(None);
    let missing = unconfigured.fetch(ARTICLE, None).await.err().unwrap();
    assert_eq!(missing.kind, HttpError::Rejected(401));
    assert_eq!(
        missing.error_key.as_deref(),
        Some("hostedServices.error.tokenInvalid")
    );
    for bad_url in ["file:///rust-read", "https://localhost/rust-read"] {
        let invalid = provider.fetch(bad_url, None).await.err().unwrap();
        assert_eq!(invalid.kind, HttpError::Rejected(400));
        assert_eq!(
            invalid.error_key.as_deref(),
            Some("hostedServices.error.invalidInput")
        );
    }
    let options = Options {
        settle_ms: Some(5001),
        ..Options::default()
    };
    assert_eq!(
        provider
            .fetch(ARTICLE, Some(&options))
            .await
            .err()
            .unwrap()
            .kind,
        HttpError::Rejected(400)
    );
    let source = Html {
        html: "x".repeat(MAX_HTML_CHARS + 1),
        base_url: None,
    };
    let oversized = provider.extract(&source, None).await.err().unwrap();
    assert_eq!(oversized.kind, HttpError::Rejected(413));
    assert_eq!(
        oversized.error_key.as_deref(),
        Some("hostedServices.error.inputTooLarge")
    );
    assert!(fixture.requests.lock().unwrap().is_empty());

    for (path, status, key) in [
        (
            "paused",
            HttpError::Rejected(503),
            Some("hostedServices.error.unavailable"),
        ),
        ("bad-error", HttpError::Rejected(502), None),
        ("oversized", HttpError::InvalidResponse, None),
    ] {
        let url = format!("{ARTICLE}/{path}");
        let failure = provider.fetch(&url, None).await.err().unwrap();
        assert_eq!(failure.kind, status);
        assert_eq!(failure.error_key.as_deref(), key);
        assert!(!failure.to_string().contains("rust-private-upstream-detail"));
    }
}

struct Fixture {
    requests: Requests,
    services_url: String,
    task: tokio::task::JoinHandle<()>,
}

impl Fixture {
    async fn new() -> Self {
        let requests = Requests::default();
        let app = Router::new()
            .route("/services/web-content/{operation}", post(reply))
            .with_state(requests.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let services_url = format!("http://{}/services/", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            requests,
            services_url,
            task,
        }
    }

    fn provider(&self, key: Option<&str>) -> Hosted {
        Hosted::new(
            key,
            GatewayConfig {
                services_url: self.services_url.clone(),
                timeout: Duration::from_secs(2),
            },
        )
        .unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn reply(
    Path(operation): Path<String>,
    State(requests): State<Requests>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> (StatusCode, Json<Value>) {
    assert_eq!(headers[header::AUTHORIZATION], format!("Bearer {TOKEN}"));
    requests
        .lock()
        .unwrap()
        .push((operation.clone(), payload.clone()));
    let url = payload["url"].as_str().unwrap_or(ARTICLE);
    let path = url.rsplit('/').next().unwrap();
    match path {
        "paused" => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(
                json!({ "errorKey": "hostedServices.error.unavailable", "error": "rust-private-upstream-detail" }),
            ),
        ),
        "bad-error" => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "errorKey": "rust-private-upstream-detail" })),
        ),
        "oversized" => (
            StatusCode::OK,
            Json(json!({
                "content": "x".repeat(MAX_CONTENT_CHARS + 1), "format": "markdown",
                "truncated": false, "bytes": 11
            })),
        ),
        _ if operation == "extract" => (
            StatusCode::OK,
            Json(json!({
                "url": payload["baseUrl"], "content": "Rust article", "format": "markdown",
                "truncated": false, "bytes": payload["html"].as_str().unwrap().len()
            })),
        ),
        _ => {
            let mut result = json!({
                "url": url, "finalUrl": url, "statusCode": 200, "contentType": "text/html; charset=UTF-8",
                "title": "Rust article", "description": "Rust fixture", "bytes": 19, "truncated": false,
                "content": "## Rust raw article", "format": "markdown"
            });
            if payload["options"]["mode"] == "browser" {
                result["format"] = "text".into();
                result["content"] = "Rust rendered article".into();
                result["links"] = json!([{ "url": ARTICLE, "text": "Rust link" }]);
            }
            (StatusCode::OK, Json(result))
        }
    }
}
