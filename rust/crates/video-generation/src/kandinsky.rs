use std::{collections::VecDeque, fmt, sync::Arc, time::Duration};

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use http::{Method, header::AUTHORIZATION};
use molecule_api::ai_video_generation::{
    Generate, JobError, JobResult, JobState, JobStatus, VideoJob, VideoProvider,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::{
    Incoming, ServiceClient, ai_transport::secure_endpoint, body, json, json_with_limit, send,
};
use reqwest::multipart::{Form, Part};
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::{Mutex, OnceCell};
use url::Url;

use crate::reference::{image_bytes, image_type, pollable};

pub const KANDINSKY_MODEL: &str = "kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers";
pub const KANDINSKY_6_LITE_DISTILL_MODEL: &str = KANDINSKY_MODEL;
pub const KANDINSKY_6_DEFAULT_SIZE: &str = "864x480";
pub const KANDINSKY_6_FPS: f64 = 24.0;
pub const KANDINSKY_6_DISTILL_STEPS: u32 = 10;
pub const KANDINSKY_6_DISTILL_GUIDANCE_SCALE: f64 = 1.0;
pub const KANDINSKY_6_DIMENSION_MULTIPLE: u64 = 16;
pub const KANDINSKY_DEFAULT_TIMEOUT: Duration = Duration::from_secs(300);
const CONTENT_CACHE_LIMIT: usize = 8;
const MAX_ERROR_BYTES: usize = 8 * 1024;

type VideoContent = Arc<OnceCell<Vec<u8>>>;

/// Kandinsky request failure with an optional safe vendor code.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct KandinskyVideoError {
    pub http: HttpError,
    code: Option<String>,
}

impl KandinskyVideoError {
    pub fn code(&self) -> Option<&str> {
        self.code.as_deref()
    }
}

impl From<HttpError> for KandinskyVideoError {
    fn from(http: HttpError) -> Self {
        Self { http, code: None }
    }
}

impl fmt::Display for KandinskyVideoError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.http.fmt(formatter)
    }
}

impl std::error::Error for KandinskyVideoError {}

pub fn is_kandinsky_distilled(model: &str) -> bool {
    model.to_ascii_lowercase().contains("-distill")
}

pub fn kandinsky_dimension(value: f64) -> Result<u64, HttpError> {
    if !value.is_finite() {
        return Err(HttpError::InvalidRequest);
    }
    let multiple = KANDINSKY_6_DIMENSION_MULTIPLE as f64;
    let rounded = ((value / multiple) + 0.5).floor() * multiple;
    if !rounded.is_finite() || rounded > u64::MAX as f64 {
        return Err(HttpError::InvalidRequest);
    }
    Ok(rounded.max(multiple) as u64)
}

pub fn frames_for_duration(duration_seconds: f64, fps: f64) -> Result<u64, HttpError> {
    if !duration_seconds.is_finite() || !fps.is_finite() {
        return Err(HttpError::InvalidRequest);
    }
    let rate = if fps > 0.0 { fps } else { KANDINSKY_6_FPS };
    let product = duration_seconds * rate;
    if !product.is_finite() {
        return Err(HttpError::InvalidRequest);
    }
    let target = ((product + 0.5).floor()).max(1.0);
    let k = ((((target - 1.0) / 4.0) + 0.5).floor()).max(0.0);
    let frames = 1.0 + 4.0 * k;
    if !frames.is_finite() || frames > u64::MAX as f64 {
        return Err(HttpError::InvalidRequest);
    }
    Ok(frames as u64)
}

pub struct KandinskyConfig {
    pub base_url: String,
    pub default_model: String,
    pub timeout: Duration,
}

impl KandinskyConfig {
    pub fn new(base_url: impl Into<String>) -> Self {
        Self {
            base_url: base_url.into(),
            default_model: KANDINSKY_MODEL.to_owned(),
            timeout: KANDINSKY_DEFAULT_TIMEOUT,
        }
    }
}

pub struct Kandinsky {
    client: ServiceClient,
    endpoint: Url,
    api_key: Option<SecretValue>,
    default_model: String,
    cache: Mutex<VecDeque<(String, VideoContent)>>,
}

impl Kandinsky {
    pub fn new(config: KandinskyConfig, key: Option<&SecretValue>) -> Result<Self, HttpError> {
        let mut endpoint =
            Url::parse(config.base_url.trim()).map_err(|_| HttpError::InvalidConfiguration)?;
        let key_str = key.map(SecretValue::expose).filter(|key| !key.is_empty());
        if key_str.is_some() && !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        if endpoint.path().trim_end_matches('/').ends_with("/v1") {
            endpoint
                .path_segments_mut()
                .map_err(|_| HttpError::InvalidConfiguration)?
                .pop_if_empty()
                .pop();
        }
        let client = ServiceClient::new(
            endpoint.as_str(),
            key_str.map(|key| (AUTHORIZATION, format!("Bearer {key}"))),
            config.timeout,
        )?;
        Ok(Self {
            client,
            endpoint,
            api_key: key_str.map(|value| SecretValue::new(value.to_owned())),
            default_model: config.default_model,
            cache: Mutex::new(VecDeque::new()),
        })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let mut config = KandinskyConfig::new(
            std::env::var("KANDINSKY_BASE_URL").map_err(|_| HttpError::InvalidConfiguration)?,
        );
        if let Some(model) = std::env::var("KANDINSKY_MODEL")
            .ok()
            .filter(|model| !model.is_empty())
        {
            config.default_model = model;
        }
        let key = std::env::var("KANDINSKY_API_KEY")
            .ok()
            .map(SecretValue::new);
        Self::new(config, key.as_ref())
    }

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register_many([
            Definition {
                help_url: Some("https://github.com/kandinskylab/kandinsky-6".to_owned()),
                example: Some("http://localhost:8091".to_owned()),
                ..Definition::required(
                    "KANDINSKY_BASE_URL",
                    "Kandinsky server URL — The base URL of your own vLLM-Omni server serving Kandinsky 6.0 (started with `vllm serve kandinskylab/Kandinsky-6.0-… --omni --port <port>`), without the /v1 path.",
                )
            },
            Definition {
                required: false,
                help_url: Some("https://github.com/vllm-project/vllm-omni".to_owned()),
                example: Some("my-server-key".to_owned()),
                ..Definition::required(
                    "KANDINSKY_API_KEY",
                    "Kandinsky API key — Only if your vLLM-Omni server is started with an API key; sent as a Bearer token. Leave unset for a server without auth.",
                )
            },
            Definition {
                required: false,
                help_url: Some("https://huggingface.co/kandinskylab".to_owned()),
                example: Some(KANDINSKY_MODEL.to_owned()),
                ..Definition::required(
                    "KANDINSKY_MODEL",
                    "Kandinsky model id — The checkpoint your vLLM-Omni server serves. Defaults to kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers.",
                )
            },
        ]);
    }

    fn key_str(&self) -> Option<&str> {
        self.api_key.as_ref().map(SecretValue::expose)
    }

    async fn download(&self, id: &str) -> Result<Vec<u8>, KandinskyVideoError> {
        let cell = {
            let mut cache = self.cache.lock().await;
            if let Some((_, existing)) = cache.iter().find(|(cached, _)| cached == id) {
                Arc::clone(existing)
            } else {
                if cache.len() == CONTENT_CACHE_LIMIT {
                    cache.pop_front();
                }
                let cell = Arc::new(OnceCell::new());
                cache.push_back((id.to_owned(), Arc::clone(&cell)));
                cell
            }
        };
        cell.get_or_try_init(|| async {
            let reply = self
                .client
                .request(Method::GET, &["v1", "videos", id, "content"])?;
            let response = accepted_with_code(send(reply).await?, self.key_str()).await?;
            body(response).await.map_err(KandinskyVideoError::from)
        })
        .await
        .cloned()
    }

    fn content_url(&self, id: &str) -> Result<String, HttpError> {
        let mut url = self.endpoint.clone();
        url.path_segments_mut()
            .map_err(|_| HttpError::InvalidConfiguration)?
            .pop_if_empty()
            .extend(["v1", "videos", id, "content"]);
        Ok(url.into())
    }

    pub async fn generate_with_diagnostics(
        &self,
        params: Generate<'_>,
    ) -> Result<VideoJob, KandinskyVideoError> {
        let model = params.model.unwrap_or(&self.default_model);
        let fields = video_form(model, params)?;
        let request = self
            .client
            .request(Method::POST, &["v1", "videos"])?
            .multipart(fields);
        let response = accepted_with_code(send(request).await?, self.key_str()).await?;
        let response: Submitted = json(response).await.map_err(|_| HttpError::Rejected(502))?;
        if !pollable(&response.id) {
            return Err(HttpError::Rejected(502).into());
        }
        Ok(VideoJob {
            id: response.id,
            model: model.to_owned(),
            created_at: response.created_at.and_then(Timestamp::into_iso),
        })
    }

    pub async fn status_with_diagnostics(
        &self,
        id: &str,
    ) -> Result<JobStatus, KandinskyVideoError> {
        if !pollable(id) {
            return Err(HttpError::InvalidRequest.into());
        }
        let request = self.client.request(Method::GET, &["v1", "videos", id])?;
        let response = accepted_with_code(send(request).await?, self.key_str()).await?;
        let response: Polled = json(response).await.map_err(|_| HttpError::Rejected(502))?;
        let status = match response.status.as_str() {
            "queued" | "pending" => JobState::Pending,
            "in_progress" | "processing" => JobState::Processing,
            "completed" => JobState::Completed,
            "failed" => JobState::Failed,
            _ => return Err(HttpError::InvalidResponse.into()),
        };
        let result = if status == JobState::Completed {
            let (url, data) = if self.api_key.is_some() {
                (None, Some(self.download(id).await?))
            } else {
                (Some(self.content_url(id)?), None)
            };
            Some(JobResult {
                url,
                data,
                mime_type: Some(
                    response
                        .media_type
                        .unwrap_or_else(|| "video/mp4".to_owned()),
                ),
                duration_seconds: response.duration_s,
                expires_at: response.expires_at.and_then(Timestamp::into_iso),
                ..JobResult::default()
            })
        } else {
            None
        };
        let error = (status == JobState::Failed).then(|| {
            let failure = response.error.unwrap_or_default();
            let error_type = failure
                .code
                .as_ref()
                .and_then(|value| safe_code(value, self.key_str()));
            JobError {
                error_type,
                message: "Kandinsky video generation failed.".to_owned(),
            }
        });
        Ok(JobStatus {
            id: response.id.unwrap_or_else(|| id.to_owned()),
            status,
            model: response.model,
            created_at: response.created_at.and_then(Timestamp::into_iso),
            completed_at: response.completed_at.and_then(Timestamp::into_iso),
            error,
            result,
        })
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Timestamp {
    Seconds(f64),
    Iso(String),
}

impl Timestamp {
    fn into_iso(self) -> Option<String> {
        match self {
            Self::Seconds(seconds) if seconds.is_finite() && seconds.abs() <= 8.64e12 => {
                DateTime::<Utc>::from_timestamp_millis((seconds * 1000.0) as i64)
                    .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
            }
            Self::Iso(value) if !value.trim().is_empty() => Some(value),
            _ => None,
        }
    }
}

#[derive(Deserialize)]
struct Submitted {
    id: String,
    created_at: Option<Timestamp>,
}

#[derive(Deserialize)]
struct Polled {
    id: Option<String>,
    status: String,
    model: Option<String>,
    created_at: Option<Timestamp>,
    completed_at: Option<Timestamp>,
    media_type: Option<String>,
    duration_s: Option<f64>,
    expires_at: Option<Timestamp>,
    error: Option<Failure>,
}

#[derive(Default, Deserialize)]
struct Failure {
    code: Option<Value>,
}

#[derive(Deserialize)]
struct VendorFailure {
    error: Option<VendorCode>,
}

#[derive(Deserialize)]
struct VendorCode {
    code: Option<Value>,
    #[serde(rename = "type")]
    category: Option<Value>,
}

async fn accepted_with_code(
    response: Incoming,
    key: Option<&str>,
) -> Result<Incoming, KandinskyVideoError> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let code = json_with_limit::<VendorFailure>(response, MAX_ERROR_BYTES)
        .await
        .ok()
        .and_then(|failure| failure.error)
        .and_then(|error| error.code.or(error.category))
        .as_ref()
        .and_then(|value| safe_code(value, key));
    Err(KandinskyVideoError {
        http: HttpError::Rejected(status.as_u16()),
        code,
    })
}

fn safe_code(value: &Value, key: Option<&str>) -> Option<String> {
    let code = match value {
        Value::Number(number) => number.to_string(),
        Value::String(code) => code.clone(),
        _ => return None,
    };
    if code.is_empty()
        || code.len() > 50
        || code.trim() != code
        || !code
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'_' | b'.' | b':' | b'-'))
        || key.is_some_and(|secret| !secret.is_empty() && code.contains(secret))
    {
        return None;
    }
    Some(code)
}

#[async_trait]
impl VideoProvider for Kandinsky {
    fn name(&self) -> &'static str {
        "kandinsky"
    }

    async fn generate(&self, params: Generate<'_>) -> Result<VideoJob, HttpError> {
        self.generate_with_diagnostics(params)
            .await
            .map_err(|error| error.http)
    }

    async fn status(&self, id: &str) -> Result<JobStatus, HttpError> {
        self.status_with_diagnostics(id)
            .await
            .map_err(|error| error.http)
    }
}

fn video_form(model: &str, params: Generate<'_>) -> Result<Form, HttpError> {
    let distilled = is_kandinsky_distilled(model);
    if [params.duration_seconds, params.fps, params.guidance_scale]
        .into_iter()
        .flatten()
        .any(|value| !value.is_finite())
        || (distilled && params.guidance_scale.is_some_and(|value| value != 1.0))
    {
        return Err(HttpError::InvalidRequest);
    }
    let size = params
        .resolution
        .filter(|value| !value.is_empty())
        .map_or_else(
            || {
                if params.width.is_some() || params.height.is_some() {
                    Ok(format!(
                        "{}x{}",
                        kandinsky_dimension(f64::from(params.width.unwrap_or(864)))?,
                        kandinsky_dimension(f64::from(params.height.unwrap_or(480)))?
                    ))
                } else {
                    Ok(KANDINSKY_6_DEFAULT_SIZE.to_owned())
                }
            },
            |value| Ok(value.to_owned()),
        )?;
    let mut form = Form::new()
        .text("model", model.to_owned())
        .text("prompt", params.prompt.to_owned())
        .text("size", size);
    if let Some(prompt) = params.negative_prompt.filter(|prompt| !prompt.is_empty()) {
        form = form.text("negative_prompt", prompt.to_owned());
    }
    if let Some(rate) = params.fps {
        form = form.text("fps", rate.to_string());
    }
    if let Some(duration) = params.duration_seconds {
        let rate = params.fps.unwrap_or(KANDINSKY_6_FPS);
        let frames = frames_for_duration(duration, rate)?;
        form = form.text("num_frames", frames.to_string());
    }
    if let Some(steps) = params
        .steps
        .or(distilled.then_some(KANDINSKY_6_DISTILL_STEPS))
    {
        form = form.text("num_inference_steps", steps.to_string());
    }
    if let Some(guidance) = params
        .guidance_scale
        .or(distilled.then_some(KANDINSKY_6_DISTILL_GUIDANCE_SCALE))
    {
        form = form.text("guidance_scale", guidance.to_string());
    }
    if let Some(seed) = params.seed {
        form = form.text("seed", seed.to_string());
    }
    if let Some(audio) = params.generate_audio {
        form = form.text("sample_audio", audio.to_string());
    }
    if let Some(image) = params.image {
        let bytes = image_bytes(image)?;
        let (mime, extension) = image_type(&bytes);
        let part = Part::bytes(bytes)
            .file_name(format!("first-frame.{extension}"))
            .mime_str(mime)
            .map_err(|_| HttpError::InvalidRequest)?;
        form = form.part("input_reference", part);
    }
    Ok(form)
}
