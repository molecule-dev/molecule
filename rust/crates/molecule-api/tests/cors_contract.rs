use std::{sync::Arc, time::Duration};

use axum::{
    Router,
    body::Body,
    extract::Request,
    http::{HeaderName, Method, StatusCode, header},
    middleware,
    routing::options,
};
use molecule_api::{
    bond::Registry,
    middleware::cors::{
        AxumCors, CORS_FACTORY, Cors, CorsError, CorsOptions, OriginRule, Origins, apply,
    },
};
use regex_lite::Regex;
use tower::ServiceExt;

#[tokio::test]
async fn cors_factory_configures_methods_header_policy_and_preflight_continuation() {
    let registry = Registry::default();
    assert!(registry.get(CORS_FACTORY).is_none());
    registry.bond(CORS_FACTORY, Arc::new(AxumCors));
    let factory = registry.require(CORS_FACTORY).unwrap();
    let policy = factory
        .create(CorsOptions {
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
        })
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
                .contains_key(header::ACCESS_CONTROL_EXPOSE_HEADERS),
            allowed
        );
        if allowed {
            assert_eq!(
                response.headers()[header::ACCESS_CONTROL_EXPOSE_HEADERS],
                "x-rust-response"
            );
        }
    }
}

#[tokio::test]
async fn cors_factory_refuses_wildcard_credentials_and_accepts_public_preflight() {
    for origins in [Origins::Any, Origins::Reflect] {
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
}
