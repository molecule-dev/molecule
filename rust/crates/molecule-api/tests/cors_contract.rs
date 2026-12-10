use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::Request,
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header},
    middleware,
    routing::options,
};
use molecule_api::{
    bond::Registry,
    middleware::cors::{
        AxumCors, CORS_FACTORY, Cors, CorsError, CorsOptions, OriginRule, Origins, apply,
        create_cors, register_secrets,
    },
    secrets::Definitions,
};
use regex_lite::Regex;
use serde_json::{Value, json};
use tower::ServiceExt;

#[tokio::test]
async fn hono_default_cors_policy_matches_portable_origin_and_header_configuration() {
    let env = json!({
        "APP_ORIGIN": " https://rust-app.example.test/deep?ignore ",
        "SITE_ORIGIN": "https://rust-www.example.test, https://rust-app.example.test",
        "APP_URL_SCHEME": "rust-desktop",
        "NODE_ENV": "test",
    });
    let origins = [
        "https://rust-app.example.test",
        "https://rust-www.example.test",
        "https://rust-app.example.test.invalid",
        "capacitor://localhost",
        "capacitor-electron://-",
        "rust-desktop://-",
        "http://127.0.0.1:7788",
        "http://localhost:3445",
        "http://127.0.0.2:7788",
    ];
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/hono-cors-fixture.mjs");
    let mut child = Command::new("node")
        .arg(file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(json!({"env":env,"origins":origins}).to_string().as_bytes())
        .unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    let result: Value = serde_json::from_slice(&result.stdout).unwrap();
    let allowed = result["allowed"].as_array().unwrap();
    assert_eq!(allowed.len(), origins.len());
    let policy = Cors::from_configuration(|key| env[key].as_str().map(str::to_owned));
    let router = Router::new()
        .route(
            "/rust",
            options(|| async { StatusCode::METHOD_NOT_ALLOWED }).get(|| async { StatusCode::OK }),
        )
        .layer(middleware::from_fn_with_state(policy, apply));
    for (origin, expected) in origins.iter().zip(allowed) {
        let reply = router
            .clone()
            .oneshot(
                Request::get("/rust")
                    .header(header::ORIGIN, *origin)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        if expected == true {
            assert_eq!(
                reply.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
                *origin
            );
            assert_eq!(
                reply.headers()[header::ACCESS_CONTROL_ALLOW_CREDENTIALS],
                result["credentials"].to_string()
            );
            assert_eq!(
                reply.headers()[header::ACCESS_CONTROL_EXPOSE_HEADERS],
                result["exposedHeaders"].as_str().unwrap()
            );
            let preflight = router
                .clone()
                .oneshot(
                    Request::builder()
                        .method(Method::OPTIONS)
                        .uri("/rust")
                        .header(header::ORIGIN, *origin)
                        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                        .header(
                            header::ACCESS_CONTROL_REQUEST_HEADERS,
                            "authorization,content-type",
                        )
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
            assert_eq!(
                preflight.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS],
                "authorization,content-type"
            );
        } else {
            assert!(
                !reply
                    .headers()
                    .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            );
        }
    }
}

#[tokio::test]
async fn cors_factory_configures_methods_header_policy_and_preflight_continuation() {
    let registry = Registry::default();
    assert!(matches!(
        create_cors(&registry, CorsOptions::default()),
        Err(CorsError::MissingFactory)
    ));
    registry.bond(CORS_FACTORY, Arc::new(AxumCors));
    let policy = create_cors(
        &registry,
        CorsOptions {
            origins: Origins::AllowList(vec![
                OriginRule::Exact("https://rust-app.example.test".to_owned()),
                OriginRule::Pattern(Regex::new(r"^https://rust-[a-z]+\.example\.test$").unwrap()),
            ]),
            methods: vec![Method::GET, Method::POST],
            allowed_headers: Some(vec![HeaderName::from_static("x-rust-allowed")]),
            exposed_headers: vec![HeaderName::from_static("x-rust-response")],
            credentials: true,
            max_age: Some(Duration::from_secs(123)),
            preflight_continue: true,
            options_success_status: StatusCode::NO_CONTENT,
        },
    )
    .unwrap();
    let router = Router::new()
        .route(
            "/rust",
            options(|| async { StatusCode::ACCEPTED }).get(|| async { StatusCode::OK }),
        )
        .layer(middleware::from_fn_with_state(policy, apply));
    let request = Request::builder()
        .method(Method::OPTIONS)
        .uri("/rust")
        .header(header::ORIGIN, "https://rust-other.example.test")
        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
        .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "x-rust-untrusted")
        .body(Body::empty())
        .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    let headers = response.headers();
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    assert_eq!(
        headers[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "https://rust-other.example.test"
    );
    assert_eq!(
        headers[header::ACCESS_CONTROL_ALLOW_HEADERS],
        "x-rust-allowed"
    );
    assert_eq!(headers[header::ACCESS_CONTROL_ALLOW_METHODS], "GET,POST");
    assert_eq!(headers[header::ACCESS_CONTROL_MAX_AGE], "123");
    assert_eq!(headers[header::ACCESS_CONTROL_ALLOW_CREDENTIALS], "true");
    assert_eq!(headers[header::VARY], "Origin");
    for (origin, allowed) in [
        ("https://rust-app.example.test", true),
        ("https://rust-app.example.test.evil.test", false),
        ("null", false),
    ] {
        let response = router
            .clone()
            .oneshot(
                Request::get("/rust")
                    .header(header::ORIGIN, origin)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            response
                .headers()
                .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN),
            allowed
        );
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_EXPOSE_HEADERS],
            "x-rust-response"
        );
    }
}

#[test]
fn cors_configuration_describes_optional_browser_and_desktop_origins() {
    let definitions = Definitions::default();
    register_secrets(&definitions);
    for (key, description) in [
        ("APP_ORIGIN", "Application origin URL"),
        ("SITE_ORIGIN", "Marketing site origin URL"),
        ("APP_URL_SCHEME", "Custom URL scheme for mobile apps"),
    ] {
        let metadata = definitions.get(key).unwrap();
        assert_eq!(metadata.description, description);
        assert!(!metadata.required);
        assert!(metadata.default.is_none());
    }
}

#[tokio::test]
async fn cors_factory_refuses_wildcard_credentials_and_accepts_public_preflight() {
    for origins in [
        Origins::Any,
        Origins::Reflect,
        Origins::Fixed(HeaderValue::from_static("*")),
        Origins::Fixed(HeaderValue::from_static("null")),
    ] {
        assert!(matches!(
            Cors::with_options(CorsOptions {
                origins,
                credentials: true,
                ..CorsOptions::default()
            }),
            Err(CorsError::UnrestrictedCredentials)
        ));
    }
    assert!(matches!(
        Cors::with_options(CorsOptions {
            origins: Origins::Fixed(HeaderValue::from_static("https://a.test,https://b.test")),
            ..CorsOptions::default()
        }),
        Err(CorsError::InvalidFixedOrigin)
    ));
    assert!(matches!(
        Cors::with_options(CorsOptions {
            options_success_status: StatusCode::BAD_REQUEST,
            ..CorsOptions::default()
        }),
        Err(CorsError::InvalidOptionsStatus)
    ));
    let policy = Cors::with_options(CorsOptions {
        options_success_status: StatusCode::OK,
        ..CorsOptions::default()
    })
    .unwrap();
    let router = Router::new()
        .route("/rust", options(|| async { StatusCode::ACCEPTED }))
        .layer(middleware::from_fn_with_state(policy, apply));
    let request = Request::builder()
        .method(Method::OPTIONS)
        .uri("/rust")
        .header(header::ORIGIN, "https://rust-public.example.test")
        .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "x-rust-request")
        .body(Body::empty())
        .unwrap();
    let response = router.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let headers = response.headers();
    assert_eq!(headers[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
    assert_eq!(
        headers[header::ACCESS_CONTROL_ALLOW_HEADERS],
        "x-rust-request"
    );
    assert_eq!(headers[header::VARY], "Access-Control-Request-Headers");
    assert!(!headers.contains_key(header::ACCESS_CONTROL_ALLOW_CREDENTIALS));
}

#[tokio::test]
#[ignore = "requires installing the exact published Hono and Express CORS providers"]
async fn cors_matches_published_providers_over_the_axum_adapter() {
    const ALLOWED: &str = "https://rust-allowed.example.test";
    const DENIED: &str = "https://rust-denied.example.test";
    const HEADERS: [HeaderName; 7] = [
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
        header::ACCESS_CONTROL_ALLOW_METHODS,
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        header::ACCESS_CONTROL_MAX_AGE,
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        header::VARY,
    ];
    let fixtures = std::env::var_os("MOLECULE_TEST_CORS_JS_PACKAGES")
        .expect("set MOLECULE_TEST_CORS_JS_PACKAGES to the pinned packages directory");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/cors-reference.mjs");
    let expected = Command::new("node")
        .arg(fixture)
        .arg(fixtures)
        .env("NODE_ENV", "production")
        .env_remove("APP_ORIGIN")
        .env_remove("SITE_ORIGIN")
        .env_remove("CORS_ORIGIN")
        .env_remove("APP_URL")
        .env_remove("APP_URL_SCHEME")
        .output()
        .unwrap();
    assert!(expected.status.success(), "published CORS fixture failed");
    let expected: Value = serde_json::from_slice(&expected.stdout).unwrap();
    let policies = [
        ("disabled", Origins::Disabled, false, false),
        ("wildcard", Origins::Any, false, false),
        ("reflect", Origins::Reflect, false, false),
        (
            "fixed",
            Origins::Fixed(HeaderValue::from_static(ALLOWED)),
            true,
            false,
        ),
        (
            "list",
            Origins::AllowList(vec![
                OriginRule::Exact(ALLOWED.into()),
                OriginRule::Pattern(
                    Regex::new(r"^https://rust-preview\d+\.example\.test$").unwrap(),
                ),
            ]),
            true,
            false,
        ),
        (
            "continue",
            Origins::AllowList(vec![OriginRule::Exact(ALLOWED.into())]),
            true,
            true,
        ),
        (
            "predicate",
            Origins::Predicate(Arc::new(|value| Ok(value == Some(ALLOWED)))),
            true,
            false,
        ),
        (
            "async",
            Origins::AsyncPredicate(Arc::new(|value| {
                Box::pin(async move {
                    tokio::task::yield_now().await;
                    Ok(value.as_deref() == Some(ALLOWED))
                })
            })),
            true,
            false,
        ),
        ("empty", Origins::Any, false, false),
        ("empty-request", Origins::Any, false, false),
        ("missing-request", Origins::Any, false, false),
    ];
    let mut policies = policies
        .into_iter()
        .map(|(name, origins, credentials, preflight_continue)| {
            let mut options = CorsOptions {
                origins,
                methods: vec![Method::GET, Method::POST],
                allowed_headers: preflight_continue
                    .then(|| vec![HeaderName::from_static("x-rust-fixed")]),
                exposed_headers: vec![HeaderName::from_static("x-rust-trace")],
                credentials,
                max_age: Some(Duration::from_secs(99)),
                preflight_continue,
                options_success_status: StatusCode::OK,
            };
            if name == "empty" {
                options.methods.clear();
                options.allowed_headers = Some(Vec::new());
                options.exposed_headers.clear();
                options.max_age = Some(Duration::ZERO);
            }
            let cors = Cors::with_options(options).unwrap();
            (name, cors)
        })
        .collect::<Vec<_>>();
    policies.push(("default", Cors::default()));
    for (name, cors) in policies {
        let get = move |request_headers: HeaderMap| async move {
            let mut response_headers = HeaderMap::new();
            if name == "list" {
                let vary = match request_headers
                    .get(header::ORIGIN)
                    .and_then(|v| v.to_str().ok())
                {
                    Some(ALLOWED) => Some("Accept-Encoding, origin"),
                    Some(DENIED) => Some("*"),
                    _ => None,
                };
                if let Some(vary) = vary {
                    response_headers.insert(header::VARY, HeaderValue::from_static(vary));
                }
            }
            (StatusCode::ACCEPTED, response_headers)
        };
        let router = Router::new()
            .route("/rust", options(|| async { StatusCode::ACCEPTED }).get(get))
            .layer(middleware::from_fn_with_state(cors, apply));
        let mut actual = Vec::new();
        for method in [Method::GET, Method::OPTIONS] {
            for origin in [
                Some(ALLOWED),
                Some(DENIED),
                Some("https://rust-preview12.example.test"),
                Some("capacitor://localhost"),
                None,
            ] {
                let mut request = Request::builder()
                    .method(method.clone())
                    .uri("/rust")
                    .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST");
                if name != "missing-request" {
                    let requested = if name == "empty-request" {
                        ""
                    } else {
                        "x-rust-request"
                    };
                    request = request.header(header::ACCESS_CONTROL_REQUEST_HEADERS, requested);
                }
                if let Some(origin) = origin {
                    request = request.header(header::ORIGIN, origin);
                }
                let response = router
                    .clone()
                    .oneshot(request.body(Body::empty()).unwrap())
                    .await
                    .unwrap();
                let headers = response.headers();
                let mut collected = serde_json::Map::new();
                for key in &HEADERS {
                    if *key == header::VARY {
                        let mut vary = headers
                            .get_all(key)
                            .iter()
                            .flat_map(|value| value.to_str().unwrap().split(','))
                            .map(str::trim)
                            .collect::<Vec<_>>();
                        vary.sort_unstable();
                        if matches!(name, "predicate" | "async") && origin != Some(ALLOWED) {
                            // Denied requests can share a cache with allowed ones.
                            assert_eq!(vary, ["Origin"]);
                        } else if !vary.is_empty() {
                            collected.insert(key.to_string(), json!(vary.join(", ")));
                        }
                    } else if let Some(value) = headers.get(key) {
                        collected.insert(key.to_string(), json!(value.to_str().unwrap()));
                    }
                }
                actual.push(json!({
                    "method": method.as_str(),
                    "origin": origin,
                    "status": response.status().as_u16(),
                    "headers": collected,
                }));
            }
        }
        assert_eq!(json!(actual), expected[name], "CORS policy {name}");
    }
}

#[tokio::test]
async fn cors_factory_does_not_apply_headers_when_the_origin_predicate_fails() {
    let policy = Cors::with_options(CorsOptions {
        origins: Origins::Predicate(Arc::new(|_| Err(CorsError::OriginCheckFailed))),
        ..CorsOptions::default()
    })
    .unwrap();
    let router = Router::new()
        .route("/rust", options(|| async { StatusCode::OK }))
        .layer(middleware::from_fn_with_state(policy, apply));
    let response = router
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri("/rust")
                .header(header::ORIGIN, "https://rust-synthetic.example.test")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert!(
        !response
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN)
    );
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "application/json; charset=utf-8"
    );
    let body = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"error":"Internal Server Error"})
    );
}
