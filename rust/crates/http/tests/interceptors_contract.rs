use std::{
    path::Path,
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
    body::{Body, Bytes, to_bytes},
    extract::Request,
    routing::{any, get, post},
};
use flate2::{Compression, write::GzEncoder};
use http::{HeaderMap, HeaderValue, Method, Request as Outbound, Response, StatusCode, header};
use molecule_api::{
    bond::Registry,
    http::{
        CredentialsMode, HttpClient, HttpError, RedirectMode, RequestBody, RequestError,
        RequestOptions, ResponseType, response_json, response_text,
    },
};
use molecule_api_http::application_client;
use molecule_api_http::interceptors::{Config, Defaults, Intercepted, REDACTED, sanitize_request};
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
        response_json::<serde_json::Value>(response)
            .unwrap()
            .unwrap()["error"],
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
            "followed": response_json::<Value>(&followed).unwrap(),
            "manual": [json!(manual.status().as_u16()), json!(manual.headers()["location"].to_str().unwrap())],
            "compressed": [response_json::<Value>(&compressed).unwrap(), json!(compressed.headers().contains_key("content-encoding"))],
            "headEncoded": head.headers().contains_key("content-encoding"),
            "rerun": response_json::<Value>(&rerun).unwrap(),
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

#[tokio::test]
async fn intercepted_create_sanitize_redirects_and_axios_decompression_contract() {
    let foreign = service(Router::new().route("/away", get(|| async { "nope" }))).await;
    let foreign_url = format!("{foreign}/away");
    let app =
        Router::new()
            .route(
                "/api/start",
                get(|| async { (StatusCode::TEMPORARY_REDIRECT, [("location", "/api/dest")]) }),
            )
            .route(
                "/api/foreign",
                get(move || async move {
                    (StatusCode::TEMPORARY_REDIRECT, [("location", foreign_url)])
                }),
            )
            .route(
                "/api/dest",
                get(|headers: HeaderMap| async move {
                    axum::Json(json!({
                        "parent": headers.get("x-parent").and_then(|v| v.to_str().ok()),
                        "child": headers.get("x-child").and_then(|v| v.to_str().ok()),
                    }))
                }),
            )
            .route("/api/compressed", get(compressed_response))
            .route("/api/v1:batchGet", get(|| async { "colon-ok" }))
            .route("/api/users", get(|| async { "relative-ok" }))
            .route(
                "/api/empty-gzip",
                get(|| async {
                    (
                        StatusCode::OK,
                        [("content-encoding", "gzip")],
                        Vec::<u8>::new(),
                    )
                }),
            )
            .route(
                "/api/not-modified",
                get(|| async {
                    (
                        StatusCode::NOT_MODIFIED,
                        [("content-encoding", "gzip")],
                        Vec::<u8>::new(),
                    )
                }),
            );
    let origin = service(app).await;

    let parent = Intercepted::new(Config {
        base_url: Some(format!("{origin}/api")),
        headers: HeaderMap::from_iter([(
            "x-parent".parse().unwrap(),
            "from-parent".parse().unwrap(),
        )]),
        timeout: Duration::from_secs(5),
    })
    .unwrap();
    let child = parent
        .create(Defaults {
            headers: HeaderMap::from_iter([(
                "x-child".parse().unwrap(),
                "from-child".parse().unwrap(),
            )]),
            ..Defaults::default()
        })
        .unwrap();

    // Child inherits parent base_url + headers and follows same-origin redirects.
    let followed = child
        .request(
            Outbound::get("/start")
                .extension(RedirectMode::Follow)
                .body(Vec::new())
                .unwrap(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&followed).unwrap().unwrap(),
        json!({"parent": "from-parent", "child": "from-child"})
    );

    // Manual redirect returns 307 without following; Error mode rejects redirect; cross-origin rejected.
    let manual = child
        .request_with_status(
            Outbound::get("/start")
                .extension(RedirectMode::Manual)
                .body(Vec::new())
                .unwrap(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(manual.status(), StatusCode::TEMPORARY_REDIRECT);
    assert_eq!(
        child
            .request(
                Outbound::get("/start")
                    .extension(RedirectMode::Error)
                    .body(Vec::new())
                    .unwrap(),
                None,
            )
            .await
            .unwrap_err(),
        HttpError::Unavailable
    );
    assert_eq!(
        child
            .request(
                Outbound::get("/foreign")
                    .extension(RedirectMode::Follow)
                    .body(Vec::new())
                    .unwrap(),
                None,
            )
            .await
            .unwrap_err(),
        HttpError::InvalidResponse
    );

    // Axios mode advertises gzip/compress/deflate/br, decodes gzip, and strips content-encoding.
    let compressed = child
        .request(Outbound::get("/compressed").body(Vec::new()).unwrap(), None)
        .await
        .unwrap();
    assert!(!compressed.headers().contains_key("content-encoding"));
    assert_eq!(
        response_json::<Value>(&compressed).unwrap().unwrap(),
        json!({"acceptEncoding": "gzip, compress, deflate, br", "value": "rust-compressed"})
    );
    let head = child
        .request(
            http::Request::head("/compressed").body(Vec::new()).unwrap(),
            None,
        )
        .await
        .unwrap();
    assert!(head.body().is_empty());
    assert!(!head.headers().contains_key("content-encoding"));

    // Axios mode also strips recognized content-encoding on empty 200 and 304 responses.
    let empty_gzip = child
        .request(Outbound::get("/empty-gzip").body(Vec::new()).unwrap(), None)
        .await
        .unwrap();
    assert!(empty_gzip.body().is_empty());
    assert!(!empty_gzip.headers().contains_key("content-encoding"));
    let not_modified = child
        .request_with_status(
            Outbound::get("/not-modified").body(Vec::new()).unwrap(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(not_modified.status(), StatusCode::NOT_MODIFIED);
    assert!(!not_modified.headers().contains_key("content-encoding"));

    // Relative paths with colons and without leading slash resolve cleanly under base_url.
    let colon = child
        .request(
            Outbound::get("/v1:batchGet").body(Vec::new()).unwrap(),
            None,
        )
        .await
        .unwrap();
    assert_eq!(colon.body(), b"colon-ok");
    let rel = child
        .request(Outbound::get("users").body(Vec::new()).unwrap(), None)
        .await
        .unwrap();
    assert_eq!(rel.body(), b"relative-ok");

    // Request interceptor errors reject directly without invoking error interceptors.
    let err_hook_calls = Arc::new(AtomicUsize::new(0));
    let hook_client = child.create(Defaults::default()).unwrap();
    hook_client.add_error({
        let err_hook_calls = err_hook_calls.clone();
        move |error| {
            err_hook_calls.fetch_add(1, Ordering::SeqCst);
            async move { error }
        }
    });
    hook_client.add_request(|_| async { Err(HttpError::InvalidRequest) });
    assert_eq!(
        hook_client
            .request(Outbound::get("/users").body(Vec::new()).unwrap(), None)
            .await
            .unwrap_err(),
        HttpError::InvalidRequest
    );
    assert_eq!(err_hook_calls.load(Ordering::SeqCst), 0);

    // sanitize_request redacts authorization/cookie/x-api-key and body without mutating input.
    let secret = Outbound::post("https://example.test/oauth/token")
        .header("authorization", "Basic dGVzdA==")
        .header("accept", "application/json")
        .body(b"secret-payload".to_vec())
        .unwrap();
    let redacted = sanitize_request(&secret);
    assert_eq!(redacted.headers()["authorization"], REDACTED);
    assert!(redacted.headers()["authorization"].is_sensitive());
    assert_eq!(redacted.headers()["accept"], "application/json");
    assert_eq!(redacted.body(), REDACTED.as_bytes());
    assert_eq!(secret.body(), b"secret-payload");
}

#[derive(Debug, Eq, PartialEq)]
struct RecordedCall {
    uri: String,
    credentials: Option<CredentialsMode>,
    response_type: Option<ResponseType>,
    redirect: RedirectMode,
}

#[derive(Default)]
struct RecordingTransport {
    seen: Mutex<Vec<RecordedCall>>,
}

#[async_trait]
impl HttpClient for RecordingTransport {
    async fn request(
        &self,
        request: Outbound<Vec<u8>>,
        _timeout: Option<Duration>,
    ) -> Result<Response<Vec<u8>>, HttpError> {
        self.seen.lock().unwrap().push(RecordedCall {
            uri: request.uri().to_string(),
            credentials: request.extensions().get::<CredentialsMode>().copied(),
            response_type: request.extensions().get::<ResponseType>().copied(),
            redirect: request
                .extensions()
                .get::<RedirectMode>()
                .copied()
                .unwrap_or_default(),
        });
        Ok(Response::builder()
            .status(StatusCode::OK)
            .body(br#"{"recorded":true}"#.to_vec())
            .unwrap())
    }
}

#[tokio::test]
async fn intercepted_application_relative_urls_default_content_type_extensions_and_error_classification()
 {
    let foreign = service(Router::new().route("/away", get(|| async { "foreign" }))).await;
    let app = Router::new()
        .route(
            "/api/echo",
            any(|request: Request| async {
                let (parts, data) = request.into_parts();
                let body = to_bytes(data, 1024).await.unwrap();
                axum::Json(json!({
                    "method": parts.method.as_str(),
                    "query": parts.uri.query(),
                    "contentTypes": parts
                        .headers
                        .get_all("content-type")
                        .iter()
                        .map(|value| value.to_str().unwrap())
                        .collect::<Vec<_>>(),
                    "client": parts.headers.get("x-client").and_then(|v| v.to_str().ok()),
                    "child": parts.headers.get("x-child").and_then(|v| v.to_str().ok()),
                    "body": String::from_utf8_lossy(&body),
                }))
            }),
        )
        .route(
            "/api/users",
            get(|request: Request| async move {
                axum::Json(json!({
                    "path": request.uri().path(),
                    "query": request.uri().query(),
                }))
            }),
        )
        .route("/api/v1:batchGet", get(|| async { r#"{"batch":true}"# }))
        .route("/api/malformed", get(|| async { "{not valid json" }))
        .route("/api/no-content", get(|| async { StatusCode::NO_CONTENT }))
        .route("/api/empty", get(|| async { "" }))
        .route("/api/null", get(|| async { "null" }))
        .route("/api/binary", get(|| async { vec![0x00, 0x7f, 0xff] }))
        .route(
            "/api/cookies",
            get(|| async {
                Response::builder()
                    .header("set-cookie", "c1=v1")
                    .header("set-cookie", "c2=v2")
                    .body(Body::from(r#"{"ok":true}"#))
                    .unwrap()
            }),
        )
        .route(
            "/api/redirect",
            get(|| async { (StatusCode::TEMPORARY_REDIRECT, [("location", "/api/users")]) }),
        )
        .route(
            "/api/slow",
            get(|| async {
                tokio::time::sleep(Duration::from_secs(5)).await;
                StatusCode::OK
            }),
        );
    let origin = service(app).await;

    // Bond Intercepted with base_url and a custom default Content-Type into ApplicationClient.
    let registry = Registry::default();
    let app_client = application_client(&registry).unwrap();
    let parent = Arc::new(
        Intercepted::new(Config {
            base_url: Some(format!("{origin}/api")),
            headers: HeaderMap::from_iter([
                (
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/vnd.api+json"),
                ),
                (
                    http::HeaderName::from_static("x-client"),
                    HeaderValue::from_static("parent"),
                ),
            ]),
            timeout: Duration::from_secs(5),
        })
        .unwrap(),
    );
    app_client.set_client(parent.clone()).unwrap();
    assert!(app_client.has_client());

    // Relative URL delegation (with query + fragment stripping) resolves against Intercepted base_url.
    let mut query_opts = RequestOptions::default();
    query_opts.query.push(("q".into(), "a b".into()));
    let users = app_client
        .get("/users?role=admin#section", query_opts)
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&users),
        Ok(Some(json!({
            "path": "/api/users",
            "query": "role=admin&q=a%20b",
        })))
    );

    // Relative path with colon segment also delegates cleanly through ApplicationClient.
    let colon = app_client
        .get("/v1:batchGet", RequestOptions::default())
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&colon),
        Ok(Some(json!({"batch": true})))
    );
    // Direct Intercepted calls also accept bare relative segments without a leading slash.
    let bare_rel = parent
        .request(Outbound::get("users").body(Vec::new()).unwrap(), None)
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&bare_rel).unwrap().unwrap()["path"],
        "/api/users"
    );

    // Default Content-Type on Intercepted is preserved for POST/PUT/DELETE, while caller overrides win.
    let posted = app_client
        .post(
            "/echo",
            RequestBody::Json(json!({"name": "widget"})),
            RequestOptions::default(),
        )
        .await
        .unwrap();
    let posted_body = response_json::<Value>(&posted).unwrap().unwrap();
    assert_eq!(posted_body["method"], "POST");
    assert_eq!(
        posted_body["contentTypes"],
        json!(["application/vnd.api+json"])
    );
    assert_eq!(posted_body["client"], "parent");
    assert_eq!(posted_body["body"], r#"{"name":"widget"}"#);

    let put_reply = app_client
        .put(
            "/echo",
            RequestBody::Json(json!({"updated": true})),
            RequestOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&put_reply).unwrap().unwrap()["contentTypes"],
        json!(["application/vnd.api+json"])
    );

    let mut patch_opts = RequestOptions::default();
    patch_opts.headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/merge-patch+json"),
    );
    let patched = app_client
        .patch(
            "/echo",
            RequestBody::Json(json!({"status": "active"})),
            patch_opts,
        )
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&patched).unwrap().unwrap()["contentTypes"],
        json!(["application/merge-patch+json"])
    );

    let deleted = app_client
        .delete(
            "/echo",
            RequestBody::Bytes(b"raw-del".to_vec()),
            RequestOptions::default(),
        )
        .await
        .unwrap();
    let deleted_body = response_json::<Value>(&deleted).unwrap().unwrap();
    assert_eq!(deleted_body["method"], "DELETE");
    assert_eq!(deleted_body["body"], "raw-del");

    let head = app_client
        .request(
            Method::HEAD,
            "/echo",
            RequestBody::Empty,
            RequestOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(head.status(), StatusCode::OK);
    assert!(head.body().is_empty());

    let opts_reply = app_client
        .request(
            Method::OPTIONS,
            "/echo",
            RequestBody::Empty,
            RequestOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&opts_reply).unwrap().unwrap()["method"],
        "OPTIONS"
    );

    // Protocol-relative and foreign-origin URLs are still rejected.
    assert!(matches!(
        app_client
            .get("//evil.example.test/leak", RequestOptions::default())
            .await,
        Err(RequestError::Transport(HttpError::InvalidRequest))
    ));
    assert!(matches!(
        app_client
            .get(&format!("{foreign}/away"), RequestOptions::default())
            .await,
        Err(RequestError::Transport(HttpError::InvalidRequest))
    ));

    // Derived child via create(Defaults) replaces Content-Type cleanly without sharing parent hooks.
    let parent_hook_hits = Arc::new(AtomicUsize::new(0));
    let parent_remove = parent.add_request({
        let hits = parent_hook_hits.clone();
        move |req| {
            hits.fetch_add(1, Ordering::SeqCst);
            async move { Ok(req) }
        }
    });
    let child = Arc::new(
        parent
            .create(Defaults {
                headers: HeaderMap::from_iter([
                    (
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/merge-patch+json"),
                    ),
                    (
                        http::HeaderName::from_static("x-child"),
                        HeaderValue::from_static("yes"),
                    ),
                ]),
                ..Defaults::default()
            })
            .unwrap(),
    );
    app_client.replace_client(child.clone());
    let child_reply = app_client
        .post(
            "/echo",
            RequestBody::Json(json!({"c": 1})),
            RequestOptions::default(),
        )
        .await
        .unwrap();
    let child_payload = response_json::<Value>(&child_reply).unwrap().unwrap();
    assert_eq!(
        child_payload["contentTypes"],
        json!(["application/merge-patch+json"])
    );
    assert_eq!(child_payload["client"], "parent");
    assert_eq!(child_payload["child"], "yes");
    assert_eq!(parent_hook_hits.load(Ordering::SeqCst), 0);
    parent_remove.remove();

    // CredentialsMode, ResponseType, and RedirectMode flow through Intercepted hooks & transport.
    let observed_request = Arc::new(Mutex::new(Vec::new()));
    let observed_response_types = Arc::new(Mutex::new(Vec::new()));
    let response_hook_calls = Arc::new(AtomicUsize::new(0));
    let error_hook_seen = Arc::new(Mutex::new(Vec::new()));

    let req_handle = child.add_request({
        let observed = observed_request.clone();
        move |req| {
            let entry = (
                req.extensions().get::<CredentialsMode>().copied(),
                req.extensions().get::<ResponseType>().copied(),
                req.extensions()
                    .get::<RedirectMode>()
                    .copied()
                    .unwrap_or_default(),
            );
            observed.lock().unwrap().push(entry);
            async move { Ok(req) }
        }
    });
    let resp_handle = child.add_response({
        let observed = observed_response_types.clone();
        let calls = response_hook_calls.clone();
        move |resp| {
            calls.fetch_add(1, Ordering::SeqCst);
            observed
                .lock()
                .unwrap()
                .push(resp.extensions().get::<ResponseType>().copied());
            async move { Ok(resp) }
        }
    });
    let err_handle = child.add_error({
        let seen = error_hook_seen.clone();
        move |err| {
            seen.lock().unwrap().push(err);
            async move { err }
        }
    });

    // Multi-valued response headers preserved through response interceptor.
    let cookie_resp = app_client
        .get(
            "/cookies",
            RequestOptions {
                credentials: Some(CredentialsMode::Include),
                response_type: Some(ResponseType::Json),
                ..RequestOptions::default()
            },
        )
        .await
        .unwrap();
    let set_cookies: Vec<_> = cookie_resp
        .headers()
        .get_all("set-cookie")
        .iter()
        .map(|v| v.to_str().unwrap())
        .collect();
    assert_eq!(set_cookies, vec!["c1=v1", "c2=v2"]);
    assert_eq!(
        *observed_request.lock().unwrap(),
        vec![(
            Some(CredentialsMode::Include),
            Some(ResponseType::Json),
            RedirectMode::Follow
        )]
    );
    assert_eq!(
        *observed_response_types.lock().unwrap(),
        vec![Some(ResponseType::Json)]
    );

    // ResponseType::Json rejects malformed non-empty JSON, skips response hooks, invokes error hooks.
    let before_resp_calls = response_hook_calls.load(Ordering::SeqCst);
    let bad_json = app_client
        .get(
            "/malformed",
            RequestOptions {
                response_type: Some(ResponseType::Json),
                ..RequestOptions::default()
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(
        bad_json,
        RequestError::Transport(HttpError::InvalidResponse)
    ));
    assert_eq!(
        response_hook_calls.load(Ordering::SeqCst),
        before_resp_calls
    );
    assert_eq!(
        error_hook_seen.lock().unwrap().last().copied(),
        Some(HttpError::InvalidResponse)
    );

    // 204 / empty / null succeed under ResponseType::Json; Text/Blob/ArrayBuffer succeed on non-JSON.
    for path in ["/no-content", "/empty", "/null"] {
        let reply = app_client
            .get(
                path,
                RequestOptions {
                    response_type: Some(ResponseType::Json),
                    ..RequestOptions::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(response_json::<Value>(&reply), Ok(None));
    }
    let text_reply = app_client
        .get(
            "/malformed",
            RequestOptions {
                response_type: Some(ResponseType::Text),
                ..RequestOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(response_text(&text_reply), "{not valid json");
    for rt in [ResponseType::Blob, ResponseType::ArrayBuffer] {
        let bin = app_client
            .get(
                "/binary",
                RequestOptions {
                    response_type: Some(rt),
                    ..RequestOptions::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(bin.body(), &[0x00, 0x7f, 0xff]);
    }

    // RedirectMode::Manual returns 307 Rejected with Location; RedirectMode::Error returns Unavailable.
    let manual_err = app_client
        .get(
            "/redirect",
            RequestOptions {
                redirect: RedirectMode::Manual,
                ..RequestOptions::default()
            },
        )
        .await
        .unwrap_err();
    let manual_resp = manual_err.response().unwrap();
    assert_eq!(manual_resp.status(), StatusCode::TEMPORARY_REDIRECT);
    assert_eq!(manual_resp.headers()["location"], "/api/users");

    let error_redirect = app_client
        .get(
            "/redirect",
            RequestOptions {
                redirect: RedirectMode::Error,
                ..RequestOptions::default()
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(
        error_redirect,
        RequestError::Transport(HttpError::Unavailable)
    ));

    // Timeout and cancellation classification through ApplicationClient -> Intercepted.
    let timeout_err = app_client
        .get(
            "/slow",
            RequestOptions {
                timeout: Some(Duration::from_millis(25)),
                ..RequestOptions::default()
            },
        )
        .await
        .unwrap_err();
    assert!(timeout_err.is_timeout());
    assert!(!timeout_err.is_cancelled());
    let last_hook_err = error_hook_seen.lock().unwrap().last().copied().unwrap();
    assert!(last_hook_err.is_timeout());
    assert!(!last_hook_err.is_cancelled());

    let cancel_opts = RequestOptions::default();
    let cancel_token = cancel_opts.cancel.clone();
    let (cancelled, ()) = tokio::join!(app_client.get("/slow", cancel_opts), async {
        tokio::time::sleep(Duration::from_millis(15)).await;
        cancel_token.cancel();
    });
    let cancel_err = cancelled.unwrap_err();
    assert!(cancel_err.is_cancelled());
    assert!(!cancel_err.is_timeout());

    req_handle.remove();
    resp_handle.remove();
    err_handle.remove();

    // Base-less Intercepted lets a request hook rewrite a relative URI and refuses unrewritten ones.
    let baseless_reg = Registry::default();
    let baseless_app = application_client(&baseless_reg).unwrap();
    let baseless = Arc::new(Intercepted::new(Config::default()).unwrap());
    baseless_app.set_client(baseless.clone()).unwrap();
    assert!(matches!(
        baseless_app
            .get("/dynamic", RequestOptions::default())
            .await,
        Err(RequestError::Transport(HttpError::InvalidRequest))
    ));
    let target = format!("{origin}/api/users");
    baseless.add_request(move |mut req| {
        let uri = target.parse().unwrap();
        async move {
            *req.uri_mut() = uri;
            Ok(req)
        }
    });
    let rewritten = baseless_app
        .get("/dynamic", RequestOptions::default())
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&rewritten).unwrap().unwrap()["path"],
        "/api/users"
    );

    // Intercepted::with_transport preserves its custom transport across create(Defaults).
    let transport = Arc::new(RecordingTransport::default());
    let custom_parent = Intercepted::with_transport(
        transport.clone(),
        Config {
            base_url: Some("https://api.example.test/v1".into()),
            ..Config::default()
        },
    )
    .unwrap();
    let custom_child = Arc::new(custom_parent.create(Defaults::default()).unwrap());
    let custom_reg = Registry::default();
    let custom_app = application_client(&custom_reg).unwrap();
    custom_app.set_client(custom_child).unwrap();
    let recorded = custom_app
        .get(
            "/items",
            RequestOptions {
                credentials: Some(CredentialsMode::SameOrigin),
                response_type: Some(ResponseType::ArrayBuffer),
                redirect: RedirectMode::Manual,
                ..RequestOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        response_json::<Value>(&recorded),
        Ok(Some(json!({"recorded": true})))
    );
    assert_eq!(
        *transport.seen.lock().unwrap(),
        vec![RecordedCall {
            uri: "https://api.example.test/v1/items".to_owned(),
            credentials: Some(CredentialsMode::SameOrigin),
            response_type: Some(ResponseType::ArrayBuffer),
            redirect: RedirectMode::Manual,
        }]
    );

    // sanitize_request preserves RedirectMode/CredentialsMode/ResponseType while redacting secrets.
    let auth_header = format!("Basic {}-{}", "synth", "token");
    let cookie_header = format!("sid={}-{}", "synth", "cookie");
    let api_key_header = format!("{}-{}", "synth", "key");
    let raw = Outbound::post("https://api.example.test/oauth/token")
        .header("authorization", auth_header)
        .header("cookie", cookie_header)
        .header("x-api-key", api_key_header)
        .header("accept", "application/json")
        .extension(RedirectMode::Manual)
        .extension(CredentialsMode::Include)
        .extension(ResponseType::Json)
        .body(b"secret-form-body".to_vec())
        .unwrap();
    let safe = sanitize_request(&raw);
    assert_eq!(safe.headers()["authorization"], REDACTED);
    assert_eq!(safe.headers()["cookie"], REDACTED);
    assert_eq!(safe.headers()["x-api-key"], REDACTED);
    assert_eq!(safe.headers()["accept"], "application/json");
    assert_eq!(safe.body(), REDACTED.as_bytes());
    assert_eq!(
        safe.extensions().get::<RedirectMode>(),
        Some(&RedirectMode::Manual)
    );
    assert_eq!(
        safe.extensions().get::<CredentialsMode>(),
        Some(&CredentialsMode::Include)
    );
    assert_eq!(
        safe.extensions().get::<ResponseType>(),
        Some(&ResponseType::Json)
    );
}
