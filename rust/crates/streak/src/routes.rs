use std::sync::Arc;

use async_trait::async_trait;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use molecule_api_auth::{Auth, AuthenticationError};
use serde_json::json;
use uuid::Uuid;

use crate::{Config, Overrides, Streaks};

/// Application-side policy for the reset window and freeze allowance.
#[async_trait]
pub trait ConfigResolver: Send + Sync {
    /// Return `None` when the policy is unavailable. The route applies platform defaults.
    async fn resolve(&self, user: Uuid, activity_kind: &str) -> Option<Overrides>;
}

/// Stock authenticated streak endpoints. User, time, and policy are server-owned.
#[derive(Clone)]
pub struct StreakResource {
    store: Streaks,
    auth: Auth,
    resolver: Option<Arc<dyn ConfigResolver>>,
}

impl StreakResource {
    pub fn new(store: Streaks, auth: Auth) -> Self {
        Self {
            store,
            auth,
            resolver: None,
        }
    }

    pub fn with_resolver(mut self, resolver: Arc<dyn ConfigResolver>) -> Self {
        self.resolver = Some(resolver);
        self
    }

    pub fn resolver(&self) -> Option<&dyn ConfigResolver> {
        self.resolver.as_deref()
    }

    pub fn clear_resolver(&mut self) -> bool {
        self.resolver.take().is_some()
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/streaks/{activity_kind}", get(read).post(record))
            .route("/streaks/{activity_kind}/freeze", post(freeze))
            .with_state(self.clone())
    }

    async fn config(&self, user: Uuid, kind: String) -> Config {
        let overrides = match &self.resolver {
            Some(resolver) => resolver.resolve(user, &kind).await.unwrap_or_default(),
            None => Overrides::default(),
        };
        Config {
            activity_kind: kind,
            overrides,
        }
    }

    async fn user(
        &self,
        headers: &HeaderMap,
        method: Method,
        kind: &str,
        failure: Failure,
    ) -> Result<Uuid, Failure> {
        let session =
            self.auth
                .verify_session(headers, &method)
                .await
                .map_err(|error| match error {
                    AuthenticationError::Unauthorized => Failure(
                        StatusCode::UNAUTHORIZED,
                        "resource.error.unauthorized",
                        "Unauthorized.",
                    ),
                    AuthenticationError::Unavailable => failure,
                })?;
        if kind.is_empty() {
            return Err(Failure(
                StatusCode::BAD_REQUEST,
                "streak.error.missingActivityKind",
                "activity_kind is required",
            ));
        }
        Ok(session.user_id)
    }
}

#[derive(Clone, Copy)]
struct Failure(StatusCode, &'static str, &'static str);

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"errorKey":self.1,"error":self.2}))).into_response()
    }
}

async fn read(
    State(resource): State<StreakResource>,
    Path(kind): Path<String>,
    headers: HeaderMap,
) -> Result<Json<crate::Streak>, Failure> {
    let failure = Failure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "streak.error.readFailed",
        "Failed to read streak",
    );
    let user = resource.user(&headers, Method::GET, &kind, failure).await?;
    resource
        .store
        .read(user, &kind)
        .await
        .map(Json)
        .map_err(|_| failure)
}

async fn record(
    State(resource): State<StreakResource>,
    Path(kind): Path<String>,
    headers: HeaderMap,
) -> Result<Json<crate::Update>, Failure> {
    let failure = Failure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "streak.error.recordFailed",
        "Failed to record streak activity",
    );
    let user = resource
        .user(&headers, Method::POST, &kind, failure)
        .await?;
    let config = resource.config(user, kind).await;
    resource
        .store
        .record(user, &config, Utc::now())
        .await
        .map(Json)
        .map_err(|_| failure)
}

async fn freeze(
    State(resource): State<StreakResource>,
    Path(kind): Path<String>,
    headers: HeaderMap,
) -> Result<Json<crate::Update>, Failure> {
    let failure = Failure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "streak.error.freezeFailed",
        "Failed to consume streak freeze",
    );
    let user = resource
        .user(&headers, Method::POST, &kind, failure)
        .await?;
    let config = resource.config(user, kind).await;
    resource
        .store
        .freeze(user, &config)
        .await
        .map(Json)
        .map_err(|_| failure)
}
