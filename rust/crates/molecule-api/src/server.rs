//! Build an Axum server around application routes and bonded providers.

use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;

use axum::extract::Extension;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router, middleware};
use chrono::{SecondsFormat, Utc};
use serde_json::json;
use tokio::net::TcpListener;

use crate::bond::Registry;
use crate::middleware::body::BODY_PARSER;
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
    let app = Router::new()
        .nest("/api", api)
        .route("/health", get(health));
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
