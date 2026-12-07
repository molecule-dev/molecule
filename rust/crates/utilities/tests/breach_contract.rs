use std::sync::Arc;
use std::time::Duration;

use axum::body::to_bytes;
use axum::extract::{Path, Request, State};
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use axum::{Router, routing::get};
use molecule_api_cache::Memory;
use molecule_api_http::Fetch;
use molecule_api_utilities::breach_check::{BreachChecker, Options, sha1_split};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

#[tokio::test]
async fn range_protocol_uses_only_prefix_and_separates_padded_cache_entries() {
    let (observed, mut requests) = mpsc::unbounded_channel::<(String, bool)>();
    let app = Router::new()
        .route("/range/{prefix}", get(range))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/range/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let http = Arc::new(Fetch::new(Duration::from_secs(3)).unwrap());
    let cache = Arc::new(Memory::default());
    let padded = BreachChecker::new(
        http.clone(),
        Some(cache.clone()),
        Options {
            endpoint: endpoint.clone(),
            ..Options::default()
        },
    )
    .unwrap();
    let plain = BreachChecker::new(
        http,
        Some(cache),
        Options {
            endpoint,
            padding: false,
            ..Options::default()
        },
    )
    .unwrap();
    let password = "rust-fixture-password";
    let prefix = sha1_split(password).prefix;
    let result = padded.check(password).await.unwrap();
    assert!(result.pwned);
    assert_eq!(result.count, 429);
    assert_eq!(requests.try_recv().unwrap(), (prefix.clone(), true));
    assert_eq!(padded.check(password).await.unwrap(), result);
    assert!(requests.try_recv().is_err());
    assert_eq!(plain.check(password).await.unwrap(), result);
    assert_eq!(requests.try_recv().unwrap(), (prefix, false));
    assert!(!plain.check("rust-clean").await.unwrap().pwned);
    assert_eq!(
        requests.try_recv().unwrap(),
        (sha1_split("rust-clean").prefix, false)
    );
    server.abort();
    let _ = server.await;
    let error = plain.check("rust-offline").await.unwrap_err();
    assert!(!format!("{error:?}").contains("rust-offline"));
}

async fn range(
    State(observed): State<mpsc::UnboundedSender<(String, bool)>>,
    Path(prefix): Path<String>,
    request: Request,
) -> impl IntoResponse {
    assert!(request.uri().query().is_none());
    assert_eq!(
        request.headers()[header::USER_AGENT],
        "molecule-api-breach-check"
    );
    let padded = request
        .headers()
        .get("add-padding")
        .is_some_and(|value| value == "true");
    assert!(to_bytes(request.into_body(), 1).await.unwrap().is_empty());
    assert_eq!(prefix.len(), 5);
    let known = sha1_split("rust-fixture-password");
    let reply = if prefix == known.prefix {
        format!("{}:429\r\n", known.suffix)
    } else {
        String::new()
    };
    observed.send((prefix, padded)).unwrap();
    (StatusCode::OK, reply)
}

#[tokio::test]
#[ignore = "requires network access to the public Pwned Passwords range API"]
async fn pwned_passwords_live_known_public_fixture() {
    let http = Arc::new(Fetch::new(Duration::from_secs(5)).unwrap());
    let checker = BreachChecker::new(http, None, Options::default()).unwrap();
    let observed = checker.check("password").await.unwrap();
    assert!(observed.pwned);
    assert!(observed.count > 0);
}
