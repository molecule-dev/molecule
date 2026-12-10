use std::{
    path::Path,
    process::Command,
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
use flate2::{Compression, write::GzEncoder};
use http::{HeaderMap, HeaderValue, Request as Outbound, StatusCode};
use molecule_api::{
    bond::Registry,
    http::{HttpClient, HttpError, RedirectMode, RequestError, RequestOptions, response_json},
};
use molecule_api_http::application_client;
use molecule_api_http::interceptors::{Config, Intercepted};
use serde_json::{Value, json};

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

#[tokio::test]
async fn application_http_preserves_intercepted_rejection_body_until_a_hook_remaps_it() {
    let origin = service(Router::new().route(
        "/rust-refused",
        get(|| async {
            (
                StatusCode::UNPROCESSABLE_ENTITY,
                [("x-rust-error", "rust-fixture")],
                axum::Json(serde_json::json!({"error":"rust-detail"})),
            )
        }),
    ))
    .await;
    let registry = Registry::default();
    let client = application_client(&registry).unwrap();
    let intercepted = Arc::new(Intercepted::new(Config::default()).unwrap());
    client.set_client(intercepted.clone()).unwrap();
    let url = format!("{origin}/rust-refused");
    let response_calls = Arc::new(AtomicUsize::new(0));
    intercepted.add_response({
        let response_calls = response_calls.clone();
        move |response| {
            response_calls.fetch_add(1, Ordering::SeqCst);
            async move { Ok(response) }
        }
    });
    let rejected = client
        .get(&url, RequestOptions::default())
        .await
        .unwrap_err();
    let response = rejected.response().unwrap();
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(response.headers()["x-rust-error"], "rust-fixture");
    assert_eq!(
        response_json::<serde_json::Value>(response).unwrap()["error"],
        "rust-detail"
    );
    assert_eq!(response_calls.load(Ordering::SeqCst), 0);
    intercepted.add_error(|error| async move {
        assert_eq!(error, HttpError::Rejected(422));
        HttpError::InvalidRequest
    });
    assert!(matches!(
        client.get(&url, RequestOptions::default()).await,
        Err(RequestError::Transport(HttpError::InvalidRequest))
    ));
}

#[tokio::test]
#[ignore = "requires installing the exact published Axios HTTP bond"]
async fn intercepted_client_matches_published_axios_hooks_and_same_origin_redirects() {
    let module = std::env::var_os("MOLECULE_TEST_AXIOS_JS_MODULE")
        .expect("set MOLECULE_TEST_AXIOS_JS_MODULE to the published Axios bond entry");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/axios-reference.mjs");
    let foreign_calls = Arc::new(AtomicUsize::new(0));
    let foreign = service(Router::new().route(
        "/rust-foreign",
        get({
            let foreign_calls = foreign_calls.clone();
            move || async move {
                foreign_calls.fetch_add(1, Ordering::SeqCst);
            }
        }),
    ))
    .await;
    let foreign = format!("{foreign}/rust-foreign");
    let app = Router::new()
        .route(
            "/api/start",
            get(|| async {
                (
                    StatusCode::TEMPORARY_REDIRECT,
                    [("location", "/api/destination")],
                )
            }),
        )
        .route(
            "/api/foreign",
            get(move || async move { (StatusCode::TEMPORARY_REDIRECT, [("location", foreign)]) }),
        )
        .route(
            "/api/destination",
            get(|headers: HeaderMap| async move {
                let order = headers
                    .get("x-rust-order")
                    .map(|value| value.to_str().unwrap());
                axum::Json(
                    json!({"order": order, "default": headers["x-rust-default"].to_str().unwrap()}),
                )
            }),
        )
        .route("/api/compressed", get(compressed_response));
    let origin = service(app).await;
    let output = tokio::task::spawn_blocking({
        let origin = origin.clone();
        move || {
            Command::new("node")
                .arg(fixture)
                .arg(module)
                .arg(origin)
                .output()
        }
    })
    .await
    .unwrap()
    .unwrap();
    assert!(output.status.success(), "published Axios fixture failed");
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();

    let client = Intercepted::new(Config {
        base_url: Some(format!("{origin}/api")),
        headers: HeaderMap::from_iter([(
            "x-rust-default".parse().unwrap(),
            "rust-default".parse().unwrap(),
        )]),
        ..Config::default()
    })
    .unwrap();
    let first = client.add_request(|mut request| async move {
        request
            .headers_mut()
            .insert("x-rust-order", "first".parse().unwrap());
        Ok(request)
    });
    client.add_request(|mut request| async move {
        let order = request.headers().get("x-rust-order").map_or_else(
            || "second".to_owned(),
            |value| format!("{}-second", value.to_str().unwrap()),
        );
        request
            .headers_mut()
            .insert("x-rust-order", order.parse().unwrap());
        Ok(request)
    });
    let response_hook = client.add_response(|mut response| async move {
        let mut body = serde_json::from_slice::<Value>(response.body()).unwrap();
        body["hook"] = json!("rust-response");
        *response.body_mut() = serde_json::to_vec(&body).unwrap();
        Ok(response)
    });
    let request = |path, redirect| {
        Outbound::get(path)
            .extension(redirect)
            .body(Vec::new())
            .unwrap()
    };
    let followed = client
        .request(request("/start", RedirectMode::Follow), None)
        .await
        .unwrap();
    let manual = client
        .request_with_status(request("/start", RedirectMode::Manual), None)
        .await
        .unwrap();
    let compressed = client
        .request(request("/compressed", RedirectMode::Follow), None)
        .await
        .unwrap();
    first.remove();
    let rerun = client
        .request(request("/start", RedirectMode::Follow), None)
        .await
        .unwrap();
    response_hook.remove();
    let head = client
        .request(
            http::Request::head("/compressed").body(Vec::new()).unwrap(),
            None,
        )
        .await
        .unwrap();
    assert!(head.body().is_empty());
    assert_eq!(
        json!({
            "followed": response_json::<Value>(&followed),
            "manual": [json!(manual.status().as_u16()), json!(manual.headers()["location"].to_str().unwrap())],
            "compressed": [response_json::<Value>(&compressed), json!(compressed.headers().contains_key("content-encoding"))],
            "headEncoded": head.headers().contains_key("content-encoding"),
            "rerun": response_json::<Value>(&rerun),
        }),
        reference
    );

    assert_eq!(
        client
            .request(request("/foreign", RedirectMode::Follow), None)
            .await
            .unwrap_err(),
        HttpError::InvalidResponse
    );
    assert_eq!(foreign_calls.load(Ordering::SeqCst), 0);
}

async fn compressed_response(headers: HeaderMap) -> axum::response::Response {
    let accepted = headers["accept-encoding"].to_str().unwrap();
    let mut compressed = GzEncoder::new(Vec::new(), Compression::fast());
    serde_json::to_writer(
        &mut compressed,
        &json!({"acceptEncoding":accepted,"value":"rust-compressed"}),
    )
    .unwrap();
    let bytes = compressed.finish().unwrap();
    axum::response::Response::builder()
        .header("content-type", "application/json")
        .header("content-encoding", "gzip")
        .header("content-length", bytes.len())
        .body(axum::body::Body::from(bytes))
        .unwrap()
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
