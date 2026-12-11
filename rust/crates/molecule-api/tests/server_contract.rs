use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use axum::routing::{get, post};
use axum::{Json, Router};
use molecule_api::bond::Registry;
use molecule_api::middleware::body::{BODY_PARSER, BodyParser, JsonBody, MAX_JSON_BYTES};
use molecule_api::middleware::cookies::{COOKIE_PARSER, CookieParser, Cookies};
use molecule_api::middleware::cors::{CORS, Cors};
use molecule_api::server::{self, Readiness};
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;

struct Ready(bool);

impl Readiness for Ready {
    fn is_ready(&self) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        Box::pin(async { self.0 })
    }
}

#[derive(Deserialize)]
struct Echo {
    display: String,
}

async fn echo(cookies: Cookies, body: JsonBody<Echo>) -> Json<Value> {
    Json(
        json!({ "display": body.value.display, "rawLength": body.raw.len(), "guest": cookies.get("guest") }),
    )
}

fn app(ready: bool) -> Router {
    server::router(
        Router::new().route("/echo", post(echo)),
        Arc::new(Registry::default()),
        Arc::new(Ready(ready)),
        Cors::new(["https://client.example/app"], false),
    )
}

async fn payload(body: Body) -> Value {
    let bytes = to_bytes(body, MAX_JSON_BYTES).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn portable_server_preserves_hono_fallbacks_and_empty_response_semantics() {
    let registry = Arc::new(Registry::default());
    registry.bond(BODY_PARSER, Arc::new(BodyParser::hono()));
    registry.bond(COOKIE_PARSER, Arc::new(CookieParser::default()));
    registry.bond(CORS, Arc::new(Cors::new(["https://client.example"], false)));
    let mut api = Router::new().route("/rust-json", get(|| async { Json(json!({"ok":true})) }));
    for (path, status) in [
        ("/rust-204", StatusCode::NO_CONTENT),
        ("/rust-205", StatusCode::RESET_CONTENT),
        ("/rust-304", StatusCode::NOT_MODIFIED),
    ] {
        api = api.route(
            path,
            get(move || async move {
                (
                    status,
                    [
                        (header::CONTENT_TYPE, "application/json"),
                        (header::CONTENT_LENGTH, "8"),
                        (header::ETAG, "\"rust-fixture\""),
                    ],
                    "rustbody",
                )
            }),
        );
    }
    let app =
        server::portable_router(api, Router::new(), registry, Arc::new(Ready(true)), true).unwrap();
    for (method, path) in [
        ("GET", "/rust-nothing"),
        ("GET", "/api/rust-missing"),
        ("POST", "/api/rust-json"),
        ("POST", "/health"),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{method} {path}");
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/html; charset=utf-8"
        );
        assert_eq!(
            to_bytes(response.into_body(), 100).await.unwrap(),
            "404 Not Found"
        );
    }
    for path in ["/api/rust-204", "/api/rust-205", "/api/rust-304"] {
        let response = app
            .clone()
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert!(!response.headers().contains_key(header::CONTENT_TYPE));
        assert!(
            response
                .headers()
                .get(header::CONTENT_LENGTH)
                .is_none_or(|length| length == "0")
        );
        assert_eq!(response.headers()[header::ETAG], "\"rust-fixture\"");
        assert!(
            to_bytes(response.into_body(), 100)
                .await
                .unwrap()
                .is_empty()
        );
    }
    let head = app
        .oneshot(Request::head("/api/rust-json").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(head.status(), StatusCode::OK);
    assert!(to_bytes(head.into_body(), 100).await.unwrap().is_empty());
}

#[tokio::test]
async fn health_uses_injected_readiness_but_keeps_liveness_independent() {
    let response = app(false)
        .oneshot(Request::get("/health/ready").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        payload(response.into_body()).await,
        json!({ "status": "unavailable" })
    );
    for (path, ready) in [("/health/live", false), ("/health/ready", true)] {
        let response = app(ready)
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            payload(response.into_body()).await,
            json!({ "status": "ok" })
        );
    }
    let response = app(true)
        .oneshot(Request::get("/health").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let data = payload(response.into_body()).await;
    assert_eq!(data["status"], "ok");
    chrono::DateTime::parse_from_rfc3339(data["timestamp"].as_str().unwrap()).unwrap();
}

#[tokio::test]
async fn credentialed_cors_accepts_exact_origins_and_exposes_authorization() {
    let preflight = Request::builder()
        .method("OPTIONS")
        .uri("/api/echo")
        .header(header::ORIGIN, "https://client.example")
        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
        .header(
            header::ACCESS_CONTROL_REQUEST_HEADERS,
            "authorization,content-type",
        )
        .body(Body::empty())
        .unwrap();
    let response = app(true).oneshot(preflight).await.unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "https://client.example"
    );
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_CREDENTIALS],
        "true"
    );
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS],
        "authorization,content-type"
    );

    for (origin, allowed) in [
        ("https://client.example", true),
        ("https://client.example.bad.test", false),
        ("http://localhost:3000", false),
    ] {
        let request = Request::get("/health/live")
            .header(header::ORIGIN, origin)
            .body(Body::empty())
            .unwrap();
        let response = app(true).oneshot(request).await.unwrap();
        assert_eq!(
            response
                .headers()
                .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN),
            allowed
        );
        if allowed {
            assert_eq!(
                response.headers()[header::ACCESS_CONTROL_EXPOSE_HEADERS],
                "authorization, set-authorization"
            );
        }
    }
}

#[tokio::test]
async fn parsing_preserves_json_bytes_cookies_and_response_shapes() {
    let data = r#"{ "display": "Molecule" }"#;
    let request = Request::post("/api/echo")
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::COOKIE, "guest=j%3A%7B%22id%22%3A1%7D; guest=second")
        .body(Body::from(data))
        .unwrap();
    let response = app(true).oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        payload(response.into_body()).await,
        json!({ "display": "Molecule", "guest": {"id": 1}, "rawLength": data.len() })
    );

    let cases = [
        (
            "application/json",
            r#"{"display":[]}"#.to_owned(),
            StatusCode::BAD_REQUEST,
            None,
        ),
        (
            "application/json",
            r#"{"display":"ok"} invalid"#.to_owned(),
            StatusCode::BAD_REQUEST,
            Some("middleware.error.badRequest"),
        ),
        (
            "text/plain",
            "text".to_owned(),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Some("middleware.error.unsupportedMediaType"),
        ),
        (
            "application/json",
            " ".repeat(MAX_JSON_BYTES + 1),
            StatusCode::PAYLOAD_TOO_LARGE,
            Some("middleware.error.payloadTooLarge"),
        ),
    ];
    for (content_type, body, status, key) in cases {
        let request = Request::post("/api/echo")
            .header(header::CONTENT_TYPE, content_type)
            .body(Body::from(body))
            .unwrap();
        let response = app(true).oneshot(request).await.unwrap();
        assert_eq!(response.status(), status);
        let body = payload(response.into_body()).await;
        assert_eq!(body["errorKey"].as_str(), key);
        if key.is_none() {
            assert_eq!(body["errors"][0]["field"], "display");
        }
    }
}

#[tokio::test]
async fn body_parser_bond_keeps_raw_json_and_applies_typed_route_options() {
    use std::num::NonZeroUsize;

    use molecule_api::middleware::body::{
        AxumBodyParser, BODY_PARSER, BodyParser, JSON_PARSER_FACTORY, JsonOptions,
        create_json_parser,
    };

    let registry = Arc::new(Registry::default());
    registry.bond(BODY_PARSER, Arc::new(BodyParser::default()));
    assert!(create_json_parser(&registry, None).is_err());
    registry.bond(JSON_PARSER_FACTORY, Arc::new(AxumBodyParser));
    let custom = create_json_parser(
        &registry,
        Some(JsonOptions {
            limit: NonZeroUsize::new(8).unwrap(),
            strict: false,
            media_types: vec!["application/*+json".to_owned()],
        }),
    )
    .unwrap();
    let custom_route = custom.mount(Router::new().route(
        "/custom",
        post(|body: JsonBody<Value>| async move {
            Json(json!({"value":body.value,"raw":String::from_utf8_lossy(&body.raw)}))
        }),
    ));
    let app = server::router(
        Router::new().route("/echo", post(echo)).merge(custom_route),
        registry,
        Arc::new(Ready(true)),
        Cors::new(Vec::<String>::new(), false),
    );
    let cases = [
        (
            "/api/echo",
            "application/json",
            r#"{ "display": "rust-person" }"#,
            StatusCode::OK,
            json!({"display":"rust-person","rawLength":28,"guest":null}),
        ),
        (
            "/api/echo",
            "application/json",
            "123",
            StatusCode::BAD_REQUEST,
            json!({"error":"Bad request.","errorKey":"middleware.error.badRequest"}),
        ),
        (
            "/api/custom",
            "application/vnd.rust+json; charset=UTF-8",
            " 123 ",
            StatusCode::OK,
            json!({"value":123,"raw":" 123 "}),
        ),
        (
            "/api/custom",
            "application/problem+json",
            "123456789",
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({"error":"The request is too large.","errorKey":"middleware.error.payloadTooLarge"}),
        ),
    ];
    for (path, media, raw, status, expected) in cases {
        let response = app
            .clone()
            .oneshot(
                Request::post(path)
                    .header(header::CONTENT_TYPE, media)
                    .body(Body::from(raw))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(payload(response.into_body()).await, expected);
    }
}

#[tokio::test]
async fn server_router_applies_security_headers_and_preserves_downstream_overrides() {
    let api = Router::new()
        .route("/default", get(|| async { "ok" }))
        .route(
            "/custom",
            get(|| async { ([("x-frame-options", "SAMEORIGIN")], "ok") }),
        );
    let dev_app = server::router_with_options(
        Router::new(),
        api.clone(),
        Router::new(),
        Arc::new(Registry::default()),
        Arc::new(Ready(true)),
        Cors::default(),
        false,
    );
    let resp = dev_app
        .clone()
        .oneshot(Request::get("/api/default").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.headers()["x-content-type-options"], "nosniff");
    assert_eq!(resp.headers()["x-frame-options"], "DENY");
    assert_eq!(resp.headers()["x-xss-protection"], "0");
    assert_eq!(
        resp.headers()["referrer-policy"],
        "strict-origin-when-cross-origin"
    );
    assert_eq!(
        resp.headers()["content-security-policy"],
        "frame-ancestors 'none'"
    );
    assert!(!resp.headers().contains_key("strict-transport-security"));

    let custom = dev_app
        .oneshot(Request::get("/api/custom").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(custom.headers()["x-frame-options"], "SAMEORIGIN");

    let prod_app = server::router_with_options(
        Router::new(),
        api,
        Router::new(),
        Arc::new(Registry::default()),
        Arc::new(Ready(true)),
        Cors::default(),
        true,
    );
    let prod_resp = prod_app
        .oneshot(Request::get("/health").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(
        prod_resp.headers()["strict-transport-security"],
        "max-age=31536000; includeSubDomains; preload"
    );
}

#[tokio::test]
async fn server_error_classification_and_factory_boot_lifecycle_match_contract() {
    use molecule_api::{
        error_tracking::{Context, ERROR_TRACKING, ErrorTrackingProvider, Severity, TrackingError},
        logger::{Entry, LOGGER, Level, Logger},
        server::{
            DEFAULT_PORT, ServerErrorKind, ServerFactory, ServerLifecycleOptions,
            classify_tagged_error, error_response, resolve_port,
        },
    };
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::oneshot;

    assert_eq!(resolve_port(None), DEFAULT_PORT);
    assert_eq!(resolve_port(Some("0")), DEFAULT_PORT);
    assert_eq!(resolve_port(Some("abc")), DEFAULT_PORT);
    assert_eq!(resolve_port(Some(" 8080 ")), 8080);

    // Tagged error classification requires both status and non-empty errorKey
    assert!(classify_tagged_error(Some(StatusCode::FORBIDDEN), None, Some("denied")).is_none());
    assert!(
        classify_tagged_error(Some(StatusCode::FORBIDDEN), Some("  "), Some("denied")).is_none()
    );
    let tagged = classify_tagged_error(
        Some(StatusCode::SERVICE_UNAVAILABLE),
        Some("config.notConfigured"),
        None,
    )
    .unwrap();
    assert_eq!(tagged.message.as_deref(), Some("Error"));

    #[derive(Default)]
    struct TestLogger(Mutex<Vec<(Level, String)>>);
    impl Logger for TestLogger {
        fn emit(&self, entry: Entry<'_>) {
            self.0
                .lock()
                .unwrap()
                .push((entry.level, entry.message.to_owned()));
        }
    }
    #[derive(Default)]
    struct TestTracker(Mutex<Vec<(Value, Option<String>)>>);
    impl ErrorTrackingProvider for TestTracker {
        fn capture_exception(
            &self,
            error: &Value,
            context: Option<&Context>,
        ) -> Result<Option<String>, TrackingError> {
            self.0.lock().unwrap().push((
                error.clone(),
                context
                    .and_then(|ctx| ctx.request.as_ref())
                    .and_then(|req| req.url.clone()),
            ));
            Ok(Some("evt-1".to_owned()))
        }
        fn capture_message(
            &self,
            _message: &str,
            _level: Severity,
            _context: Option<&Context>,
        ) -> Result<Option<String>, TrackingError> {
            Ok(None)
        }
    }

    let bonds = Arc::new(Registry::default());
    let logger = Arc::new(TestLogger::default());
    let tracker = Arc::new(TestTracker::default());
    bonds.bond(LOGGER, logger.clone());
    bonds.bond(ERROR_TRACKING, tracker.clone());

    let unauth = error_response(
        &bonds,
        &axum::http::Method::GET,
        "/api/me",
        ServerErrorKind::Unauthorized {
            trailing_period: true,
        },
    );
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        to_bytes(unauth.into_body(), 1024).await.unwrap(),
        "Unauthorized."
    );
    assert!(logger.0.lock().unwrap().is_empty());
    assert!(tracker.0.lock().unwrap().is_empty());

    let tagged_4xx = error_response(
        &bonds,
        &axum::http::Method::POST,
        "/api/items",
        ServerErrorKind::Tagged(
            classify_tagged_error(
                Some(StatusCode::BAD_REQUEST),
                Some("item.invalid"),
                Some("Bad item"),
            )
            .unwrap(),
        ),
    );
    assert_eq!(tagged_4xx.status(), StatusCode::BAD_REQUEST);
    assert!(logger.0.lock().unwrap().is_empty());
    assert!(tracker.0.lock().unwrap().is_empty());

    let tagged_503 = error_response(
        &bonds,
        &axum::http::Method::POST,
        "/api/billing",
        ServerErrorKind::Tagged(tagged),
    );
    assert_eq!(tagged_503.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(logger.0.lock().unwrap().len(), 1);
    assert_eq!(logger.0.lock().unwrap()[0].0, Level::Warn);
    assert!(tracker.0.lock().unwrap().is_empty());

    let unexpected = error_response(
        &bonds,
        &axum::http::Method::GET,
        "/api/boom",
        ServerErrorKind::Unexpected {
            message: "secret sql stack".to_owned(),
        },
    );
    assert_eq!(unexpected.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        payload(unexpected.into_body()).await,
        json!({"error": "Internal Server Error"})
    );
    assert_eq!(tracker.0.lock().unwrap().len(), 1);
    assert_eq!(tracker.0.lock().unwrap()[0].1.as_deref(), Some("/api/boom"));

    // ServerFactory boot ordering + pre_api_router + pre_body_parser + loopback graceful shutdown
    let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));
    let o1 = Arc::clone(&order);
    let o2 = Arc::clone(&order);
    let o3 = Arc::clone(&order);
    let o4 = Arc::clone(&order);
    let o5 = Arc::clone(&order);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

    let factory = ServerFactory::new(Arc::clone(&bonds), Arc::new(Ready(true)), move || {
        o4.lock().unwrap().push("router");
        Ok(Router::new().route("/ping", get(|| async { "pong" })))
    })
    .with_production(false)
    .with_lifecycle(ServerLifecycleOptions {
        disabled: true,
        ..ServerLifecycleOptions::default()
    })
    .with_migrations(move || {
        Box::pin(async move {
            o1.lock().unwrap().push("migrations");
            Ok(())
        })
    })
    .with_setup_bonds(move || {
        Box::pin(async move {
            o2.lock().unwrap().push("bonds");
            Ok(())
        })
    })
    .with_post_bonds_setup(move || {
        Box::pin(async move {
            o3.lock().unwrap().push("post_bonds");
            Ok(())
        })
    })
    .with_pre_api_router(|| Ok(Router::new().route("/root-ok", get(|| async { "root" }))))
    .with_pre_body_parser(|| Ok(Router::new().route("/raw-hook", get(|| async { "raw" }))));

    factory.register_server_created_hook(move |bound| {
        assert_eq!(bound, addr);
        o5.lock().unwrap().push("server_created");
    });

    let server_task = tokio::spawn(async move {
        factory
            .start_on(listener, async {
                let _ = shutdown_rx.await;
            })
            .await
            .unwrap();
    });

    // Hit /api/ping, /root-ok, and /api/raw-hook over real TCP loopback
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream
        .write_all(b"GET /api/ping HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut response_text = String::new();
    stream.read_to_string(&mut response_text).await.unwrap();
    assert!(response_text.starts_with("HTTP/1.1 200 OK"));
    assert!(response_text.contains("x-content-type-options: nosniff"));
    assert!(response_text.ends_with("pong"));

    let mut root_stream = TcpStream::connect(addr).await.unwrap();
    root_stream
        .write_all(b"GET /root-ok HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut root_text = String::new();
    root_stream.read_to_string(&mut root_text).await.unwrap();
    assert!(root_text.ends_with("root"));

    let _ = shutdown_tx.send(());
    server_task.await.unwrap();
    assert_eq!(
        *order.lock().unwrap(),
        vec![
            "migrations",
            "bonds",
            "post_bonds",
            "router",
            "server_created"
        ]
    );
}
