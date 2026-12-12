use std::{net::SocketAddr, num::NonZeroU32, sync::Arc};

use async_trait::async_trait;
use axum::{
    Extension, Json, Router,
    extract::{ConnectInfo, FromRequest, Path, RawQuery, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    middleware::{
        body::JsonBody,
        validation::{ValidationIssue, coerce_number, query_values},
    },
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
}

#[derive(Deserialize)]
struct RolloutQuery {
    firmware_id: Option<String>,
    status: Option<RolloutStatus>,
}

async fn list(
    State(app): State<FirmwareRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    RawQuery(raw): RawQuery,
) -> Result<Json<Vec<Artifact>>, Response> {
    let (query, page): (ArtifactQuery, _) =
        list_query(raw.as_deref().unwrap_or_default()).map_err(|issue| app.validation(issue))?;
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
    RawQuery(raw): RawQuery,
) -> Result<Json<Vec<Rollout>>, Response> {
    let (query, page): (RolloutQuery, _) =
        list_query(raw.as_deref().unwrap_or_default()).map_err(|issue| app.validation(issue))?;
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
    let body = JsonBody::<Value>::from_request(request, &())
        .await
        .map_err(IntoResponse::into_response)?;
    let report: DeviceReport = parse(body.value).map_err(|issue| app.validation(issue))?;
    if device_id.parse::<Uuid>().ok() != Some(actor.device_id) {
        return Err(app.error(
            StatusCode::FORBIDDEN,
            "devices.tokenMismatch",
            "Token does not match device.",
        ));
    }
    let id = rollout_id.parse().map_err(|_| app.task_missing())?;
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

fn list_query<T: DeserializeOwned>(raw: &str) -> Result<(T, Page), ValidationIssue> {
    let mut fields = query_values(raw);
    let page = positive_integer(fields.remove("page").as_ref(), "page", 1)?;
    let limit = positive_integer(fields.remove("limit").as_ref(), "limit", 50)?;
    if limit > 500 {
        return Err(issue(
            "limit",
            "Too big: expected number to be <=500",
            "too_big",
        ));
    }
    let offset = (page - 1).saturating_mul(limit);
    let page = Page {
        offset: u32::try_from(offset).unwrap_or(u32::MAX),
        limit: NonZeroU32::new(limit as u32).expect("validated nonzero limit"),
    };
    Ok((parse(Value::Object(fields))?, page))
}

fn positive_integer(
    value: Option<&Value>,
    key: &str,
    default: u64,
) -> Result<u64, ValidationIssue> {
    let Some(value) = value else {
        return Ok(default);
    };
    let value = coerce_number(value);
    if !value.is_finite() {
        let received = match value {
            f64::INFINITY => "Infinity",
            f64::NEG_INFINITY => "-Infinity",
            _ => "NaN",
        };
        return Err(issue(
            key,
            &format!("Invalid input: expected number, received {received}"),
            "invalid_type",
        ));
    }
    if value.fract() != 0.0 {
        return Err(issue(
            key,
            "Invalid input: expected int, received number",
            "invalid_type",
        ));
    }
    if value <= 0.0 {
        return Err(issue(
            key,
            "Too small: expected number to be >0",
            "too_small",
        ));
    }
    if value > 9_007_199_254_740_991.0 {
        return Err(issue(
            key,
            "Too big: expected int to be <=9007199254740991",
            "too_big",
        ));
    }
    Ok(value as u64)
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
