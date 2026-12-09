//! Build an Axum server around application routes and bonded providers.

use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Extension, State};
use axum::http::{HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router, middleware};
use chrono::{SecondsFormat, Utc};
use serde_json::json;
use tokio::net::TcpListener;

use crate::bond::{MissingBond, Registry};
use crate::middleware::body::BODY_PARSER;
use crate::middleware::cookies::COOKIE_PARSER;
use crate::middleware::cors::{CORS, Cors, apply};
use crate::process_lifecycle::{self, PROCESS_LIFECYCLE};

/// Application-specific check for accepting new requests.
pub trait Readiness: Send + Sync {
    fn is_ready(&self) -> Pin<Box<dyn Future<Output = bool> + Send + '_>>;
}

/// Compose project routes under `/api` with health checks and bonded state.
pub fn router(
    api: Router,
    bonds: Arc<Registry>,
    readiness: Arc<dyn Readiness>,
    cors: Cors,
) -> Router {
    let cors = bonds.get(CORS).map_or(cors, |bond| (*bond).clone());
    let api = match bonds.get(BODY_PARSER) {
        Some(parser) => parser.mount(api),
        None => api,
    };
    compose(Router::new(), api, bonds, readiness, cors)
}

/// Compose the portable server profile with explicit middleware and pre-parser routes.
///
/// Mount signed webhook routes in `before_body_parser` to preserve their bytes.
/// Both route sets inherit the same cookie and CORS policy.
pub fn portable_router(
    api: Router,
    before_body_parser: Router,
    bonds: Arc<Registry>,
    readiness: Arc<dyn Readiness>,
    production: bool,
) -> Result<Router, MissingBond> {
    let parser = bonds.require(BODY_PARSER)?;
    bonds.require(COOKIE_PARSER)?;
    let cors = bonds.require(CORS)?;
    let root = Router::new().fallback(portable_not_found);
    let api = parser
        .mount(api)
        .merge(before_body_parser)
        .method_not_allowed_fallback(portable_not_found);
    Ok(compose(root, api, bonds, readiness, (*cors).clone())
        .method_not_allowed_fallback(portable_not_found)
        .layer(middleware::map_response_with_state(
            production,
            portable_response,
        )))
}

fn compose(
    root: Router,
    api: Router,
    bonds: Arc<Registry>,
    readiness: Arc<dyn Readiness>,
    cors: Cors,
) -> Router {
    let app = root.nest("/api", api).route("/health", get(health));
    let app = match bonds.get(PROCESS_LIFECYCLE) {
        Some(lifecycle) => process_lifecycle::mount(app, lifecycle),
        None => app
            .route("/health/live", get(live))
            .route("/health/ready", get(ready)),
    };
    app.layer(Extension(bonds))
        .layer(Extension(readiness))
        .layer(middleware::from_fn_with_state(cors, apply))
}

async fn portable_not_found() -> impl IntoResponse {
    (
        StatusCode::NOT_FOUND,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        "404 Not Found",
    )
}

async fn portable_response(State(production): State<bool>, mut response: Response) -> Response {
    let status = response.status();
    if matches!(
        status,
        StatusCode::NO_CONTENT | StatusCode::RESET_CONTENT | StatusCode::NOT_MODIFIED
    ) {
        *response.body_mut() = Body::empty();
        let headers = response.headers_mut();
        headers.remove(header::CONTENT_TYPE);
        if status != StatusCode::NO_CONTENT
            || headers
                .get(header::CONTENT_LENGTH)
                .is_none_or(|length| length != "0")
        {
            headers.remove(header::CONTENT_LENGTH);
        }
    }
    let headers = response.headers_mut();
    for (name, value) in [
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("x-xss-protection", "0"),
        ("referrer-policy", "strict-origin-when-cross-origin"),
        ("content-security-policy", "frame-ancestors 'none'"),
    ] {
        headers
            .entry(HeaderName::from_static(name))
            .or_insert(HeaderValue::from_static(value));
    }
    if production {
        headers
            .entry("strict-transport-security")
            .or_insert(HeaderValue::from_static(
                "max-age=31536000; includeSubDomains; preload",
            ));
    }
    response
}

/// Serve the application on a bound socket and drain requests on shutdown.
pub async fn serve(
    listener: TcpListener,
    app: Router,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> io::Result<()> {
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await
}

async fn health() -> impl IntoResponse {
    Json(
        json!({ "status": "ok", "timestamp": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true) }),
    )
}

async fn live() -> impl IntoResponse {
    Json(json!({ "status": "ok" }))
}

async fn ready(Extension(readiness): Extension<Arc<dyn Readiness>>) -> Response {
    if readiness.is_ready().await {
        return live().await.into_response();
    }
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({ "status": "unavailable" })),
    )
        .into_response()
}
