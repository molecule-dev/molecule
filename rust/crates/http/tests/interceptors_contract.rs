use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Router,
    body::Bytes,
    extract::Request,
    routing::{get, post},
};
use http::{HeaderMap, HeaderValue, Request as Outbound, StatusCode};
use molecule_api::http::{HttpClient, HttpError};
use molecule_api_http::interceptors::{Config, Intercepted};

#[tokio::test]
async fn intercepted_http_applies_defaults_ordered_hooks_and_explicit_removal() {
    let app = Router::new().route("/api/echo", post(echo));
    let origin = service(app).await;
    let headers = HeaderMap::from_iter([
        (
            http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer rust-fixture"),
        ),
        (
            http::HeaderName::from_static("x-rust-default"),
            HeaderValue::from_static("default"),
        ),
    ]);
    let client = Intercepted::new(Config {
        base_url: Some(format!("{origin}/api")),
        headers,
        ..Config::default()
    })
    .unwrap();
    let change = client.add_request(|mut request| async move {
        assert!(request.headers()[http::header::AUTHORIZATION].is_sensitive());
        request.body_mut().extend(b"-first");
        Ok(request)
    });
    client.add_request(|mut request| async move {
        request.body_mut().extend(b"-second");
        Ok(request)
    });
    client.add_response(|mut response| async move {
        response.body_mut().extend(b"-response");
        Ok(response)
    });
    let request = || {
        Outbound::post("/echo")
            .header("x-rust-default", "override")
            .body(b"rust".to_vec())
            .unwrap()
    };
    let response = client.request(request(), None).await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(response.body(), b"rust-first-second-response");
    change.remove();
    let response = client.request(request(), None).await.unwrap();
    assert_eq!(response.body(), b"rust-second-response");
}

#[tokio::test]
async fn intercepted_http_isolates_origins_and_classifies_timeouts_and_refusals() {
    let app = Router::new()
        .route(
            "/api/slow",
            get(|| async {
                tokio::time::sleep(Duration::from_secs(1)).await;
                StatusCode::OK
            }),
        )
        .route(
            "/api/refused",
            get(|| async { StatusCode::UNPROCESSABLE_ENTITY }),
        );
    let origin = service(app).await;
    let client = Intercepted::new(Config {
        base_url: Some(format!("{origin}/api")),
        ..Config::default()
    })
    .unwrap();
    let errors = Arc::new(AtomicUsize::new(0));
    let handle = client.add_error({
        let errors = errors.clone();
        move |error| {
            errors.fetch_add(1, Ordering::SeqCst);
            async move {
                if error == HttpError::Rejected(422) {
                    HttpError::InvalidRequest
                } else {
                    error
                }
            }
        }
    });
    let send = |path: &str| Outbound::get(path).body(Vec::new()).unwrap();
    assert_eq!(
        client
            .request(send("/slow"), Some(Duration::from_millis(10)))
            .await
            .unwrap_err(),
        HttpError::TimedOut
    );
    assert_eq!(
        client.request(send("/refused"), None).await.unwrap_err(),
        HttpError::InvalidRequest
    );
    handle.remove();
    assert_eq!(
        client.request(send("/refused"), None).await.unwrap_err(),
        HttpError::Rejected(422)
    );
    assert_eq!(errors.load(Ordering::SeqCst), 2);
    let unrelated_calls = Arc::new(AtomicUsize::new(0));
    let other = service(Router::new().route(
        "/rust-unrelated",
        get({
            let unrelated_calls = unrelated_calls.clone();
            move || async move {
                unrelated_calls.fetch_add(1, Ordering::SeqCst);
            }
        }),
    ))
    .await;
    let unrelated = format!("{other}/rust-unrelated");
    assert_eq!(
        client.request(send(&unrelated), None).await.unwrap_err(),
        HttpError::InvalidRequest
    );
    client.add_request(move |mut request| {
        let uri = unrelated.parse().unwrap();
        async move {
            *request.uri_mut() = uri;
            Ok(request)
        }
    });
    assert_eq!(
        client.request(send("/refused"), None).await.unwrap_err(),
        HttpError::InvalidRequest
    );
    assert_eq!(unrelated_calls.load(Ordering::SeqCst), 0);
}

async fn echo(request: Request) -> (StatusCode, Bytes) {
    assert_eq!(request.method(), "POST");
    assert_eq!(request.headers()["authorization"], "Bearer rust-fixture");
    assert_eq!(request.headers()["x-rust-default"], "override");
    let body = axum::body::to_bytes(request.into_body(), 1024)
        .await
        .unwrap();
    (StatusCode::CREATED, body)
}

async fn service(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    origin
}
