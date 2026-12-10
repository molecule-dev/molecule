//! Axum endpoints for audio render jobs.

use std::sync::Arc;

use async_trait::async_trait;
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    Options, Session,
    jobs::{AudioJobs, Cancellation, RenderJob},
};

#[async_trait]
pub trait Validator: Send + Sync {
    async fn check(&self, session: &Session, options: &Options) -> Result<(), String>;
}

#[derive(Clone)]
pub struct AudioRenderRoutes {
    jobs: Arc<AudioJobs>,
    validator: Option<Arc<dyn Validator>>,
}

impl AudioRenderRoutes {
    pub fn new(jobs: Arc<AudioJobs>) -> Self {
        Self {
            jobs,
            validator: None,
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
}

async fn enqueue(State(routes): State<AudioRenderRoutes>, body: Bytes) -> Response {
    let request = match request(&body) {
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
        Ok(job) => job_response(StatusCode::ACCEPTED, job),
        Err(reason) => error(StatusCode::BAD_REQUEST, reason.to_string()),
    }
}

async fn status(State(routes): State<AudioRenderRoutes>, Path(id): Path<String>) -> Response {
    let Some(id) = job_id(&id) else {
        return not_found();
    };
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
    if !session["channels"].is_array() {
        return Err("session.channels must be an array");
    }
    let defaults = Value::Object(Default::default());
    let options = body
        .get("options")
        .filter(|options| !options.is_null())
        .unwrap_or(&defaults);
    if !options.is_object() {
        return Err("`options` must be an object");
    }
    if let Some(format) = options.get("format")
        && !matches!(format.as_str(), Some("wav" | "mp3" | "flac"))
    {
        return Err("options.format must be one of: wav, mp3, flac");
    }
    let requested = serde_json::from_value(options.clone())
        .map_err(|_| "options has an invalid sampleRate, channels or bitrate")?;
    let session = serde_json::from_value(session.clone())
        .map_err(|_| "session has an invalid duration, masterVolume, channel or clip")?;
    Ok((session, requested))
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
