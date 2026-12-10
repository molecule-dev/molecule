//! Build an Axum server around application routes and bonded providers.

use std::future::Future;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{ConnectInfo, Extension, OriginalUri, Request, State};
use axum::http::{HeaderName, HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router, middleware};
use chrono::{SecondsFormat, Utc};
use serde_json::{Map, json};
use tokio::net::TcpListener;
use tower::{Layer, util::MapRequestLayer};

use crate::bond::{MissingBond, Registry};
use crate::error_tracking::{Context, RequestContext, Tag, capture_exception};
use crate::logger::{Entry, Level, Log};
use crate::middleware::body::BODY_PARSER;
use crate::middleware::cookies::COOKIE_PARSER;
use crate::middleware::cors::{CORS, Cors, apply};
use crate::process_lifecycle::{self, PROCESS_LIFECYCLE};
use crate::resource::UnexpectedHandlerFailure;

/// Application-specific check for accepting new requests.
pub trait Readiness: Send + Sync {
    fn is_ready(&self) -> Pin<Box<dyn Future<Output = bool> + Send + '_>>;
}

/// Install an address reported by the hosting runtime before resource middleware runs.
/// The resolver must authenticate the address source. If the host has no address,
/// this keeps the socket peer supplied by Axum.
pub fn with_trusted_client_address(
    router: Router,
    resolve: impl Fn(&Request) -> Option<IpAddr> + Clone + Send + Sync + 'static,
) -> Router {
    router.layer(middleware::from_fn(
        move |mut request: Request, next: middleware::Next| {
            if let Some(address) = resolve(&request) {
                request
                    .extensions_mut()
                    .insert(ConnectInfo(SocketAddr::new(address, 0)));
            }
            next.run(request)
        },
    ))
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
    portable_with_routes(
        Router::new(),
        api,
        before_body_parser,
        bonds,
        readiness,
        production,
    )
}

/// Mount raw routes at the application root, outside the normal `/api` parser.
pub fn portable_router_with_root_routes(
    api: Router,
    root_before_body_parser: Router,
    bonds: Arc<Registry>,
    readiness: Arc<dyn Readiness>,
    production: bool,
) -> Result<Router, MissingBond> {
    portable_with_routes(
        root_before_body_parser,
        api,
        Router::new(),
        bonds,
        readiness,
        production,
    )
}

fn portable_with_routes(
    root: Router,
    api: Router,
    raw_api: Router,
    bonds: Arc<Registry>,
    readiness: Arc<dyn Readiness>,
    production: bool,
) -> Result<Router, MissingBond> {
    let parser = bonds.require(BODY_PARSER)?;
    bonds.require(COOKIE_PARSER)?;
    let cors = bonds.require(CORS)?;
    let root = root.fallback(portable_not_found);
    let api = parser
        .mount(api)
        .merge(raw_api)
        .method_not_allowed_fallback(portable_not_found);
    let policies = PortablePolicies {
        production,
        log: Arc::new(Log::from_env(bonds.clone())),
        bonds: bonds.clone(),
    };
    let app = compose(root, api, bonds, readiness, (*cors).clone())
        .method_not_allowed_fallback(portable_not_found)
        .layer(middleware::map_response_with_state(
            policies,
            portable_response,
        ));
    Ok(Router::new().fallback_service(MapRequestLayer::new(trim_final_slash).layer(app)))
}

fn trim_final_slash(mut request: Request) -> Request {
    let original = request.uri().clone();
    if let Some(path) = original
        .path()
        .strip_suffix('/')
        .filter(|path| !path.is_empty())
    {
        let path = original
            .query()
            .map_or_else(|| path.to_owned(), |query| format!("{path}?{query}"));
        let mut parts = original.clone().into_parts();
        if let Ok(path_and_query) = path.parse() {
            parts.path_and_query = Some(path_and_query);
            if let Ok(uri) = Uri::from_parts(parts) {
                if request.extensions().get::<OriginalUri>().is_none() {
                    request.extensions_mut().insert(OriginalUri(original));
                }
                *request.uri_mut() = uri;
            }
        }
    }
    request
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

#[derive(Clone)]
struct PortablePolicies {
    production: bool,
    log: Arc<Log>,
    bonds: Arc<Registry>,
}

async fn portable_response(
    State(policies): State<PortablePolicies>,
    method: Method,
    mut response: Response,
) -> Response {
    if response
        .extensions_mut()
        .remove::<UnexpectedHandlerFailure>()
        .is_some()
    {
        let message = "An API request failed.";
        policies.log.emit(Entry {
            level: Level::Error,
            message,
            fields: &Map::new(),
        });
        let context = Context {
            tags: Some([("source".to_owned(), Tag::Text("axum".to_owned()))].into()),
            request: Some(RequestContext {
                method: Some(method.to_string()),
                ..RequestContext::default()
            }),
            ..Context::default()
        };
        capture_exception(&policies.bonds, &json!({"message":message}), Some(&context));
    }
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
    if headers.get(header::CONTENT_TYPE) == Some(&HeaderValue::from_static("application/json")) {
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
    }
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
    if policies.production {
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
