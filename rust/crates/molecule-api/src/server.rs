//! Build an Axum server around application routes and bonded providers.

use std::future::Future;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{ConnectInfo, Extension, OriginalUri, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri, header};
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
use crate::resource::{
    Error as ResourceError, PortableError, TaggedErrorInfo, UnexpectedHandlerFailure,
};
use crate::secrets::{Definitions, config_report, log_config_report};

/// Default HTTP port matching `@molecule/api-server-default-express`.
pub const DEFAULT_PORT: u16 = 4000;
/// Default graceful shutdown drain timeout in milliseconds (25 s).
pub const DEFAULT_SHUTDOWN_TIMEOUT_MS: u64 = 25_000;
/// Default load-balancer flip wait in production (5 s).
pub const DEFAULT_PRODUCTION_FLIP_WAIT_MS: u64 = 5_000;

/// Resolve the server listen port from `PORT`, defaulting to `4000`.
pub fn resolve_port(configured: Option<&str>) -> u16 {
    configured
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or(DEFAULT_PORT)
}

/// Apply standard security headers without overwriting any header already set by a route handler.
pub fn apply_security_headers(headers: &mut HeaderMap, production: bool) {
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
}

/// Standalone Axum middleware that attaches Molecule's baseline security headers.
pub async fn security_headers(
    State(production): State<bool>,
    request: Request,
    next: middleware::Next,
) -> Response {
    let mut response = next.run(request).await;
    apply_security_headers(response.headers_mut(), production);
    response
}

/// Classify a candidate tagged error (requires both an HTTP status and a non-empty `error_key`).
///
/// Missing or blank messages default to `"Error"` matching `@molecule/api-server-default-express`.
pub fn classify_tagged_error(
    status: Option<StatusCode>,
    error_key: Option<&str>,
    message: Option<&str>,
) -> Option<TaggedErrorInfo> {
    let status = status?;
    let error_key = error_key.map(str::trim).filter(|key| !key.is_empty())?;
    let message = message
        .map(str::trim)
        .filter(|msg| !msg.is_empty())
        .unwrap_or("Error");
    Some(TaggedErrorInfo {
        status,
        error_key: error_key.to_owned().into(),
        message: Some(message.to_owned()),
    })
}

/// Terminal error classifications handled by `error_response`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ServerErrorKind {
    Unauthorized { trailing_period: bool },
    Tagged(TaggedErrorInfo),
    Unexpected { message: String },
}

/// Convert a terminal server error into an HTTP response with exact logging & error-tracking semantics.
///
/// - `Unauthorized`: returns 401 plain text without error logging or `capture_exception`.
/// - `Tagged`: logs `Warn` only when `status >= 500`, skips `capture_exception`, returns `{ error, errorKey }`.
/// - `Unexpected`: logs `Error`, calls `capture_exception`, and returns opaque `500 { "error": "Internal Server Error" }`.
pub fn error_response(
    bonds: &Arc<Registry>,
    method: &Method,
    url: &str,
    error: ServerErrorKind,
) -> Response {
    match error {
        ServerErrorKind::Unauthorized { trailing_period } => {
            PortableError::Unauthorized { trailing_period }.into_response()
        }
        ServerErrorKind::Tagged(info) => {
            if info.status.as_u16() >= 500 {
                let mut fields = Map::new();
                fields.insert(
                    "errorKey".to_owned(),
                    serde_json::Value::String(info.error_key.to_string()),
                );
                Log::from_env(Arc::clone(bonds)).emit(Entry {
                    level: Level::Warn,
                    message: info.message.as_deref().unwrap_or("Error"),
                    fields: &fields,
                });
            }
            ResourceError::new(
                info.status,
                info.error_key,
                info.message.unwrap_or_else(|| "Error".to_owned()),
            )
            .into_response()
        }
        ServerErrorKind::Unexpected { message } => {
            Log::from_env(Arc::clone(bonds)).emit(Entry {
                level: Level::Error,
                message: &message,
                fields: &Map::new(),
            });
            let context = Context {
                tags: Some([("source".to_owned(), Tag::Text("axum".to_owned()))].into()),
                request: Some(RequestContext {
                    method: Some(method.to_string()),
                    url: Some(url.to_owned()),
                    ..RequestContext::default()
                }),
                ..Context::default()
            };
            capture_exception(bonds, &json!({ "message": message }), Some(&context));
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
                Json(json!({ "error": "Internal Server Error" })),
            )
                .into_response()
        }
    }
}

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

/// Compose project routes under `/api` with health checks, security headers, and bonded state.
pub fn router(
    api: Router,
    bonds: Arc<Registry>,
    readiness: Arc<dyn Readiness>,
    cors: Cors,
) -> Router {
    let production = std::env::var("NODE_ENV").as_deref() == Ok("production");
    router_with_options(
        Router::new(),
        api,
        Router::new(),
        bonds,
        readiness,
        cors,
        production,
    )
}

/// Compose standard server routes with optional pre-API root routes, pre-body-parser `/api` routes,
/// security headers, CORS, and health probes.
pub fn router_with_options(
    pre_api_router: Router,
    api: Router,
    pre_body_parser: Router,
    bonds: Arc<Registry>,
    readiness: Arc<dyn Readiness>,
    cors: Cors,
    production: bool,
) -> Router {
    let cors = bonds.get(CORS).map_or(cors, |bond| (*bond).clone());
    let parsed_api = match bonds.get(BODY_PARSER) {
        Some(parser) => parser.mount(api),
        None => api,
    };
    compose(
        pre_api_router,
        parsed_api.merge(pre_body_parser),
        bonds,
        readiness,
        cors,
    )
    .layer(middleware::from_fn_with_state(production, security_headers))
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
    apply_security_headers(headers, policies.production);
    response
}

/// Lifecycle tuning options for `ServerFactory`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ServerLifecycleOptions {
    pub disabled: bool,
    pub drain_timeout: Duration,
    pub lb_flip_wait: Duration,
}

impl Default for ServerLifecycleOptions {
    fn default() -> Self {
        let production = std::env::var("NODE_ENV").as_deref() == Ok("production");
        Self {
            disabled: false,
            drain_timeout: Duration::from_millis(DEFAULT_SHUTDOWN_TIMEOUT_MS),
            lb_flip_wait: if production {
                Duration::from_millis(DEFAULT_PRODUCTION_FLIP_WAIT_MS)
            } else {
                Duration::ZERO
            },
        }
    }
}

/// One-shot callback invoked with the bound listener address right before accepting requests.
pub type ServerCreatedHook = Box<dyn FnOnce(SocketAddr) + Send>;
pub type BootHook =
    Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = io::Result<()>> + Send>> + Send>;
pub type RouterHook = Box<dyn FnOnce() -> io::Result<Router> + Send>;

/// Canonical server startup orchestrator mirroring `createServerFactory` in
/// `@molecule/api-server-default-express`.
pub struct ServerFactory {
    bonds: Arc<Registry>,
    readiness: Arc<dyn Readiness>,
    cors: Cors,
    production: bool,
    lifecycle: ServerLifecycleOptions,
    definitions: Option<Arc<Definitions>>,
    run_migrations: Option<BootHook>,
    setup_bonds: Option<BootHook>,
    post_bonds_setup: Option<BootHook>,
    pre_api_router: Option<RouterHook>,
    pre_body_parser: Option<RouterHook>,
    get_router: RouterHook,
    server_created_hooks: Mutex<Vec<ServerCreatedHook>>,
}

impl ServerFactory {
    pub fn new(
        bonds: Arc<Registry>,
        readiness: Arc<dyn Readiness>,
        get_router: impl FnOnce() -> io::Result<Router> + Send + 'static,
    ) -> Self {
        let production = std::env::var("NODE_ENV").as_deref() == Ok("production");
        Self {
            bonds,
            readiness,
            cors: Cors::from_environment(),
            production,
            lifecycle: ServerLifecycleOptions::default(),
            definitions: None,
            run_migrations: None,
            setup_bonds: None,
            post_bonds_setup: None,
            pre_api_router: None,
            pre_body_parser: None,
            get_router: Box::new(get_router),
            server_created_hooks: Mutex::new(Vec::new()),
        }
    }

    pub fn with_cors(mut self, cors: Cors) -> Self {
        self.cors = cors;
        self
    }

    pub fn with_production(mut self, production: bool) -> Self {
        self.production = production;
        self
    }

    pub fn with_lifecycle(mut self, lifecycle: ServerLifecycleOptions) -> Self {
        self.lifecycle = lifecycle;
        self
    }

    pub fn with_secret_definitions(mut self, definitions: Arc<Definitions>) -> Self {
        self.definitions = Some(definitions);
        self
    }

    pub fn with_migrations(
        mut self,
        hook: impl FnOnce() -> Pin<Box<dyn Future<Output = io::Result<()>> + Send>> + Send + 'static,
    ) -> Self {
        self.run_migrations = Some(Box::new(hook));
        self
    }

    pub fn with_setup_bonds(
        mut self,
        hook: impl FnOnce() -> Pin<Box<dyn Future<Output = io::Result<()>> + Send>> + Send + 'static,
    ) -> Self {
        self.setup_bonds = Some(Box::new(hook));
        self
    }

    pub fn with_post_bonds_setup(
        mut self,
        hook: impl FnOnce() -> Pin<Box<dyn Future<Output = io::Result<()>> + Send>> + Send + 'static,
    ) -> Self {
        self.post_bonds_setup = Some(Box::new(hook));
        self
    }

    pub fn with_pre_api_router(
        mut self,
        hook: impl FnOnce() -> io::Result<Router> + Send + 'static,
    ) -> Self {
        self.pre_api_router = Some(Box::new(hook));
        self
    }

    pub fn with_pre_body_parser(
        mut self,
        hook: impl FnOnce() -> io::Result<Router> + Send + 'static,
    ) -> Self {
        self.pre_body_parser = Some(Box::new(hook));
        self
    }

    /// Register a one-shot hook drained and invoked right before the server starts accepting traffic.
    pub fn register_server_created_hook(&self, hook: impl FnOnce(SocketAddr) + Send + 'static) {
        self.server_created_hooks
            .lock()
            .unwrap()
            .push(Box::new(hook));
    }

    /// Execute the ordered startup lifecycle, serve requests on `listener`, and drain cleanly on `shutdown`.
    pub async fn start_on(
        self,
        listener: TcpListener,
        shutdown: impl Future<Output = ()> + Send + 'static,
    ) -> io::Result<()> {
        if let Some(migrate) = self.run_migrations {
            migrate().await?;
        }
        if let Some(setup) = self.setup_bonds {
            setup().await?;
        }
        if let Some(post) = self.post_bonds_setup {
            post().await?;
        }
        let pre_api = match self.pre_api_router {
            Some(hook) => hook()?,
            None => Router::new(),
        };
        let pre_body = match self.pre_body_parser {
            Some(hook) => hook()?,
            None => Router::new(),
        };
        let api = (self.get_router)()?;
        let app = router_with_options(
            pre_api,
            api,
            pre_body,
            Arc::clone(&self.bonds),
            self.readiness,
            self.cors,
            self.production,
        );
        let addr = listener.local_addr()?;
        let hooks = std::mem::take(&mut *self.server_created_hooks.lock().unwrap());
        for hook in hooks {
            hook(addr);
        }
        let lifecycle = (!self.lifecycle.disabled)
            .then(|| self.bonds.get(PROCESS_LIFECYCLE))
            .flatten();
        if let Some(lifecycle) = &lifecycle {
            lifecycle.mark_ready();
        }
        if let Some(definitions) = &self.definitions {
            let report = config_report(&self.bonds, definitions, None).await;
            log_config_report(&self.bonds, report);
        }
        let drain_timeout = self.lifecycle.drain_timeout;
        let flip_wait = self.lifecycle.lb_flip_wait;
        let drain_lifecycle = lifecycle.clone();
        let graceful = async move {
            shutdown.await;
            if let Some(lifecycle) = drain_lifecycle {
                lifecycle.start_draining(None);
                let _ = tokio::time::timeout(drain_timeout, lifecycle.run_drain_hooks(None)).await;
                if !flip_wait.is_zero() {
                    tokio::time::sleep(flip_wait).await;
                }
            }
        };
        let serve_result = serve(listener, app, graceful).await;
        if let Some(lifecycle) = lifecycle {
            let _ = tokio::time::timeout(drain_timeout, lifecycle.run_shutdown_hooks(None)).await;
        }
        serve_result
    }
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
