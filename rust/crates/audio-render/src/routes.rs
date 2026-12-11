//! Axum endpoints for audio render jobs.

use std::{collections::HashMap, sync::Arc};

use async_trait::async_trait;
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde_json::{Value, json};
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::{
    Options, Session,
    jobs::{AudioJobs, Cancellation, RenderJob},
};

const INVALID_SESSION: &str = "session has an invalid duration, masterVolume, channel or clip";

#[async_trait]
pub trait Validator: Send + Sync {
    async fn check(&self, session: &Session, options: &Options) -> Result<(), String>;
}

#[derive(Clone)]
pub struct AudioRenderRoutes {
    jobs: Arc<AudioJobs>,
    validator: Option<Arc<dyn Validator>>,
    owners: Arc<RwLock<HashMap<Uuid, Uuid>>>,
}

impl AudioRenderRoutes {
    pub fn new(jobs: Arc<AudioJobs>) -> Self {
        Self {
            jobs,
            validator: None,
            owners: Arc::default(),
        }
    }

    pub fn with_validator(mut self, validator: Arc<dyn Validator>) -> Self {
        self.validator = Some(validator);
        self
    }

    pub fn router(self) -> Router {
        Router::new()
            .route("/render/audio", post(enqueue))
            .route("/render/jobs/{id}", get(status).delete(cancel))
            .with_state(self)
    }

    /// Mount account-scoped audio enqueue, status and cancellation.
    pub fn authenticated_router(self, auth: Auth) -> Router {
        self.authenticated_routes(auth, true)
    }

    /// Mount just audio enqueue when another renderer handles the shared job routes.
    pub fn authenticated_enqueue_router(self, auth: Auth) -> Router {
        self.authenticated_routes(auth, false)
    }

    fn authenticated_routes(self, auth: Auth, include_jobs: bool) -> Router {
        let mut router = Router::new().route("/render/audio", post(enqueue_owned));
        if include_jobs {
            router = router.route("/render/jobs/{id}", get(status_owned).delete(cancel_owned));
        }
        router
            .route_layer(middleware::from_fn_with_state(auth, authenticate_resource))
            .with_state(self)
    }

    /// Return status only if the caller owns this audio job.
    pub async fn owned_status(&self, user: Uuid, id: &str) -> Option<Response> {
        let id = self.owned_job(user, id).await?;
        Some(status_response(self, id).await)
    }

    /// Cancel only if the caller owns this audio job.
    pub async fn owned_cancel(&self, user: Uuid, id: &str) -> Option<Response> {
        let id = self.owned_job(user, id).await?;
        Some(cancel_response(self, id).await)
    }

    async fn owned_job(&self, user: Uuid, id: &str) -> Option<Uuid> {
        let id = job_id(id)?;
        (self.owners.read().await.get(&id) == Some(&user)).then_some(id)
    }
}

async fn enqueue(State(routes): State<AudioRenderRoutes>, body: Bytes) -> Response {
    enqueue_response(&routes, None, &body).await
}

async fn enqueue_owned(
    State(routes): State<AudioRenderRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    body: Bytes,
) -> Response {
    enqueue_response(&routes, Some(user), &body).await
}

async fn enqueue_response(
    routes: &AudioRenderRoutes,
    owner: Option<Uuid>,
    body: &[u8],
) -> Response {
    let request = match request(body) {
        Ok(request) => request,
        Err(message) => return error(StatusCode::BAD_REQUEST, message),
    };
    let (session, options) = request;
    if let Some(validator) = &routes.validator
        && let Err(message) = validator.check(&session, &options).await
    {
        return error(StatusCode::BAD_REQUEST, message);
    }
    match routes.jobs.enqueue(session, options).await {
        Ok(job) => {
            if let Some(owner) = owner {
                routes.owners.write().await.insert(job.id, owner);
            }
            job_response(StatusCode::ACCEPTED, job)
        }
        Err(reason) => error(StatusCode::BAD_REQUEST, reason.to_string()),
    }
}

async fn status(State(routes): State<AudioRenderRoutes>, Path(id): Path<String>) -> Response {
    let Some(id) = job_id(&id) else {
        return not_found();
    };
    status_response(&routes, id).await
}

async fn status_owned(
    State(routes): State<AudioRenderRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Response {
    routes
        .owned_status(user, &id)
        .await
        .unwrap_or_else(not_found)
}

async fn status_response(routes: &AudioRenderRoutes, id: Uuid) -> Response {
    match routes.jobs.status(id).await {
        Ok(Some(job)) => job_response(StatusCode::OK, job),
        Ok(None) => not_found(),
        Err(reason) => error(StatusCode::SERVICE_UNAVAILABLE, reason.to_string()),
    }
}

async fn cancel(State(routes): State<AudioRenderRoutes>, Path(id): Path<String>) -> Response {
    let Some(id) = job_id(&id) else {
        return not_found();
    };
    cancel_response(&routes, id).await
}

async fn cancel_owned(
    State(routes): State<AudioRenderRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Response {
    routes
        .owned_cancel(user, &id)
        .await
        .unwrap_or_else(not_found)
}

async fn cancel_response(routes: &AudioRenderRoutes, id: Uuid) -> Response {
    match routes.jobs.cancel(id).await {
        Ok(Cancellation::Missing) => not_found(),
        Ok(Cancellation::Cancelled(job)) => job_response(StatusCode::OK, *job),
        Ok(Cancellation::Finished(status)) => error(
            StatusCode::CONFLICT,
            format!("Job already {}", status.as_str()),
        ),
        Err(reason) => error(StatusCode::SERVICE_UNAVAILABLE, reason.to_string()),
    }
}

fn request(body: &[u8]) -> Result<(Session, Options), &'static str> {
    let body: Value =
        serde_json::from_slice(body).map_err(|_| "Request body must be a JSON object")?;
    let body = body
        .as_object()
        .ok_or("Request body must be a JSON object")?;
    let session = body
        .get("session")
        .filter(|session| session.is_object())
        .ok_or("Request body must include `session` (an AudioSession object)")?;
    let Some(channels) = session["channels"].as_array() else {
        return Err("session.channels must be an array");
    };
    let mut options = body
        .get("options")
        .filter(|options| !options.is_null())
        .cloned()
        .unwrap_or_else(|| Value::Object(Default::default()));
    if !options.is_object() {
        return Err("`options` must be an object");
    }
    if let Some(format) = options.get("format")
        && !matches!(format.as_str(), Some("wav" | "mp3" | "flac"))
    {
        return Err("options.format must be one of: wav, mp3, flac");
    }
    for option in ["sampleRate", "channels"] {
        if let Some(number) = options.get_mut(option)
            && let Some(value) = number.as_f64()
            && value.fract() == 0.0
            && (0.0..=f64::from(u32::MAX)).contains(&value)
        {
            *number = Value::from(value as u32);
        }
    }
    let requested = serde_json::from_value(options)
        .map_err(|_| "options has an invalid sampleRate, channels or bitrate")?;
    if has_null(session, &["masterVolume"])
        || channels.iter().any(|channel| {
            has_null(channel, &["label", "volume", "pan"])
                || channel["clips"].as_array().is_some_and(|clips| {
                    clips
                        .iter()
                        .any(|clip| has_null(clip, &["id", "sourceOffset"]))
                })
        })
    {
        return Err(INVALID_SESSION);
    }
    let session = serde_json::from_value(session.clone()).map_err(|_| INVALID_SESSION)?;
    Ok((session, requested))
}

fn has_null(value: &Value, fields: &[&str]) -> bool {
    fields
        .iter()
        .any(|field| value.get(field).is_some_and(Value::is_null))
}

fn job_id(value: &str) -> Option<Uuid> {
    Uuid::parse_str(value)
        .ok()
        .filter(|id| id.to_string() == value)
}

fn job_response(status: StatusCode, job: RenderJob) -> Response {
    let mut body = json!(job);
    body.as_object_mut()
        .expect("render job serializes as an object")
        .remove("session");
    (status, Json(body)).into_response()
}

fn not_found() -> Response {
    error(StatusCode::NOT_FOUND, "Job not found")
}

fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({"error":message.into()}))).into_response()
}
