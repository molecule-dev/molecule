use std::{net::SocketAddr, num::NonZeroU32, sync::Arc};

use async_trait::async_trait;
use axum::{
    Extension, Json, Router,
    extract::{ConnectInfo, FromRequest, Path, Query, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    middleware::{body::JsonBody, validation::ValidationIssue},
    rate_limit::{Throttle, throttle},
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    Artifact, ArtifactStatus, CreateArtifact, CreateRollout, DeviceIdentity, DeviceReport,
    Firmware, Rollout, RolloutError, RolloutStatus, UpdateArtifact,
};

/// Verify credentials from an application device token or transport identity.
#[async_trait]
pub trait DeviceAuthorization: Send + Sync {
    async fn authenticate(&self, headers: &HeaderMap) -> Option<DeviceIdentity>;
}

#[derive(Clone)]
pub struct FirmwareRoutes {
    firmware: Firmware,
    auth: Auth,
    registry: Arc<Registry>,
    device_auth: Arc<dyn DeviceAuthorization>,
}

impl FirmwareRoutes {
    pub fn new(
        firmware: Firmware,
        auth: Auth,
        registry: Arc<Registry>,
        device_auth: Arc<dyn DeviceAuthorization>,
    ) -> Self {
        Self {
            firmware,
            auth,
            registry,
            device_auth,
        }
    }

    pub fn router(&self) -> Router {
        self.router_at("/firmware")
    }

    /// Mount the same resource routes at the host application's firmware prefix.
    pub fn router_at(&self, base: &str) -> Router {
        let limiter = Throttle::for_resource(self.registry.clone(), |request: &Request| {
            request
                .extensions()
                .get::<ConnectInfo<SocketAddr>>()
                .map_or_else(
                    || "resource:firmware:device-status:ip:unknown".to_owned(),
                    |address| format!("resource:firmware:device-status:ip:{}", address.0.ip()),
                )
        });
        Router::new()
            .route(base, get(list).post(create))
            .route(&format!("{base}/{{id}}"), get(read).put(update))
            .route(&format!("{base}/{{id}}/publish"), post(publish))
            .route(&format!("{base}/rollouts"), post(start))
            .route(&format!("{base}/rollouts/list"), get(rollouts))
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
            .route(
                &format!("{base}/rollouts/{{rollout_id}}/devices/{{device_id}}/status"),
                post(report)
                    .route_layer(middleware::from_fn_with_state(limiter, throttle))
                    .route_layer(middleware::from_fn(device_report_no_store)),
            )
            .with_state(self.clone())
    }

    fn message(&self, key: &'static str, fallback: &'static str) -> String {
        translate(
            &self.registry,
            key,
            None,
            TranslateOptions {
                default_value: Some(fallback),
                ..TranslateOptions::default()
            },
        )
    }

    fn error(&self, status: StatusCode, key: &'static str, fallback: &'static str) -> Response {
        (status, Json(json!({"error":self.message(key, fallback)}))).into_response()
    }

    fn missing(&self) -> Response {
        self.error(
            StatusCode::NOT_FOUND,
            "firmware.notFound",
            "Firmware version not found.",
        )
    }

    fn task_missing(&self) -> Response {
        self.error(
            StatusCode::NOT_FOUND,
            "firmware.taskNotFound",
            "Firmware update task not found.",
        )
    }

    fn failed(&self) -> Response {
        self.error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "errors.internalServer",
            "Internal server error",
        )
    }

    fn validation(&self, issue: ValidationIssue) -> Response {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error":self.message("validation.failed", "Validation failed"), "errors":[issue],
            })),
        )
            .into_response()
    }
}

#[derive(Deserialize)]
struct ArtifactQuery {
    device_type: Option<String>,
    status: Option<ArtifactStatus>,
    page: Option<u32>,
    limit: Option<u32>,
}

#[derive(Deserialize)]
struct RolloutQuery {
    firmware_id: Option<String>,
    status: Option<RolloutStatus>,
    page: Option<u32>,
    limit: Option<u32>,
}

async fn list(
    State(app): State<FirmwareRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    query: Result<Query<ArtifactQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Vec<Artifact>>, Response> {
    let Query(query) =
        query.map_err(|_| app.validation(issue("query", "Invalid query", "invalid_type")))?;
    let page = pagination(query.page, query.limit).map_err(|issue| app.validation(issue))?;
    app.firmware
        .artifacts(owner, query.device_type.as_deref(), query.status, page)
        .await
        .map(Json)
        .map_err(|_| app.failed())
}

async fn read(
    State(app): State<FirmwareRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Artifact>, Response> {
    let id = id.parse().map_err(|_| app.missing())?;
    app.firmware
        .artifact(owner, id)
        .await
        .map_err(|_| app.failed())?
        .map(Json)
        .ok_or_else(|| app.missing())
}

async fn create(
    State(app): State<FirmwareRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Artifact>), Response> {
    let input: CreateArtifact = parse(value).map_err(|issue| app.validation(issue))?;
    require_text(&input.version, "version").map_err(|issue| app.validation(issue))?;
    require_text(&input.device_type, "device_type").map_err(|issue| app.validation(issue))?;
    artifact_url(input.download_url.as_deref()).map_err(|issue| app.validation(issue))?;
    app.firmware
        .create(owner, input)
        .await
        .map(|artifact| (StatusCode::CREATED, Json(artifact)))
        .map_err(|_| app.failed())
}

async fn update(
    State(app): State<FirmwareRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<Artifact>, Response> {
    let id = id.parse().map_err(|_| app.missing())?;
    let patch: UpdateArtifact = parse(value).map_err(|issue| app.validation(issue))?;
    artifact_url(
        patch
            .download_url
            .as_ref()
            .and_then(|value| value.as_deref()),
    )
    .map_err(|issue| app.validation(issue))?;
    app.firmware
        .update(owner, id, patch)
        .await
        .map_err(|_| app.failed())?
        .map(Json)
        .ok_or_else(|| app.missing())
}

async fn publish(
    State(app): State<FirmwareRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Artifact>, Response> {
    let id = id.parse().map_err(|_| app.missing())?;
    app.firmware
        .publish(owner, id)
        .await
        .map_err(|_| app.failed())?
        .map(Json)
        .ok_or_else(|| app.missing())
}

async fn start(
    State(app): State<FirmwareRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Rollout>), Response> {
    let body: CreateRollout = parse(value).map_err(|issue| app.validation(issue))?;
    require_text(&body.firmware_id, "firmware_id").map_err(|issue| app.validation(issue))?;
    if body.device_ids.len() > 10_000 {
        return Err(app.validation(issue("device_ids", "Too many devices", "too_big")));
    }
    app.firmware
        .start(owner, body)
        .await
        .map(|rollout| (StatusCode::CREATED, Json(rollout)))
        .map_err(|error| match error {
            RolloutError::NotFound => app.missing(),
            RolloutError::NotPublished => app.error(
                StatusCode::BAD_REQUEST,
                "firmware.notPublished",
                "Firmware must be published before rollout.",
            ),
            RolloutError::NoTargets => app.error(
                StatusCode::BAD_REQUEST,
                "firmware.rolloutTargetsRequired",
                "At least one owned device id or a fleet with members is required.",
            ),
            RolloutError::Database => app.failed(),
        })
}

async fn rollouts(
    State(app): State<FirmwareRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    query: Result<Query<RolloutQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Vec<Rollout>>, Response> {
    let Query(query) =
        query.map_err(|_| app.validation(issue("query", "Invalid query", "invalid_type")))?;
    let page = pagination(query.page, query.limit).map_err(|issue| app.validation(issue))?;
    let artifact = match query.firmware_id.filter(|id| !id.is_empty()) {
        Some(value) => {
            let Ok(id) = value.parse() else {
                return Ok(Json(Vec::new()));
            };
            Some(id)
        }
        None => None,
    };
    app.firmware
        .rollouts(owner, artifact, query.status, page)
        .await
        .map(Json)
        .map_err(|_| app.failed())
}

async fn report(
    State(app): State<FirmwareRoutes>,
    Path((rollout_id, device_id)): Path<(String, String)>,
    request: Request,
) -> Result<Json<Value>, Response> {
    let actor = app
        .device_auth
        .authenticate(request.headers())
        .await
        .ok_or_else(|| {
            app.error(
                StatusCode::UNAUTHORIZED,
                "devices.invalidToken",
                "Invalid device token.",
            )
        })?;
    if device_id.parse::<Uuid>().ok() != Some(actor.device_id) {
        return Err(app.error(
            StatusCode::FORBIDDEN,
            "devices.tokenMismatch",
            "Token does not match device.",
        ));
    }
    let id = rollout_id.parse().map_err(|_| app.task_missing())?;
    let body = JsonBody::<Value>::from_request(request, &())
        .await
        .map_err(IntoResponse::into_response)?;
    let report: DeviceReport = parse(body.value).map_err(|issue| app.validation(issue))?;
    let found = app
        .firmware
        .report(actor, id, report)
        .await
        .map_err(|_| app.failed())?;
    found
        .then_some(Json(json!({"ok":true})))
        .ok_or_else(|| app.task_missing())
}

async fn authenticate(
    State(app): State<FirmwareRoutes>,
    mut request: Request,
    next: Next,
) -> Result<Response, Response> {
    let session = app
        .auth
        .verify_session(request.headers(), request.method())
        .await
        .map_err(|error| match error {
            AuthenticationError::Unauthorized => app.error(
                StatusCode::UNAUTHORIZED,
                "auth.unauthorized",
                "Unauthorized",
            ),
            AuthenticationError::Unavailable => app.failed(),
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    Ok(next.run(request).await)
}

async fn device_report_no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn pagination(page: Option<u32>, limit: Option<u32>) -> Result<Page, ValidationIssue> {
    let page = page.unwrap_or(1);
    if page == 0 {
        return Err(issue("page", "Page must be positive", "too_small"));
    }
    let limit = NonZeroU32::new(limit.unwrap_or(50))
        .filter(|value| value.get() <= 500)
        .ok_or_else(|| issue("limit", "Limit must be between one and 500", "out_of_range"))?;
    Ok(Page {
        offset: (page - 1).saturating_mul(limit.get()),
        limit,
    })
}

fn require_text(value: &str, field: &str) -> Result<(), ValidationIssue> {
    if value.is_empty() {
        return Err(issue(field, "String is too short", "too_small"));
    }
    Ok(())
}

fn artifact_url(value: Option<&str>) -> Result<(), ValidationIssue> {
    let Some(value) = value else { return Ok(()) };
    if url::Url::parse(value).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
    }) {
        return Ok(());
    }
    Err(issue(
        "download_url",
        "Invalid HTTP download URL",
        "invalid_format",
    ))
}

fn parse<T: DeserializeOwned>(value: Value) -> Result<T, ValidationIssue> {
    serde_path_to_error::deserialize(value).map_err(|error| {
        issue(
            &error.path().to_string(),
            "Invalid or missing value",
            "invalid_type",
        )
    })
}

fn issue(field: &str, message: &str, code: &str) -> ValidationIssue {
    ValidationIssue::new(field, message, code)
}
