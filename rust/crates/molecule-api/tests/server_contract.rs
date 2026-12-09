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
