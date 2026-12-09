use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use molecule_api::bond::Registry;
use molecule_api::http::HttpError;
use molecule_api::secrets::Definitions;
use molecule_api::web_search::{Options, WEB_SEARCH, WebSearchProvider};
use molecule_api_web_search::{
    Brave, BraveConfig, Molecule, MoleculeConfig, register_brave_definitions,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use url::{Url, form_urlencoded};

#[derive(Debug)]
enum Call {
    Brave(HeaderMap, BTreeMap<String, String>),
    Molecule(HeaderMap, Value),
}

type Observer = mpsc::UnboundedSender<Call>;

async fn brave(
    State(observed): State<Observer>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let query: BTreeMap<_, _> = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect();
    let reply = match query.get("q").map(String::as_str) {
        Some("rust-refused") => (StatusCode::TOO_MANY_REQUESTS,"rust-synthetic-credential must stay out of errors").into_response(),
        Some("rust-empty") => Json(json!({})).into_response(),
        Some("rust-unreadable") => (StatusCode::OK, "rust fixture response with no JSON").into_response(),
        Some("rust-delayed") => {
            tokio::time::sleep(Duration::from_millis(200)).await;
            Json(json!({})).into_response()
        }
        _ => Json(json!({"query":{"original":"rust search"},"web":{"results":[
            {"title":"Rust language","url":"https://www.rust-lang.org/","description":"A systems programming language"},
            {"title":"Rust Book","url":"https://doc.rust-lang.org/book/","description":""}
        ]}})).into_response(),
    };
    observed.send(Call::Brave(headers, query)).unwrap();
    reply
}

async fn molecule(
    State(observed): State<Observer>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let reply = match body["query"].as_str() {
        Some("rust-budget") => (StatusCode::PAYMENT_REQUIRED,Json(json!({"errorKey":"broker.error.budgetExceeded","error":"rust-synthetic-credential"}))).into_response(),
        Some("rust-bad-key") => (StatusCode::UNAUTHORIZED,Json(json!({"errorKey":"rust-synthetic-credential"}))).into_response(),
        Some("rust-not-json") => (StatusCode::BAD_GATEWAY,"<fixture gateway>").into_response(),
        _ => (StatusCode::OK,Json(json!({"query":"rust-molecule-public-query","results":[{"title":"Rust Book","url":"https://doc.rust-lang.org/book/"}]}))).into_response(),
    };
    observed.send(Call::Molecule(headers, body)).unwrap();
    reply
}

async fn listener() -> (
    String,
    mpsc::UnboundedReceiver<Call>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/res/v1/web/search", get(brave))
        .route("/api/v1/services/web-search/search", post(molecule))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, requests, task)
}

#[tokio::test]
async fn brave_preserves_query_localization_result_order_and_redacts_refusals() {
    let (base, mut observed, task) = listener().await;
    let provider = Brave::new(
        Some("rust-brave-fixture"),
        BraveConfig {
            base_url: base,
            defaults: Options {
                count: Some(9),
                country: Some("us".to_owned()),
                search_lang: Some("en".to_owned()),
            },
            ..BraveConfig::default()
        },
    )
    .unwrap();
    let registry = Registry::default();
    assert!(registry.get(WEB_SEARCH).is_none());
    registry.bond(WEB_SEARCH, Arc::new(provider));
    let provider = Brave::application_provider(&registry).unwrap();
    assert!(Arc::ptr_eq(
        &provider,
        &registry.require(WEB_SEARCH).unwrap()
    ));
    assert_eq!(provider.name(), "brave");
    let result = provider
        .search(
            "rust & query",
            &Options {
                count: Some(37),
                country: Some("ee".to_owned()),
                search_lang: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(result.query, "rust search");
    assert_eq!(result.results[0].title, "Rust language");
    assert_eq!(
        result.results[0].description.as_deref(),
        Some("A systems programming language")
    );
    assert_eq!(result.results[1].title, "Rust Book");
    assert!(result.results[1].description.is_none());
    let Call::Brave(headers, query) = observed.try_recv().unwrap() else {
        panic!("expected Brave GET")
    };
    assert_eq!(headers["x-subscription-token"], "rust-brave-fixture");
    assert_eq!(headers[header::ACCEPT], "application/json");
    assert_eq!(query["count"], "20");
    assert_eq!(query["country"], "ee");
    assert_eq!(query["search_lang"], "en");
    assert_eq!(query["q"], "rust & query");
    let empty = provider
        .search("rust-empty", &Options::default())
        .await
        .unwrap();
    assert!(empty.results.is_empty());
    assert_eq!(empty.query, "rust-empty");
    let Call::Brave(_, query) = observed.try_recv().unwrap() else {
        panic!("expected Brave GET")
    };
    assert_eq!(query["count"], "9");
    assert_eq!(query["country"], "us");
    let err = provider
        .search("rust-refused", &Options::default())
        .await
        .unwrap_err();
    assert_eq!((err.kind, err.status), (HttpError::Rejected(429), 429));
    assert!(!format!("{err:?}").contains("rust-synthetic-credential"));
    observed.try_recv().unwrap();
    for query in [" \t".to_owned(), "\u{feff}".to_owned(), "🚀".repeat(201)] {
        assert_eq!(
            provider
                .search(&query, &Options::default())
                .await
                .unwrap_err()
                .kind,
            HttpError::InvalidRequest
        );
    }
    assert!(observed.try_recv().is_err());
    task.abort();
}

#[tokio::test]
async fn brave_detailed_failures_preserve_status_without_vendor_response_text() {
    let definitions = Definitions::default();
    register_brave_definitions(&definitions);
    let api_key = definitions.get("BRAVE_SEARCH_API_KEY").unwrap();
    assert!(api_key.required && api_key.default.is_none());
    let registry = Registry::default();
    let default = Brave::application_provider(&registry).unwrap();
    assert!(Arc::ptr_eq(
        &default,
        &Brave::application_provider(&registry).unwrap()
    ));

    let (base, mut observed, task) = listener().await;
    let config = || BraveConfig {
        base_url: base.clone(),
        defaults: Options {
            count: Some(9),
            country: Some("us".to_owned()),
            search_lang: Some("en".to_owned()),
        },
        ..BraveConfig::default()
    };
    let missing = Brave::new(None, config()).unwrap();
    let error = missing
        .search("rust-key-check", &Options::default())
        .await
        .unwrap_err();
    assert_eq!(
        (error.kind, error.status),
        (HttpError::InvalidConfiguration, 0)
    );
    assert!(observed.try_recv().is_err());

    let provider = Brave::new(Some("rust-brave-fixture"), config()).unwrap();
    let unreadable = provider
        .search("rust-unreadable", &Options::default())
        .await
        .unwrap_err();
    assert_eq!(
        (unreadable.kind, unreadable.status),
        (HttpError::InvalidResponse, 200)
    );
    assert!(!unreadable.to_string().contains("rust fixture response"));
    observed.try_recv().unwrap();
    let refusal = provider
        .search("rust-refused", &Options::default())
        .await
        .unwrap_err();
    assert_eq!(
        (refusal.kind, refusal.status),
        (HttpError::Rejected(429), 429)
    );
    assert!(!format!("{refusal:?}").contains("rust-synthetic-credential"));
    observed.try_recv().unwrap();
    provider
        .search(
            "rust-empty",
            &Options {
                count: Some(0),
                country: Some(String::new()),
                search_lang: Some(String::new()),
            },
        )
        .await
        .unwrap();
    let Call::Brave(_, query) = observed.try_recv().unwrap() else {
        panic!("expected a Brave request");
    };
    assert_eq!(query["count"], "1");
    assert!(!query.contains_key("country") && !query.contains_key("search_lang"));

    let limited = Brave::new(
        Some("rust-brave-fixture"),
        BraveConfig {
            timeout: Duration::from_millis(30),
            ..config()
        },
    )
    .unwrap();
    let expired = limited
        .search("rust-delayed", &Options::default())
        .await
        .unwrap_err();
    assert_eq!((expired.kind, expired.status), (HttpError::TimedOut, 0));
    task.abort();
}

#[tokio::test]
async fn molecule_search_forwards_project_scope_and_preserves_safe_error_keys() {
    let (base, mut observed, task) = listener().await;
    let config = || MoleculeConfig {
        services_url: format!("{base}/api/v1/services/"),
        ..MoleculeConfig::default()
    };
    let provider = Molecule::new(Some("rust-project-key"), config()).unwrap();
    let result = provider
        .search(
            "rust-molecule-public-query",
            &Options {
                count: Some(4),
                country: Some("".to_owned()),
                search_lang: Some("et".to_owned()),
            },
        )
        .await
        .unwrap();
    assert_eq!(result.results[0].url, "https://doc.rust-lang.org/book/");
    let Call::Molecule(headers, body) = observed.try_recv().unwrap() else {
        panic!("expected hosted service POST")
    };
    assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-project-key");
    assert_eq!(
        body,
        json!({"query":"rust-molecule-public-query","count":4,"searchLang":"et"})
    );
    let error = provider
        .search("rust-budget", &Options::default())
        .await
        .unwrap_err();
    assert_eq!(error.kind, HttpError::Rejected(402));
    assert_eq!(
        error.error_key.as_deref(),
        Some("broker.error.budgetExceeded")
    );
    assert!(!format!("{error:?}").contains("rust-synthetic-credential"));
    let error = provider
        .search("rust-bad-key", &Options::default())
        .await
        .unwrap_err();
    assert_eq!(error.kind, HttpError::Rejected(401));
    assert_eq!(error.error_key, None);
    let error = provider
        .search("rust-not-json", &Options::default())
        .await
        .unwrap_err();
    assert_eq!(error.kind, HttpError::Rejected(502));
    assert_eq!(error.error_key, None);
    for _ in 0..3 {
        observed.try_recv().unwrap();
    }
    let invalid = provider
        .search(&"🚀".repeat(201), &Options::default())
        .await
        .unwrap_err();
    assert_eq!(invalid.kind, HttpError::Rejected(413));
    assert_eq!(
        invalid.error_key.as_deref(),
        Some("hostedServices.error.inputTooLarge")
    );
    let unconfigured = Molecule::new(None, config()).unwrap();
    let error = unconfigured
        .search("rust-no-key", &Options::default())
        .await
        .unwrap_err();
    assert_eq!(error.kind, HttpError::Rejected(401));
    assert_eq!(
        error.error_key.as_deref(),
        Some("hostedServices.error.tokenInvalid")
    );
    assert!(observed.try_recv().is_err());
    assert!(
        Molecule::new(
            Some("rust-project-key"),
            MoleculeConfig {
                services_url: "http://rust.example.test/".to_owned(),
                ..MoleculeConfig::default()
            }
        )
        .is_err()
    );
    assert!(
        Molecule::new(
            Some("rust-project-key"),
            MoleculeConfig {
                services_url: "http://host.docker.internal/".to_owned(),
                ..MoleculeConfig::default()
            }
        )
        .is_ok()
    );
    task.abort();
}

#[tokio::test]
#[ignore = "requires configured Brave Search credentials and uses one public documentation search"]
async fn brave_live_search_returns_ranked_public_documentation() {
    let provider = Brave::from_environment().expect("Brave configuration unavailable");
    let results = provider
        .search(
            "Rust programming language official documentation",
            &Options {
                count: Some(5),
                country: Some("us".to_owned()),
                search_lang: Some("en".to_owned()),
            },
        )
        .await
        .unwrap_or_else(|error| panic!("Brave public search failed: {error}"));
    assert!(results.results.iter().any(|hit| {
        !hit.title.is_empty()
            && Url::parse(&hit.url)
                .ok()
                .and_then(|url| url.host_str().map(str::to_owned))
                .is_some_and(|host| host == "rust-lang.org" || host.ends_with(".rust-lang.org"))
    }));
}
