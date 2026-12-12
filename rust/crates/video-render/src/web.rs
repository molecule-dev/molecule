//! Authenticated Axum handlers for video render jobs.

use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
};

use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, Path as RoutePath, State, rejection::JsonRejection},
    http::StatusCode,
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api::queue::QueueProvider;
use molecule_api_audio_render::routes::AudioRenderRoutes;
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::{
    Codec, Error, Format, Options, Resolution, Timeline, has_traversal_segment,
    jobs::{
        JobError, JobStore, State as JobState, Status, cancel_render, get_render_status,
        render_video,
    },
    validate_path,
    worker::directory,
};

pub type EnqueueValidator = dyn for<'a> Fn(
        &'a Timeline,
        &'a Options,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>>
    + Send
    + Sync;

pub struct RenderHttp {
    queue: Arc<dyn QueueProvider>,
    jobs: Arc<dyn JobStore>,
    media_root: PathBuf,
    output_dir: PathBuf,
    validate: Option<Arc<EnqueueValidator>>,
    owners: RwLock<HashMap<String, Uuid>>,
    audio: Option<AudioRenderRoutes>,
}

impl RenderHttp {
    pub async fn new(
        queue: Arc<dyn QueueProvider>,
        jobs: Arc<dyn JobStore>,
        media_root: &Path,
        output_dir: &Path,
    ) -> Result<Self, Error> {
        Ok(Self {
            queue,
            jobs,
            media_root: directory(media_root).await?,
            output_dir: directory(output_dir).await?,
            validate: None,
            owners: RwLock::default(),
            audio: None,
        })
    }

    pub fn with_validator(mut self, validate: Arc<EnqueueValidator>) -> Self {
        self.validate = Some(validate);
        self
    }

    /// Route audio and video jobs through one account-scoped status and cancel URL.
    pub fn with_audio(mut self, audio: AudioRenderRoutes) -> Self {
        self.audio = Some(audio);
        self
    }

    pub fn router(self, auth: Auth) -> Router {
        let audio = self
            .audio
            .clone()
            .map(|audio| audio.authenticated_enqueue_router(auth.clone()));
        let video = Router::new()
            .route(
                "/render/video",
                post(enqueue).layer(DefaultBodyLimit::max(1024 * 1024)),
            )
            .route("/render/jobs/{id}", get(status).delete(cancel))
            .route_layer(middleware::from_fn_with_state(auth, authenticate_resource))
            .with_state(Arc::new(self));
        match audio {
            Some(audio) => video.merge(audio),
            None => video,
        }
    }
}

#[derive(Default, Deserialize)]
struct ClientOptions {
    #[serde(default)]
    format: Format,
    codec: Option<Codec>,
    resolution: Option<Resolution>,
    fps: Option<f64>,
    crf: Option<f64>,
}

async fn enqueue(
    State(settings): State<Arc<RenderHttp>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    payload: Result<Json<Value>, JsonRejection>,
) -> Response {
    let Ok(Json(Value::Object(mut body))) = payload else {
        return bad_request("Request body must be a JSON object");
    };
    let timeline = body
        .remove("timeline")
        .filter(|value| !value.is_null())
        .or_else(|| body.remove("video"));
    let Some(timeline @ Value::Object(_)) = timeline else {
        return bad_request("Request body must contain `timeline`");
    };
    let Ok(mut timeline) = serde_json::from_value::<Timeline>(timeline) else {
        return bad_request("Invalid timeline");
    };
    let options = match body.remove("options") {
        None | Some(Value::Null) => ClientOptions::default(),
        Some(value @ Value::Object(_)) => {
            match serde_json::from_value::<ClientOptions>(value.clone()) {
                Ok(options) => options,
                Err(_) => {
                    if value
                        .get("format")
                        .is_some_and(|v| serde_json::from_value::<Format>(v.clone()).is_err())
                    {
                        return bad_request(
                            "Invalid render options: unsupported format (expected mp4 or webm)",
                        );
                    }
                    if value.get("codec").is_some_and(|v| {
                        !v.is_null() && serde_json::from_value::<Codec>(v.clone()).is_err()
                    }) {
                        return bad_request("Invalid render options: unsupported codec");
                    }
                    return bad_request("Invalid render options");
                }
            }
        }
        Some(_) => return bad_request("`options` must be an object"),
    };
    let output = create_output_path(&settings.output_dir, options.format);
    let Some(output_path) = output.to_str() else {
        return bad_request("Invalid render output directory");
    };
    let options = Options {
        output_path: output_path.to_owned(),
        format: options.format,
        codec: options.codec,
        resolution: options.resolution,
        fps: options.fps,
        crf: options.crf,
        job_id: None,
        queue_name: None,
        allow_remote_sources: false,
    };
    for track in &mut timeline.tracks {
        for clip in &mut track.clips {
            let label = format!("track[{}].clip[{}].source", track.id, clip.id);
            match resolve_media_source(&clip.source, &settings.media_root, &label).await {
                Ok(path) => clip.source = path,
                Err(message) => return bad_request(message),
            }
        }
    }
    if let Some(validate) = &settings.validate
        && let Err(message) = validate(&timeline, &options).await
    {
        return bad_request(message);
    }
    match render_video(
        settings.queue.as_ref(),
        settings.jobs.as_ref(),
        timeline,
        options,
    )
    .await
    {
        Ok(job) => {
            settings
                .owners
                .write()
                .await
                .insert(job.job_id.clone(), user);
            (StatusCode::ACCEPTED, Json(job)).into_response()
        }
        Err(error) => bad_request(error.to_string()),
    }
}

/// Allocates a unique UUID-named output file inside `output_dir` for `format`.
pub fn create_output_path(output_dir: &Path, format: Format) -> PathBuf {
    output_dir.join(format!("{}.{}", Uuid::new_v4(), format.as_str()))
}

/// Returns `true` if `source` starts with a URL scheme (`[A-Za-z][A-Za-z0-9+.-]*:`).
pub fn has_url_scheme(source: &str) -> bool {
    let Some((scheme, _)) = source.split_once(':') else {
        return false;
    };
    let mut bytes = scheme.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'-' | b'.'))
}

/// Confines a clip media source path to an existing regular file inside `root`.
pub async fn resolve_media_source(
    source: &str,
    root: &Path,
    label: &str,
) -> Result<String, String> {
    if source.is_empty() {
        return Err(format!("{label} must be a non-empty string"));
    }
    if has_url_scheme(source) {
        return Err(format!(
            "{label} must be a path inside the media root, not a URL"
        ));
    }
    if has_traversal_segment(source) {
        return Err(format!("{label} must not contain '..' segments"));
    }
    let outside = || format!("{label} must resolve to a file inside the media root");
    let missing = || format!("{label} must be an existing file inside the media root");
    let canonical_root = tokio::fs::canonicalize(root).await.map_err(|_| outside())?;
    let candidate = canonical_root.join(source);
    let input = match tokio::fs::canonicalize(&candidate).await {
        Ok(path) => path,
        Err(_) => {
            let source_path = Path::new(source);
            if source_path.is_absolute()
                && !source_path.starts_with(&canonical_root)
                && !source_path.starts_with(root)
            {
                return Err(outside());
            }
            return Err(missing());
        }
    };
    if !input.starts_with(&canonical_root) || input == canonical_root {
        return Err(outside());
    }
    if !tokio::fs::metadata(&input)
        .await
        .is_ok_and(|meta| meta.is_file())
    {
        return Err(missing());
    }
    let input = input.to_str().ok_or_else(outside)?;
    validate_path(input).map_err(|_| outside())?;
    Ok(input.to_owned())
}

async fn status(
    State(settings): State<Arc<RenderHttp>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    RoutePath(id): RoutePath<String>,
) -> Response {
    if settings.owners.read().await.get(&id) == Some(&user) {
        return job_response(get_render_status(settings.jobs.as_ref(), &id).await);
    }
    if let Some(audio) = &settings.audio
        && let Some(response) = audio.owned_status(user, &id).await
    {
        return response;
    }
    unknown()
}

async fn cancel(
    State(settings): State<Arc<RenderHttp>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    RoutePath(id): RoutePath<String>,
) -> Response {
    if settings.owners.read().await.get(&id) == Some(&user) {
        return job_response(cancel_render(settings.jobs.as_ref(), &id).await);
    }
    if let Some(audio) = &settings.audio
        && let Some(response) = audio.owned_cancel(user, &id).await
    {
        return response;
    }
    unknown()
}

fn unknown() -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({"status":"failed","error":"Unknown jobId"})),
    )
        .into_response()
}

fn job_response(result: Result<Status, JobError>) -> Response {
    match result {
        Ok(job) => {
            let status = if job.status == JobState::Failed
                && job.error.as_deref() == Some("Unknown jobId")
            {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::OK
            };
            (status, Json(job)).into_response()
        }
        Err(JobError::InvalidId) => bad_request("Missing :id path parameter"),
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

fn bad_request(message: impl Into<String>) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "error": message.into() })),
    )
        .into_response()
}
