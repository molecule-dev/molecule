use std::{io::Write, path::Path as FilePath, process::Command, sync::Arc, time::Duration};

use async_trait::async_trait;
use axum::body::{Body, to_bytes};
use axum::extract::Path;
use axum::http::{HeaderMap, Method, Request, Response, StatusCode};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use flate2::{Compression, write};
use molecule_api::bond::{Configure, Registry};
use molecule_api::http::{
    CredentialsMode, HTTP, HttpClient, HttpError, RedirectMode, RequestBody, RequestError,
    RequestOptions, ResponseType, request_url, response_json, response_status_text, response_text,
};
use molecule_api_http::{Fetch, ServiceClient, accepted, application_client, fetch_client, send};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const PLAIN: &[u8] = b"rust-compression-fixture";
const BROTLI: &[u8] = &[
    139, 11, 128, 114, 117, 115, 116, 45, 99, 111, 109, 112, 114, 101, 115, 115, 105, 111, 110, 45,
    102, 105, 120, 116, 117, 114, 101, 3,
];

fn gzip(bytes: &[u8]) -> Vec<u8> {
    let mut writer = write::GzEncoder::new(Vec::new(), Compression::fast());
    writer.write_all(bytes).unwrap();
    writer.finish().unwrap()
}

async fn encoded(Path(encoding): Path<String>) -> Response<Body> {
    let (coding, bytes) = match encoding.as_str() {
        "gzip" => ("gzip", gzip(PLAIN)),
        "deflate" => {
            let mut writer = write::ZlibEncoder::new(Vec::new(), Compression::fast());
            writer.write_all(PLAIN).unwrap();
            ("deflate", writer.finish().unwrap())
        }
        "raw" => {
            let mut writer = write::DeflateEncoder::new(Vec::new(), Compression::fast());
            writer.write_all(PLAIN).unwrap();
            ("deflate", writer.finish().unwrap())
        }
        "brotli" => ("br", BROTLI.to_vec()),
        "zstd" => ("zstd", zstd::encode_all(PLAIN, 0).unwrap()),
        "chained" => ("br, GZip", gzip(BROTLI)),
        "unknown" => ("br, unknown", PLAIN.to_vec()),
        _ => unreachable!("fixture coding"),
    };
    Response::builder()
        .header("content-encoding", coding)
        .header("content-length", bytes.len())
        .body(Body::from(bytes))
        .unwrap()
}

async fn redirect() -> Response<Body> {
    Response::builder()
        .status(StatusCode::TEMPORARY_REDIRECT)
        .header("location", "/service/protected")
        .body(Body::empty())
        .unwrap()
}

async fn redirected_request(request: Request<Body>) -> Json<Value> {
    let (head, body) = request.into_parts();
    Json(json!({
        "method": head.method.as_str(),
        "hasAuthorization": head.headers.contains_key("authorization"),
        "hasCookie": head.headers.contains_key("cookie"),
        "hasProviderKey": head.headers.contains_key("x-api-key"),
        "hasContentType": head.headers.contains_key("content-type"),
        "bodyLength": to_bytes(body, 1024).await.unwrap().len(),
    }))
}

#[tokio::test]
#[ignore = "requires the exact published HTTP core package"]
async fn application_fallback_matches_published_core_content_decoding() {
    let module = std::env::var_os("MOLECULE_TEST_CORE_HTTP_JS_MODULE")
        .expect("set MOLECULE_TEST_CORE_HTTP_JS_MODULE to the exact package entry");
    let fixture = FilePath::new(env!("CARGO_MANIFEST_DIR")).join("tests/core-http-reference.mjs");
    let router = Router::new()
        .route("/encoding/{mode}", get(encoded))
        .route(
            "/method",
            any(|request: Request<Body>| async move { Json(request.method().as_str().to_owned()) }),
        )
        .route(
            "/encoding-header",
            get(|headers: HeaderMap| async move {
                Json(headers["accept-encoding"].to_str().unwrap().to_owned())
            }),
        )
        .route(
            "/refusal",
            get(|| async {
                let body = gzip(br#"{"error":"rust-fixture-refusal"}"#);
                Response::builder()
                    .status(StatusCode::UNPROCESSABLE_ENTITY)
                    .header("content-encoding", "gzip")
                    .header("content-length", body.len())
                    .body(Body::from(body))
                    .unwrap()
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let output = tokio::task::spawn_blocking({
        let base = base.clone();
        move || {
            Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .arg(fixture)
                .arg(module)
                .arg(base)
                .output()
        }
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "published HTTP core fixture failed"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();

    let registry = Registry::default();
    let client = application_client(&registry).unwrap();
    let options = || RequestOptions {
        base_url: Some(base.clone()),
        ..RequestOptions::default()
    };
    let mut encodings = Vec::new();
    for mode in ["gzip", "deflate", "brotli", "zstd", "chained"] {
        let reply = client
            .get(&format!("/encoding/{mode}"), options())
            .await
            .unwrap();
        assert_eq!(reply.body(), PLAIN);
        encodings.push(json!([
            response_text(&reply),
            reply.headers()["content-encoding"].to_str().unwrap(),
            reply.headers()["content-length"].to_str().unwrap(),
        ]));
    }
    let refused = client.get("/refusal", options()).await.unwrap_err();
    let refused = refused.response().unwrap();
    let advertised = client.get("/encoding-header", options()).await.unwrap();
    let mut range = options();
    range.headers.insert("range", "bytes=0-9".parse().unwrap());
    let ranged = client.get("/encoding-header", range).await.unwrap();
    let normalized = client
        .request(
            "pOsT".parse().unwrap(),
            "/method",
            RequestBody::Text("rust-method".into()),
            options(),
        )
        .await
        .unwrap();
    let mut refusals = Vec::new();
    for (method, body) in [
        ("CONNECT", RequestBody::Empty),
        ("tRaCe", RequestBody::Empty),
        ("TRACK", RequestBody::Empty),
        ("gEt", RequestBody::Text(String::new())),
    ] {
        let result = client
            .request(method.parse().unwrap(), "/method", body, options())
            .await;
        refusals.push(matches!(
            result,
            Err(RequestError::Transport(HttpError::InvalidRequest))
        ));
    }
    assert!(refusals.iter().all(|refused| *refused));
    assert_eq!(
        json!({
            "bonded": client.has_client(),
            "encodings": encodings,
            "refusal": [
                refused.status().as_u16(),
                response_status_text(refused),
                response_json::<Value>(refused).unwrap(),
                refused.headers()["content-encoding"].to_str().unwrap(),
            ],
            "advertised": response_json::<Value>(&advertised).unwrap(),
            "rangeAdvertised": response_json::<Value>(&ranged).unwrap(),
            "normalized": response_json::<Value>(&normalized).unwrap(),
            "refusals": refusals,
        }),
        reference,
    );
    server.abort();
}

#[tokio::test]
#[ignore = "requires installing the exact published HTTP fetch bond"]
async fn fetch_wire_matches_published_query_header_and_text_decoding() {
    let module = std::env::var_os("MOLECULE_TEST_FETCH_JS_MODULE")
        .expect("set MOLECULE_TEST_FETCH_JS_MODULE to the exact package entry");
    let fixture = FilePath::new(env!("CARGO_MANIFEST_DIR")).join("tests/fetch-reference.mjs");
    let router = Router::new()
        .route(
            "/echo",
            any(|request: Request<Body>| async {
                let (parts, body) = request.into_parts();
                let body = to_bytes(body, 1024).await.unwrap();
                Json(json!({
                    "query": parts.uri.query(),
                    "contentType": parts.headers.get("content-type").map(|header| header.to_str().unwrap()),
                    "method": parts.method.as_str(),
                    "body": String::from_utf8_lossy(&body),
                }))
            }),
        )
        .route("/text", get(|| async { b"\xef\xbb\xbfrust-text\xff".to_vec() }))
        .route("/json", get(|| async { b"\xef\xbb\xbf{\"rust\":true}".to_vec() }))
        .route("/json-replacement", get(|| async { b"{\"value\":\"rust-\xff\"}".to_vec() }))
        .route("/empty", get(|| async { StatusCode::NO_CONTENT }))
        .route("/binary", get(|| async { vec![0, 127, 255] }))
        .route("/encoding/{mode}", get(encoded))
        .route(
            "/accepted-encodings",
            get(|headers: HeaderMap| async move {
                let encoding = headers.get("accept-encoding").unwrap().to_str().unwrap();
                Json(encoding.to_owned())
            }),
        )
        .route(
            "/refusal",
            get(|| async {
                (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    [("x-rust-result", "refusal")],
                    Json(json!({"error":"rust-fixture-refusal"})),
                )
            }),
        )
        .route(
            "/redirect",
            get(|| async { (StatusCode::FOUND, [("location", "/echo")]) }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let reason_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let reason_url = format!("http://{}/", reason_listener.local_addr().unwrap());
    let reason_server = tokio::spawn(async move {
        for _ in 0..2 {
            let (mut stream, _) = reason_listener.accept().await.unwrap();
            let mut headers = Vec::new();
            while !headers.ends_with(b"\r\n\r\n") && headers.len() < 4096 {
                headers.push(stream.read_u8().await.unwrap());
            }
            stream.write_all(b"HTTP/1.1 418 Rust Fixture Reason\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").await.unwrap();
        }
    });
    let output = tokio::task::spawn_blocking({
        let base = base.clone();
        let reason_url = reason_url.clone();
        move || {
            Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .arg(fixture)
                .arg(module)
                .arg(base)
                .arg(reason_url)
                .output()
        }
    })
    .await
    .unwrap()
    .unwrap();
    assert!(output.status.success(), "published fetch fixture failed");
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();

    let registry = Registry::default();
    let client = fetch_client(&registry).unwrap();
    let options = || RequestOptions {
        base_url: Some(base.clone()),
        ..RequestOptions::default()
    };
    let mut post = options();
    post.query.push(("rust name".into(), "a/b &~!'()*é".into()));
    let echoed = client
        .post(
            "/echo?existing=1",
            RequestBody::Text("rust-request".into()),
            post,
        )
        .await
        .unwrap();
    let mut explicit = options();
    explicit
        .headers
        .insert("content-type", "application/rust+json".parse().unwrap());
    let exact_header = client.get("/echo", explicit).await.unwrap();
    let text = client.get("/text", options()).await.unwrap();
    let document = client.get("/json", options()).await.unwrap();
    let replacement = client.get("/json-replacement", options()).await.unwrap();
    let empty = client.get("/empty", options()).await.unwrap();
    let binary = client.get("/binary", options()).await.unwrap();
    let error = client.get("/refusal", options()).await.unwrap_err();
    let refusal = error.response().unwrap();
    let reason_error = client
        .get(&reason_url, RequestOptions::default())
        .await
        .unwrap_err();
    let reason = reason_error.response().unwrap();
    assert_eq!(response_status_text(reason), "Rust Fixture Reason");
    assert!(!reason_error.to_string().contains("Rust Fixture Reason"));
    let redirect = client.get("/redirect", options()).await.unwrap();
    let manual = client
        .get(
            "/redirect",
            RequestOptions {
                redirect: RedirectMode::Manual,
                ..options()
            },
        )
        .await
        .unwrap_err();
    let manual = manual.response().unwrap();
    let mut encodings = Vec::new();
    for mode in [
        "gzip", "deflate", "raw", "brotli", "zstd", "chained", "unknown",
    ] {
        let encoded = client
            .get(&format!("/encoding/{mode}"), options())
            .await
            .unwrap();
        assert_eq!(encoded.body(), PLAIN);
        encodings.push(json!([
            response_text(&encoded),
            encoded.headers()["content-encoding"].to_str().unwrap(),
            encoded.headers()["content-length"].to_str().unwrap(),
        ]));
    }
    let advertised = client.get("/accepted-encodings", options()).await.unwrap();
    let mut range = options();
    range.headers.insert("range", "bytes=0-3".parse().unwrap());
    let ranged = client.get("/accepted-encodings", range).await.unwrap();
    let normalized = client
        .request(
            Method::from_bytes(b"pOsT").unwrap(),
            "/echo",
            RequestBody::Text("rust-normalized-method".into()),
            options(),
        )
        .await
        .unwrap();
    let mut method_refusals = Vec::new();
    for method in ["CONNECT", "tRaCe", "TRACK"] {
        let result = client
            .request(
                method.parse().unwrap(),
                "/echo",
                RequestBody::Empty,
                options(),
            )
            .await;
        method_refusals.push(matches!(
            result,
            Err(RequestError::Transport(HttpError::InvalidRequest))
        ));
    }
    let result = client
        .request(
            "gEt".parse().unwrap(),
            "/echo",
            RequestBody::Text(String::new()),
            options(),
        )
        .await;
    method_refusals.push(matches!(
        result,
        Err(RequestError::Transport(HttpError::InvalidRequest))
    ));
    assert!(method_refusals.iter().all(|refused| *refused));
    assert_eq!(
        json!({
            "echoed": response_json::<Value>(&echoed).unwrap(),
            "explicit": response_json::<Value>(&exact_header).unwrap(),
            "text": response_text(&text),
            "document": response_json::<Value>(&document).unwrap(),
            "replacement": response_json::<Value>(&replacement).unwrap(),
            "empty": response_json::<Value>(&empty).unwrap(),
            "binary": binary.body(),
            "refusal": [json!(refusal.status().as_u16()), json!(refusal.headers()["x-rust-result"].to_str().unwrap()), json!(response_json::<Value>(refusal).unwrap())],
            "statusText": [response_status_text(refusal), response_status_text(reason)],
            "redirect": response_json::<Value>(&redirect).unwrap(),
            "manual": [json!(manual.status().as_u16()), json!(manual.headers()["location"].to_str().unwrap())],
            "encodings": encodings,
            "advertised": response_json::<Value>(&advertised).unwrap(),
            "rangeAdvertised": response_json::<Value>(&ranged).unwrap(),
            "normalized": response_json::<Value>(&normalized).unwrap(),
            "methodRefusals": method_refusals,
        }),
        reference
    );
    reason_server.await.unwrap();
    server.abort();
}

#[tokio::test]
async fn fetch_decodes_within_the_body_limit_and_preserves_other_transports() {
    let expanded = vec![b'x'; 16 * 1024 * 1024 + 1];
    let compressed = gzip(&expanded);
    let app = Router::new().route(
        "/rust-bounded",
        get(move || async move { ([("content-encoding", "gzip")], compressed) }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let registry = Registry::default();
    let options = || RequestOptions {
        base_url: Some(base_url.clone()),
        ..RequestOptions::default()
    };
    for client in [fetch_client(&registry), application_client(&registry)] {
        let error = client
            .unwrap()
            .get("/rust-bounded", options())
            .await
            .unwrap_err();
        assert!(matches!(
            error,
            RequestError::Transport(HttpError::InvalidResponse)
        ));
    }
    let request = Request::get(format!("{base_url}/rust-bounded"))
        .body(Vec::new())
        .unwrap();
    let raw = Fetch::new(Duration::from_secs(3))
        .unwrap()
        .request(request, None)
        .await
        .unwrap();
    assert!(raw.body().starts_with(&[0x1f, 0x8b]));
    assert_eq!(raw.headers()["content-encoding"], "gzip");
    server.abort();
}

#[tokio::test]
async fn application_redirects_preserve_methods_and_do_not_forward_credentials_across_origins() {
    let foreign = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let foreign_url = format!("http://{}/rust-destination", foreign.local_addr().unwrap());
    let foreign_app = Router::new().route("/rust-destination", any(redirected_request));
    let foreign_server =
        tokio::spawn(async move { axum::serve(foreign, foreign_app).await.unwrap() });
    let local_app =
        Router::new()
            .route("/rust-destination", any(redirected_request))
            .route(
                "/rust-keep",
                post(|| async {
                    (
                        StatusCode::TEMPORARY_REDIRECT,
                        [("location", "./rust-destination#client-only")],
                    )
                }),
            )
            .route(
                "/rust-rewrite",
                post(|| async { (StatusCode::FOUND, [("location", "/rust-destination")]) }),
            )
            .route(
                "/rust-cross",
                get(move || async move {
                    (StatusCode::PERMANENT_REDIRECT, [("location", foreign_url)])
                }),
            )
            .route(
                "/rust-loop",
                get(|| async { (StatusCode::FOUND, [("location", "/rust-loop")]) }),
            );
    let local = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_url = format!("http://{}", local.local_addr().unwrap());
    let local_server = tokio::spawn(async move { axum::serve(local, local_app).await.unwrap() });
    let registry = Registry::default();
    let client = application_client(&registry).unwrap();
    let options = || {
        let mut headers = HeaderMap::new();
        for (name, value) in [
            ("authorization", "Bearer rust-fixture"),
            ("cookie", "rust-fixture=1"),
            ("x-api-key", "rust-fixture-key"),
        ] {
            headers.insert(name, value.parse().unwrap());
        }
        RequestOptions {
            base_url: Some(local_url.clone()),
            headers,
            ..RequestOptions::default()
        }
    };
    let kept = client
        .post(
            "/rust-keep",
            RequestBody::Text("rust-data".into()),
            options(),
        )
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&kept).unwrap().unwrap(),
        json!({
            "method":"POST", "hasAuthorization":true, "hasCookie":true,
            "hasProviderKey":true, "hasContentType":true, "bodyLength":9,
        })
    );
    assert_eq!(request_url(&kept).unwrap().path(), "/rust-keep");
    let rewritten = client
        .post(
            "/rust-rewrite",
            RequestBody::Text("rust-data".into()),
            options(),
        )
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&rewritten).unwrap().unwrap(),
        json!({
            "method":"GET", "hasAuthorization":true, "hasCookie":true,
            "hasProviderKey":true, "hasContentType":false, "bodyLength":0,
        })
    );
    let crossed = client.get("/rust-cross", options()).await.unwrap();
    assert_eq!(
        response_json::<Value>(&crossed).unwrap().unwrap(),
        json!({
            "method":"GET", "hasAuthorization":false, "hasCookie":false,
            "hasProviderKey":false, "hasContentType":false, "bodyLength":0,
        })
    );
    assert!(matches!(
        client.get("/rust-loop", options()).await,
        Err(RequestError::Transport(HttpError::Unavailable))
    ));
    local_server.abort();
    foreign_server.abort();
}

#[tokio::test]
async fn application_redirect_modes_preserve_manual_responses_and_refuse_error_mode() {
    let app = Router::new()
        .route(
            "/rust-redirect",
            get(|| async {
                (
                    StatusCode::FOUND,
                    [("location", "/rust-destination")],
                    Json(json!({"reason": "rust-redirect"})),
                )
            }),
        )
        .route("/rust-destination", get(|| async { "rust-destination" }))
        .route("/rust-locationless", get(|| async { StatusCode::FOUND }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let registry = Registry::default();
    let client = application_client(&registry).unwrap();
    let options = |redirect| RequestOptions {
        base_url: Some(origin.clone()),
        redirect,
        ..RequestOptions::default()
    };

    let followed = client
        .get("/rust-redirect", options(RedirectMode::Follow))
        .await
        .unwrap();
    assert_eq!(response_text(&followed), "rust-destination");

    let manual = client
        .get("/rust-redirect", options(RedirectMode::Manual))
        .await
        .unwrap_err();
    let response = manual.response().unwrap();
    assert_eq!(response.status(), StatusCode::FOUND);
    assert_eq!(response.headers()["location"], "/rust-destination");
    assert_eq!(request_url(response).unwrap().path(), "/rust-redirect");
    assert_eq!(
        response_json::<Value>(response).unwrap().unwrap(),
        json!({"reason": "rust-redirect"})
    );

    for path in ["/rust-redirect", "/rust-locationless"] {
        assert!(matches!(
            client.get(path, options(RedirectMode::Error)).await,
            Err(RequestError::Transport(HttpError::Unavailable))
        ));
    }
    server.abort();
}

struct RefusingClient;

#[async_trait]
impl HttpClient for RefusingClient {
    async fn request(
        &self,
        _request: Request<Vec<u8>>,
        _timeout: Option<Duration>,
    ) -> Result<Response<Vec<u8>>, HttpError> {
        Err(HttpError::Rejected(418))
    }
}

#[tokio::test]
async fn application_http_dispatches_all_verbs_with_scoped_fallback_and_cancellation() {
    let app = Router::new()
        .route(
            "/rust-api/echo",
            any(|request: Request<Body>| async {
                let (head, data) = request.into_parts();
                let body = to_bytes(data, 1024).await.unwrap();
                Json(json!({
                    "method": head.method.as_str(),
                    "query": head.uri.query(),
                    "contentTypes": head.headers.get_all("content-type").iter()
                        .map(|value| value.to_str().unwrap()).collect::<Vec<_>>(),
                    "body": String::from_utf8_lossy(&body),
                }))
            }),
        )
        .route("/rust-api/empty", get(|| async { StatusCode::NO_CONTENT }))
        .route("/rust-api/text", get(|| async { "rust-text" }))
        .route(
            "/rust-api/refusal",
            get(|| async {
                (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    [("x-rust-fixture", "refusal")],
                    Json(json!({"error": "rust-private-fixture"})),
                )
            }),
        )
        .route(
            "/rust-api/slow",
            get(|| async { std::future::pending::<()>().await }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/rust-api", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let registry = Registry::default();
    let client = application_client(&registry).unwrap();
    let options = || RequestOptions {
        base_url: Some(endpoint.clone()),
        ..RequestOptions::default()
    };
    assert!(!client.has_client());
    let mut json_options = options();
    json_options
        .query
        .push(("rust name".into(), "rust a/b&é".into()));
    json_options
        .headers
        .insert("content-type", "application/rust+json".parse().unwrap());
    let reply = client
        .post(
            "/echo?existing=1#rust-client-only",
            RequestBody::Json(json!({"value":"rust-data"})),
            json_options,
        )
        .await
        .unwrap();
    assert_eq!(
        request_url(&reply).unwrap().fragment(),
        Some("rust-client-only")
    );
    let reply: Value = response_json(&reply).unwrap().unwrap();
    assert_eq!(
        reply,
        json!({
            "method": "POST",
            "query": "existing=1&rust%20name=rust%20a%2Fb%26%C3%A9",
            "contentTypes": ["application/rust+json"],
            "body": r#"{"value":"rust-data"}"#,
        })
    );
    let reply = client
        .put("/echo", RequestBody::Json(json!({"value":true})), options())
        .await
        .unwrap();
    let reply: Value = response_json(&reply).unwrap().unwrap();
    assert_eq!(reply["method"], "PUT");
    assert_eq!(reply["contentTypes"], json!(["application/json"]));
    let reply = client
        .patch("/echo", RequestBody::Text("rust-text".into()), options())
        .await
        .unwrap();
    let reply: Value = response_json(&reply).unwrap().unwrap();
    assert_eq!(reply["method"], "PATCH");
    assert_eq!(reply["body"], "rust-text");
    let reply = client
        .delete("/echo", RequestBody::Bytes(b"rust-raw".to_vec()), options())
        .await
        .unwrap();
    let reply: Value = response_json(&reply).unwrap().unwrap();
    assert_eq!(reply["method"], "DELETE");
    assert_eq!(reply["body"], "rust-raw");
    let reply = client.get("/echo", options()).await.unwrap();
    assert_eq!(
        response_json::<Value>(&reply).unwrap().unwrap()["method"],
        "GET"
    );
    for method in [Method::GET, Method::HEAD] {
        assert!(matches!(
            client
                .request(
                    method,
                    "/echo",
                    RequestBody::Text("rust-text".into()),
                    options()
                )
                .await,
            Err(RequestError::Transport(HttpError::InvalidRequest))
        ));
    }
    let reply = client
        .request(Method::OPTIONS, "/echo", RequestBody::Empty, options())
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&reply).unwrap().unwrap()["method"],
        "OPTIONS"
    );
    let reply = client.get("/empty", options()).await.unwrap();
    assert_eq!(response_json::<Value>(&reply), Ok(None));
    let reply = client.get("/text", options()).await.unwrap();
    assert_eq!(response_text(&reply), "rust-text");
    assert_eq!(request_url(&reply).unwrap().path(), "/rust-api/text");
    assert_eq!(
        response_json::<Value>(&reply),
        Err(HttpError::InvalidResponse)
    );
    let empty_base = RequestOptions {
        base_url: Some(String::new()),
        ..RequestOptions::default()
    };
    let reply = client
        .get(&format!("{endpoint}/text"), empty_base)
        .await
        .unwrap();
    assert_eq!(response_text(&reply), "rust-text");
    let refusal = client.get("/refusal", options()).await.unwrap_err();
    assert_eq!(refusal.to_string(), "HTTP 422: Unprocessable Entity");
    assert!(!format!("{refusal:?}").contains("rust-private-fixture"));
    let response = refusal.response().unwrap();
    assert_eq!(request_url(response).unwrap().path(), "/rust-api/refusal");
    assert_eq!(response.headers()["x-rust-fixture"], "refusal");
    assert_eq!(
        response_json::<Value>(response).unwrap().unwrap()["error"],
        "rust-private-fixture"
    );

    let mut timeout = options();
    timeout.timeout = Some(Duration::from_millis(10));
    assert!(matches!(
        client.get("/slow", timeout).await,
        Err(RequestError::Transport(HttpError::TimedOut))
    ));
    let cancelled = options();
    let signal = cancelled.cancel.clone();
    let (reply, ()) = tokio::join!(client.get("/slow", cancelled), async {
        tokio::time::sleep(Duration::from_millis(10)).await;
        signal.cancel();
    });
    assert!(matches!(reply, Err(RequestError::Cancelled)));

    let fallback = client.client();
    let refused: Arc<dyn HttpClient> = Arc::new(RefusingClient);
    client.set_client(refused.clone()).unwrap();
    assert!(client.has_client());
    assert!(matches!(
        client.get("/echo", options()).await,
        Err(RequestError::Transport(HttpError::Rejected(418)))
    ));
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(client.set_client(Arc::new(RefusingClient)).is_err());
    let former = client.replace_client(fallback.clone()).unwrap();
    assert!(Arc::ptr_eq(&former, &refused));
    assert!(Arc::ptr_eq(&client.client(), &fallback));
    assert_eq!(
        client.get("/echo", options()).await.unwrap().status(),
        StatusCode::OK
    );
    assert!(
        !application_client(&Registry::default())
            .unwrap()
            .has_client()
    );
    server.abort();
}

#[tokio::test]
async fn requests_keep_methods_bytes_status_and_path_segments() {
    let app = Router::new()
        .route(
            "/service/echo",
            post(|bytes: axum::body::Bytes| async move {
                (StatusCode::CREATED, [("x-rust-fixture", "echo")], bytes)
            }),
        )
        .route(
            "/service/items/{id}",
            get(|Path(id): Path<String>| async move { id }),
        )
        .route("/service/redirect", get(redirect))
        .route(
            "/service/protected",
            get(|headers: HeaderMap| async move {
                if headers.contains_key("authorization") {
                    StatusCode::OK
                } else {
                    StatusCode::UNAUTHORIZED
                }
            }),
        )
        .route(
            "/service/slow",
            get(|| async {
                tokio::time::sleep(Duration::from_secs(2)).await;
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/service", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let registry = Registry::default();
    registry.bond(
        HTTP,
        std::sync::Arc::new(Fetch::new(Duration::from_secs(5)).unwrap()),
    );
    let client = registry.require(HTTP).unwrap();
    let request = Request::post(format!("{endpoint}/echo"))
        .body(vec![0, 3, 250])
        .unwrap();
    let response = client.request(request, None).await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(response.headers()["x-rust-fixture"], "echo");
    assert_eq!(response.body(), &[0, 3, 250]);
    let slow = Request::get(format!("{endpoint}/slow"))
        .body(Vec::new())
        .unwrap();
    assert_eq!(
        client
            .request(slow, Some(Duration::from_millis(10)))
            .await
            .unwrap_err(),
        HttpError::TimedOut
    );

    let service = ServiceClient::new(
        &endpoint,
        Some((http::header::AUTHORIZATION, "Bearer rust-fixture".into())),
        Duration::from_secs(5),
    )
    .unwrap();
    let request = service
        .request(Method::GET, &["items", "rust-a/b?c"])
        .unwrap();
    let response = accepted(send(request).await.unwrap()).unwrap();
    assert_eq!(
        molecule_api_http::body(response).await.unwrap(),
        b"rust-a/b?c"
    );
    let request = service.request(Method::GET, &["redirect"]).unwrap();
    let response = send(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT);
    let request = service.request(Method::GET, &["protected"]).unwrap();
    assert_eq!(send(request).await.unwrap().status(), StatusCode::OK);
    assert!(matches!(
        service.request(Method::GET, &[".."]),
        Err(HttpError::InvalidRequest)
    ));
    task.abort();
}

#[tokio::test]
async fn fetch_client_decodes_encodings_bom_reason_phrases_and_normalizes_methods() {
    let router = Router::new()
        .route("/encoding/{mode}", get(encoded))
        .route(
            "/echo",
            any(|request: Request<Body>| async {
                let (parts, body) = request.into_parts();
                let body = to_bytes(body, 1024).await.unwrap();
                Json(json!({
                    "query": parts.uri.query(),
                    "contentType": parts.headers.get("content-type").map(|header| header.to_str().unwrap()),
                    "acceptEncoding": parts.headers.get("accept-encoding").map(|header| header.to_str().unwrap()),
                    "method": parts.method.as_str(),
                    "body": String::from_utf8_lossy(&body),
                }))
            }),
        )
        .route("/bom-json", get(|| async { b"\xef\xbb\xbf{\"ok\":true}".to_vec() }))
        .route("/bom-text", get(|| async { b"\xef\xbb\xbfhello-\xff".to_vec() }))
        .route(
            "/gzip-error",
            get(|| async {
                let body = gzip(br#"{"error":"bad-input"}"#);
                Response::builder()
                    .status(StatusCode::UNPROCESSABLE_ENTITY)
                    .header("content-encoding", "gzip")
                    .header("content-length", body.len())
                    .body(Body::from(body))
                    .unwrap()
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let reason_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let reason_url = format!("http://{}/", reason_listener.local_addr().unwrap());
    let reason_server = tokio::spawn(async move {
        let (mut stream, _) = reason_listener.accept().await.unwrap();
        let mut headers = Vec::new();
        while !headers.ends_with(b"\r\n\r\n") && headers.len() < 4096 {
            headers.push(stream.read_u8().await.unwrap());
        }
        stream
            .write_all(b"HTTP/1.1 418 Custom Reason\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
            .await
            .unwrap();
    });

    let registry = Registry::default();
    let client = fetch_client(&registry).unwrap();
    let options = || RequestOptions {
        base_url: Some(base.clone()),
        ..RequestOptions::default()
    };

    // Fetch defaults: Content-Type: application/json and URLSearchParams query encoding.
    let mut query_opts = options();
    query_opts.query.push(("a b".into(), "1+2".into()));
    let echoed = client.get("/echo?x=0", query_opts).await.unwrap();
    let payload: Value = response_json(&echoed).unwrap().unwrap();
    assert_eq!(payload["contentType"], "application/json");
    assert_eq!(payload["query"], "x=0&a+b=1%2B2");
    assert_eq!(payload["acceptEncoding"], "gzip, deflate");

    // Range requests advertise identity.
    let mut range_opts = options();
    range_opts
        .headers
        .insert("range", "bytes=0-3".parse().unwrap());
    let ranged = client.get("/echo", range_opts).await.unwrap();
    assert_eq!(
        response_json::<Value>(&ranged).unwrap().unwrap()["acceptEncoding"],
        "identity"
    );

    // All encodings decoded and content-encoding preserved in fetch mode.
    for mode in [
        "gzip", "deflate", "raw", "brotli", "zstd", "chained", "unknown",
    ] {
        let reply = client
            .get(&format!("/encoding/{mode}"), options())
            .await
            .unwrap();
        assert_eq!(reply.body(), PLAIN);
        assert!(reply.headers().contains_key("content-encoding"));
    }

    // BOM stripping & lossy UTF-8.
    let bom_json = client.get("/bom-json", options()).await.unwrap();
    assert_eq!(
        response_json::<Value>(&bom_json).unwrap().unwrap(),
        json!({"ok": true})
    );
    let bom_text = client.get("/bom-text", options()).await.unwrap();
    assert_eq!(response_text(&bom_text), "hello-\u{fffd}");

    // Gzipped error response body is decoded cleanly.
    let err = client.get("/gzip-error", options()).await.unwrap_err();
    let err_resp = err.response().unwrap();
    assert_eq!(err_resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        response_json::<Value>(err_resp).unwrap().unwrap(),
        json!({"error": "bad-input"})
    );

    // HTTP/1 custom reason phrase is preserved on response_status_text without leaking into Display.
    let reason_err = client
        .get(&reason_url, RequestOptions::default())
        .await
        .unwrap_err();
    assert_eq!(
        response_status_text(reason_err.response().unwrap()),
        "Custom Reason"
    );
    assert!(!reason_err.to_string().contains("Custom Reason"));

    // Method normalization and forbidden method rejection.
    let normalized = client
        .request(
            Method::from_bytes(b"pOsT").unwrap(),
            "/echo",
            RequestBody::Text("ok".into()),
            options(),
        )
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&normalized).unwrap().unwrap()["method"],
        "POST"
    );
    for method in ["CONNECT", "tRaCe", "TRACK"] {
        assert!(matches!(
            client
                .request(
                    method.parse().unwrap(),
                    "/echo",
                    RequestBody::Empty,
                    options()
                )
                .await,
            Err(RequestError::Transport(HttpError::InvalidRequest))
        ));
    }

    // Standalone Fetch::fetch_provider can be bonded directly into a Registry.
    let provider = Arc::new(Fetch::fetch_provider(Duration::from_secs(5)).unwrap());
    client.set_client(provider).unwrap();
    let bonded = client.get("/encoding/gzip", options()).await.unwrap();
    assert_eq!(bonded.body(), PLAIN);
    assert!(bonded.headers().contains_key("content-encoding"));

    reason_server.await.unwrap();
    server.abort();
}

#[tokio::test]
async fn application_http_core_wire_content_type_response_types_malformed_json_and_error_helpers() {
    let foreign_app = Router::new().route(
        "/echo",
        any(|request: Request<Body>| async {
            let (parts, _) = request.into_parts();
            Json(json!({
                "method": parts.method.as_str(),
                "hasCookie": parts.headers.contains_key("cookie"),
                "hasAuthorization": parts.headers.contains_key("authorization"),
            }))
        }),
    );
    let foreign_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let foreign_base = format!("http://{}", foreign_listener.local_addr().unwrap());
    let foreign_server =
        tokio::spawn(async move { axum::serve(foreign_listener, foreign_app).await.unwrap() });
    let cross_target = format!("{foreign_base}/echo");

    let app =
        Router::new()
            .route(
                "/echo",
                any(|request: Request<Body>| async {
                    let (parts, data) = request.into_parts();
                    let body = to_bytes(data, 1024).await.unwrap();
                    Json(json!({
                        "method": parts.method.as_str(),
                        "query": parts.uri.query(),
                        "contentTypes": parts
                            .headers
                            .get_all("content-type")
                            .iter()
                            .map(|value| value.to_str().unwrap())
                            .collect::<Vec<_>>(),
                        "hasCookie": parts.headers.contains_key("cookie"),
                        "hasAuthorization": parts.headers.contains_key("authorization"),
                        "body": String::from_utf8_lossy(&body),
                    }))
                }),
            )
            .route(
                "/json-valid",
                get(|| async { Json(json!({"ok": true, "items": [1, 2]})) }),
            )
            .route(
                "/json-bom",
                get(|| async { b"\xef\xbb\xbf{\"bom\":true}".to_vec() }),
            )
            .route(
                "/json-gzip",
                get(|| async {
                    let body = gzip(br#"{"compressed":true}"#);
                    Response::builder()
                        .header("content-encoding", "gzip")
                        .header("content-length", body.len())
                        .body(Body::from(body))
                        .unwrap()
                }),
            )
            .route("/json-null", get(|| async { "null" }))
            .route("/json-empty", get(|| async { "" }))
            .route("/json-bom-only", get(|| async { b"\xef\xbb\xbf".to_vec() }))
            .route("/no-content", get(|| async { StatusCode::NO_CONTENT }))
            .route("/malformed", get(|| async { "{not valid json" }))
            .route(
                "/malformed-gzip",
                get(|| async {
                    let body = gzip(b"{not valid json");
                    Response::builder()
                        .header("content-encoding", "gzip")
                        .header("content-length", body.len())
                        .body(Body::from(body))
                        .unwrap()
                }),
            )
            .route("/binary", get(|| async { vec![0x00, 0x7f, 0xff, 0xfe] }))
            .route(
                "/error-text",
                get(|| async {
                    (
                        StatusCode::UNPROCESSABLE_ENTITY,
                        [("content-type", "text/plain")],
                        "plain refusal",
                    )
                }),
            )
            .route(
                "/multi-cookie",
                get(|| async {
                    Response::builder()
                        .header("set-cookie", "a=1")
                        .header("set-cookie", "b=2")
                        .body(Body::from("{}"))
                        .unwrap()
                }),
            )
            .route(
                "/same-redirect",
                get(|| async { (StatusCode::TEMPORARY_REDIRECT, [("location", "/echo")]) }),
            )
            .route(
                "/cross-redirect",
                get(move || async move {
                    (StatusCode::TEMPORARY_REDIRECT, [("location", cross_target)])
                }),
            )
            .route(
                "/slow",
                get(|| async {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    StatusCode::OK
                }),
            );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let stalled_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let stalled_url = format!("http://{}/stalled", stalled_listener.local_addr().unwrap());
    let stalled_server = tokio::spawn(async move {
        if let Ok((mut stream, _)) = stalled_listener.accept().await {
            let mut headers = Vec::new();
            while !headers.ends_with(b"\r\n\r\n") && headers.len() < 4096 {
                if let Ok(byte) = stream.read_u8().await {
                    headers.push(byte);
                } else {
                    return;
                }
            }
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial")
                .await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    });

    let registry = Registry::default();
    let client = application_client(&registry).unwrap();
    let options = || RequestOptions {
        base_url: Some(base.clone()),
        ..RequestOptions::default()
    };

    // Content-Type preservation (lowercase, custom media types, raw string, default JSON, GET omits).
    let mut lower_ct = options();
    lower_ct
        .headers
        .insert("content-type", "application/json".parse().unwrap());
    let seen = client
        .put(
            "/echo",
            RequestBody::Json(json!({"enabled": true})),
            lower_ct,
        )
        .await
        .unwrap();
    let seen = response_json::<Value>(&seen).unwrap().unwrap();
    assert_eq!(seen["contentTypes"], json!(["application/json"]));
    assert_eq!(seen["body"], r#"{"enabled":true}"#);

    let default_json = client
        .put("/echo", RequestBody::Json(json!({"id": 1})), options())
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&default_json).unwrap().unwrap()["contentTypes"],
        json!(["application/json"])
    );

    let mut merge_patch = options();
    merge_patch.headers.insert(
        "content-type",
        "application/merge-patch+json".parse().unwrap(),
    );
    let seen = client
        .patch(
            "/echo",
            RequestBody::Json(json!({"name": "x"})),
            merge_patch,
        )
        .await
        .unwrap();
    let seen = response_json::<Value>(&seen).unwrap().unwrap();
    assert_eq!(
        seen["contentTypes"],
        json!(["application/merge-patch+json"])
    );
    assert_eq!(seen["body"], r#"{"name":"x"}"#);

    let mut form_opts = options();
    form_opts.headers.insert(
        "content-type",
        "application/x-www-form-urlencoded".parse().unwrap(),
    );
    let seen = client
        .post("/echo", RequestBody::Text("a=1&b=2".into()), form_opts)
        .await
        .unwrap();
    let seen = response_json::<Value>(&seen).unwrap().unwrap();
    assert_eq!(
        seen["contentTypes"],
        json!(["application/x-www-form-urlencoded"])
    );
    assert_eq!(seen["body"], "a=1&b=2");

    let text_default = client
        .post("/echo", RequestBody::Text("hello".into()), options())
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&text_default).unwrap().unwrap()["contentTypes"],
        json!(["text/plain;charset=UTF-8"])
    );

    let get_default = client.get("/echo", options()).await.unwrap();
    assert_eq!(
        response_json::<Value>(&get_default).unwrap().unwrap()["contentTypes"],
        json!([])
    );

    // ResponseType::Json accepts valid/BOM/gzip/null/empty/204 and rejects malformed non-empty JSON.
    let json_opts = || RequestOptions {
        response_type: Some(ResponseType::Json),
        ..options()
    };
    let valid = client.get("/json-valid", json_opts()).await.unwrap();
    assert_eq!(
        valid.extensions().get::<ResponseType>(),
        Some(&ResponseType::Json)
    );
    assert_eq!(
        response_json::<Value>(&valid),
        Ok(Some(json!({"ok": true, "items": [1, 2]})))
    );
    let bom = client.get("/json-bom", json_opts()).await.unwrap();
    assert_eq!(response_json::<Value>(&bom), Ok(Some(json!({"bom": true}))));
    let gzipped = client.get("/json-gzip", json_opts()).await.unwrap();
    assert_eq!(
        response_json::<Value>(&gzipped),
        Ok(Some(json!({"compressed": true})))
    );
    for empty_path in ["/json-null", "/json-empty", "/json-bom-only", "/no-content"] {
        let reply = client.get(empty_path, json_opts()).await.unwrap();
        assert_eq!(response_json::<Value>(&reply), Ok(None));
    }
    for bad_path in ["/malformed", "/malformed-gzip"] {
        let err = client.get(bad_path, json_opts()).await.unwrap_err();
        assert!(matches!(
            err,
            RequestError::Transport(HttpError::InvalidResponse)
        ));
        assert!(!err.is_timeout());
        assert!(!err.is_cancelled());
    }
    let err_422 = client.get("/error-text", json_opts()).await.unwrap_err();
    let resp_422 = err_422.response().unwrap();
    assert_eq!(resp_422.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(response_text(resp_422), "plain refusal");
    assert_eq!(
        response_json::<Value>(resp_422),
        Err(HttpError::InvalidResponse)
    );

    // ResponseType::{Text, Blob, ArrayBuffer} return raw text and binary payloads verbatim.
    let as_text = client
        .get(
            "/malformed",
            RequestOptions {
                response_type: Some(ResponseType::Text),
                ..options()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        as_text.extensions().get::<ResponseType>(),
        Some(&ResponseType::Text)
    );
    assert_eq!(response_text(&as_text), "{not valid json");
    for rt in [ResponseType::Blob, ResponseType::ArrayBuffer] {
        let reply = client
            .get(
                "/binary",
                RequestOptions {
                    response_type: Some(rt),
                    ..options()
                },
            )
            .await
            .unwrap();
        assert_eq!(reply.extensions().get::<ResponseType>(), Some(&rt));
        assert_eq!(reply.body(), &[0x00, 0x7f, 0xff, 0xfe]);
    }

    // Multi-valued response headers preserved; Set-Cookie is never persisted across requests.
    let cookies = client.get("/multi-cookie", options()).await.unwrap();
    let set_cookies: Vec<_> = cookies
        .headers()
        .get_all("set-cookie")
        .iter()
        .map(|value| value.to_str().unwrap())
        .collect();
    assert_eq!(set_cookies, vec!["a=1", "b=2"]);
    let after_cookie = client.get("/echo", options()).await.unwrap();
    assert_eq!(
        response_json::<Value>(&after_cookie).unwrap().unwrap()["hasCookie"],
        json!(false)
    );

    // CredentialsMode variants preserve explicit credentials same-origin and strip cross-origin.
    let auth_value = format!("Bearer {}-{}", "loopback", "fixture");
    for mode in [
        CredentialsMode::Omit,
        CredentialsMode::SameOrigin,
        CredentialsMode::Include,
    ] {
        let make_opts = || {
            let mut opts = options();
            opts.credentials = Some(mode);
            opts.headers
                .insert("cookie", "session=fixture".parse().unwrap());
            opts.headers
                .insert("authorization", auth_value.parse().unwrap());
            opts
        };
        let same = client.get("/same-redirect", make_opts()).await.unwrap();
        let same = response_json::<Value>(&same).unwrap().unwrap();
        assert_eq!(same["hasCookie"], json!(true));
        assert_eq!(same["hasAuthorization"], json!(true));

        let cross = client.get("/cross-redirect", make_opts()).await.unwrap();
        let cross = response_json::<Value>(&cross).unwrap().unwrap();
        assert_eq!(cross["hasCookie"], json!(false));
        assert_eq!(cross["hasAuthorization"], json!(false));
    }

    // Zero timeout means no custom deadline override; real timeout and cancellation classify cleanly.
    let zero_timeout = client
        .get(
            "/json-valid",
            RequestOptions {
                timeout: Some(Duration::ZERO),
                ..options()
            },
        )
        .await
        .unwrap();
    assert_eq!(zero_timeout.status(), StatusCode::OK);

    let timed_out = client
        .get(
            "/slow",
            RequestOptions {
                timeout: Some(Duration::from_millis(25)),
                ..options()
            },
        )
        .await
        .unwrap_err();
    assert!(timed_out.is_timeout());
    assert!(!timed_out.is_cancelled());
    assert!(matches!(
        timed_out,
        RequestError::Transport(err) if err.is_timeout() && !err.is_cancelled()
    ));

    let body_timed_out = client
        .get(
            &stalled_url,
            RequestOptions {
                timeout: Some(Duration::from_millis(40)),
                ..RequestOptions::default()
            },
        )
        .await
        .unwrap_err();
    assert!(body_timed_out.is_timeout());
    assert!(!body_timed_out.is_cancelled());

    let cancel_opts = RequestOptions {
        timeout: Some(Duration::from_secs(5)),
        ..options()
    };
    let cancel_token = cancel_opts.cancel.clone();
    let (cancelled, ()) = tokio::join!(client.get("/slow", cancel_opts), async {
        tokio::time::sleep(Duration::from_millis(15)).await;
        cancel_token.cancel();
    });
    let cancel_err = cancelled.unwrap_err();
    assert!(cancel_err.is_cancelled());
    assert!(!cancel_err.is_timeout());

    stalled_server.abort();
    server.abort();
    foreign_server.abort();
}

#[tokio::test]
async fn fetch_provider_bonded_defaults_content_type_methods_response_types_and_errors() {
    let foreign_app = Router::new().route(
        "/echo",
        any(|request: Request<Body>| async {
            let (parts, _) = request.into_parts();
            Json(json!({
                "hasCookie": parts.headers.contains_key("cookie"),
                "hasAuthorization": parts.headers.contains_key("authorization"),
            }))
        }),
    );
    let foreign_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let foreign_base = format!("http://{}", foreign_listener.local_addr().unwrap());
    let foreign_server =
        tokio::spawn(async move { axum::serve(foreign_listener, foreign_app).await.unwrap() });
    let cross_target = format!("{foreign_base}/echo");

    let app =
        Router::new()
            .route(
                "/echo",
                any(|request: Request<Body>| async {
                    let (parts, data) = request.into_parts();
                    let body = to_bytes(data, 1024).await.unwrap();
                    Json(json!({
                        "method": parts.method.as_str(),
                        "query": parts.uri.query(),
                        "contentTypes": parts
                            .headers
                            .get_all("content-type")
                            .iter()
                            .map(|value| value.to_str().unwrap())
                            .collect::<Vec<_>>(),
                        "hasCookie": parts.headers.contains_key("cookie"),
                        "hasAuthorization": parts.headers.contains_key("authorization"),
                        "body": String::from_utf8_lossy(&body),
                    }))
                }),
            )
            .route(
                "/redirect-302",
                post(|| async { (StatusCode::FOUND, [("location", "/echo")]) }),
            )
            .route(
                "/same-redirect",
                get(|| async { (StatusCode::TEMPORARY_REDIRECT, [("location", "/echo")]) }),
            )
            .route(
                "/cross-redirect",
                get(move || async move {
                    (StatusCode::TEMPORARY_REDIRECT, [("location", cross_target)])
                }),
            )
            .route("/malformed", get(|| async { "{not valid json" }))
            .route(
                "/malformed-gzip",
                get(|| async {
                    let body = gzip(b"{not valid json");
                    Response::builder()
                        .header("content-encoding", "gzip")
                        .header("content-length", body.len())
                        .body(Body::from(body))
                        .unwrap()
                }),
            )
            .route("/json-empty", get(|| async { "" }))
            .route("/no-content", get(|| async { StatusCode::NO_CONTENT }))
            .route("/binary", get(|| async { vec![1, 2, 250, 255] }))
            .route(
                "/missing",
                get(|| async { (StatusCode::NOT_FOUND, Json(json!({"error": "not found"}))) }),
            )
            .route(
                "/slow",
                get(|| async {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    StatusCode::OK
                }),
            );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let options = || RequestOptions {
        base_url: Some(base.clone()),
        ..RequestOptions::default()
    };

    // Bond Fetch::fetch_provider into BOTH application_client and fetch_client registries.
    for use_fetch_wrapper in [false, true] {
        let registry = Registry::default();
        let client = if use_fetch_wrapper {
            fetch_client(&registry).unwrap()
        } else {
            application_client(&registry).unwrap()
        };
        let provider = Arc::new(Fetch::fetch_provider(Duration::from_secs(5)).unwrap());
        client.set_client(provider).unwrap();
        assert!(client.has_client());

        // Default Content-Type: application/json is preserved across GET/POST/PUT/PATCH/DELETE.
        let get_seen = client.get("/echo", options()).await.unwrap();
        assert_eq!(
            response_json::<Value>(&get_seen).unwrap().unwrap()["contentTypes"],
            json!(["application/json"])
        );
        let post_seen = client
            .post("/echo", RequestBody::Json(json!({"name": "a"})), options())
            .await
            .unwrap();
        let post_payload = response_json::<Value>(&post_seen).unwrap().unwrap();
        assert_eq!(post_payload["method"], "POST");
        assert_eq!(post_payload["contentTypes"], json!(["application/json"]));
        assert_eq!(post_payload["body"], r#"{"name":"a"}"#);

        let put_seen = client
            .put("/echo", RequestBody::Json(json!({"v": 2})), options())
            .await
            .unwrap();
        assert_eq!(
            response_json::<Value>(&put_seen).unwrap().unwrap()["contentTypes"],
            json!(["application/json"])
        );

        let delete_seen = client
            .delete("/echo", RequestBody::Empty, options())
            .await
            .unwrap();
        assert_eq!(
            response_json::<Value>(&delete_seen).unwrap().unwrap()["contentTypes"],
            json!(["application/json"])
        );

        // Explicit caller Content-Type is preserved verbatim with zero duplication.
        let mut custom_patch = options();
        custom_patch.headers.insert(
            "content-type",
            "application/merge-patch+json".parse().unwrap(),
        );
        let patch_seen = client
            .patch(
                "/echo",
                RequestBody::Json(json!({"name": "new"})),
                custom_patch,
            )
            .await
            .unwrap();
        assert_eq!(
            response_json::<Value>(&patch_seen).unwrap().unwrap()["contentTypes"],
            json!(["application/merge-patch+json"])
        );

        let mut form_opts = options();
        form_opts.headers.insert(
            "content-type",
            "application/x-www-form-urlencoded".parse().unwrap(),
        );
        let form_seen = client
            .post("/echo", RequestBody::Text("a=1&b=2".into()), form_opts)
            .await
            .unwrap();
        let form_payload = response_json::<Value>(&form_seen).unwrap().unwrap();
        assert_eq!(
            form_payload["contentTypes"],
            json!(["application/x-www-form-urlencoded"])
        );
        assert_eq!(form_payload["body"], "a=1&b=2");

        // POST -> 302 redirect to GET drops stale Content-Type.
        let redirected = client
            .post(
                "/redirect-302",
                RequestBody::Json(json!({"k": 1})),
                options(),
            )
            .await
            .unwrap();
        let redirected_payload = response_json::<Value>(&redirected).unwrap().unwrap();
        assert_eq!(redirected_payload["method"], "GET");
        assert_eq!(redirected_payload["contentTypes"], json!([]));

        // Method normalization and forbidden method rejection hold when bonded.
        let normalized = client
            .request(
                Method::from_bytes(b"pOsT").unwrap(),
                "/echo",
                RequestBody::Text("ok".into()),
                options(),
            )
            .await
            .unwrap();
        assert_eq!(
            response_json::<Value>(&normalized).unwrap().unwrap()["method"],
            "POST"
        );
        let head = client
            .request(
                Method::from_bytes(b"hEaD").unwrap(),
                "/echo",
                RequestBody::Empty,
                options(),
            )
            .await
            .unwrap();
        assert_eq!(head.status(), StatusCode::OK);
        assert!(head.body().is_empty());

        for forbidden in ["CONNECT", "tRaCe", "TRACK"] {
            assert!(matches!(
                client
                    .request(
                        forbidden.parse().unwrap(),
                        "/echo",
                        RequestBody::Empty,
                        options(),
                    )
                    .await,
                Err(RequestError::Transport(HttpError::InvalidRequest))
            ));
        }
        assert!(matches!(
            client
                .request(
                    Method::from_bytes(b"gEt").unwrap(),
                    "/echo",
                    RequestBody::Text("disallowed".into()),
                    options(),
                )
                .await,
            Err(RequestError::Transport(HttpError::InvalidRequest))
        ));

        // Relative URL without base_url is refused by stateless Fetch::fetch_provider.
        assert!(matches!(
            client.get("/echo", RequestOptions::default()).await,
            Err(RequestError::Transport(HttpError::InvalidRequest))
        ));

        // ResponseType::Json rejects malformed JSON while Text/Blob/ArrayBuffer preserve bytes.
        for bad_path in ["/malformed", "/malformed-gzip"] {
            assert!(matches!(
                client
                    .get(
                        bad_path,
                        RequestOptions {
                            response_type: Some(ResponseType::Json),
                            ..options()
                        },
                    )
                    .await,
                Err(RequestError::Transport(HttpError::InvalidResponse))
            ));
        }
        for empty_path in ["/json-empty", "/no-content"] {
            let reply = client
                .get(
                    empty_path,
                    RequestOptions {
                        response_type: Some(ResponseType::Json),
                        ..options()
                    },
                )
                .await
                .unwrap();
            assert_eq!(response_json::<Value>(&reply), Ok(None));
        }
        let text = client
            .get(
                "/malformed",
                RequestOptions {
                    response_type: Some(ResponseType::Text),
                    ..options()
                },
            )
            .await
            .unwrap();
        assert_eq!(response_text(&text), "{not valid json");
        for rt in [ResponseType::Blob, ResponseType::ArrayBuffer] {
            let binary = client
                .get(
                    "/binary",
                    RequestOptions {
                        response_type: Some(rt),
                        ..options()
                    },
                )
                .await
                .unwrap();
            assert_eq!(binary.body(), &[1, 2, 250, 255]);
        }

        // CredentialsMode preserves explicit credentials same-origin and strips cross-origin.
        let auth_header = format!("Bearer {}-{}", "fetch", "fixture");
        let mut same_opts = options();
        same_opts.credentials = Some(CredentialsMode::Include);
        same_opts.headers.insert("cookie", "sid=1".parse().unwrap());
        same_opts
            .headers
            .insert("authorization", auth_header.parse().unwrap());
        let same = client.get("/same-redirect", same_opts).await.unwrap();
        let same = response_json::<Value>(&same).unwrap().unwrap();
        assert_eq!(same["hasCookie"], json!(true));
        assert_eq!(same["hasAuthorization"], json!(true));

        let mut cross_opts = options();
        cross_opts.credentials = Some(CredentialsMode::Omit);
        cross_opts
            .headers
            .insert("cookie", "sid=1".parse().unwrap());
        cross_opts
            .headers
            .insert("authorization", auth_header.parse().unwrap());
        let cross = client.get("/cross-redirect", cross_opts).await.unwrap();
        let cross = response_json::<Value>(&cross).unwrap().unwrap();
        assert_eq!(cross["hasCookie"], json!(false));
        assert_eq!(cross["hasAuthorization"], json!(false));

        // 404 preserves response status & JSON body; timeout & cancel classify cleanly.
        let not_found = client.get("/missing", options()).await.unwrap_err();
        let missing_resp = not_found.response().unwrap();
        assert_eq!(missing_resp.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            response_json::<Value>(missing_resp),
            Ok(Some(json!({"error": "not found"})))
        );

        let timeout_err = client
            .get(
                "/slow",
                RequestOptions {
                    timeout: Some(Duration::from_millis(25)),
                    ..options()
                },
            )
            .await
            .unwrap_err();
        assert!(timeout_err.is_timeout());
        assert!(!timeout_err.is_cancelled());

        let cancel_opts = options();
        let token = cancel_opts.cancel.clone();
        let (cancelled, ()) = tokio::join!(client.get("/slow", cancel_opts), async {
            tokio::time::sleep(Duration::from_millis(15)).await;
            token.cancel();
        });
        let cancel_err = cancelled.unwrap_err();
        assert!(cancel_err.is_cancelled());
        assert!(!cancel_err.is_timeout());
    }

    // Direct HttpClient call on Fetch::fetch_provider also injects default Content-Type.
    let direct = Fetch::fetch_provider(Duration::from_secs(5)).unwrap();
    let direct_reply = direct
        .request(
            Request::get(format!("{base}/echo"))
                .body(Vec::new())
                .unwrap(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&direct_reply).unwrap().unwrap()["contentTypes"],
        json!(["application/json"])
    );

    server.abort();
    foreign_server.abort();
}
