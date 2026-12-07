use std::{collections::VecDeque, sync::Arc, time::Duration};

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use http::{Method, header::AUTHORIZATION};
use molecule_api::ai_video_generation::{
    Generate, JobError, JobResult, JobState, JobStatus, VideoJob, VideoProvider,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, body, json, send};
use reqwest::multipart::{Form, Part};
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::{Mutex, OnceCell};
use url::Url;

use crate::reference::{image_bytes, image_type, pollable};

pub const KANDINSKY_MODEL: &str = "kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers";
const DEFAULT_FPS: f64 = 24.0;
const CONTENT_CACHE_LIMIT: usize = 8;

type VideoContent = Arc<OnceCell<Vec<u8>>>;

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
            timeout: Duration::from_secs(300),
        }
    }
}

pub struct Kandinsky {
    client: ServiceClient,
    endpoint: Url,
    authenticated: bool,
    default_model: String,
    cache: Mutex<VecDeque<(String, VideoContent)>>,
}

impl Kandinsky {
    pub fn new(config: KandinskyConfig, key: Option<&SecretValue>) -> Result<Self, HttpError> {
        let mut endpoint =
            Url::parse(config.base_url.trim()).map_err(|_| HttpError::InvalidConfiguration)?;
        let key = key.map(SecretValue::expose).filter(|key| !key.is_empty());
        if key.is_some() && !secure_endpoint(&endpoint) {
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
            key.map(|key| (AUTHORIZATION, format!("Bearer {key}"))),
            config.timeout,
        )?;
        Ok(Self {
            client,
            endpoint,
            authenticated: key.is_some(),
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
        definitions.register(Definition::required(
            "KANDINSKY_BASE_URL",
            "Kandinsky vLLM-Omni Videos API endpoint.",
        ));
        for (name, description) in [
            ("KANDINSKY_API_KEY", "Optional Kandinsky server bearer key."),
            (
                "KANDINSKY_MODEL",
                "Kandinsky checkpoint served by the configured endpoint.",
            ),
        ] {
            let mut definition = Definition::required(name, description);
            definition.required = false;
            definitions.register(definition);
        }
    }

    async fn download(&self, id: &str) -> Result<Vec<u8>, HttpError> {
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
            body(accepted(send(reply).await?)?).await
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
    message: Option<String>,
}

#[async_trait]
impl VideoProvider for Kandinsky {
    fn name(&self) -> &'static str {
        "kandinsky"
    }

    async fn generate(&self, params: Generate<'_>) -> Result<VideoJob, HttpError> {
        let model = params.model.unwrap_or(&self.default_model);
        let fields = video_form(model, params)?;
        let request = self
            .client
            .request(Method::POST, &["v1", "videos"])?
            .multipart(fields);
        let response: Submitted = json(accepted(send(request).await?)?)
            .await
            .map_err(|_| HttpError::Rejected(502))?;
        if !pollable(&response.id) {
            return Err(HttpError::Rejected(502));
        }
        Ok(VideoJob {
            id: response.id,
            model: model.to_owned(),
            created_at: response.created_at.and_then(Timestamp::into_iso),
        })
    }

    async fn status(&self, id: &str) -> Result<JobStatus, HttpError> {
        if !pollable(id) {
            return Err(HttpError::InvalidRequest);
        }
        let request = self.client.request(Method::GET, &["v1", "videos", id])?;
        let response: Polled = json(accepted(send(request).await?)?)
            .await
            .map_err(|_| HttpError::Rejected(502))?;
        let status = match response.status.as_str() {
            "queued" | "pending" => JobState::Pending,
            "in_progress" | "processing" => JobState::Processing,
            "completed" => JobState::Completed,
            "failed" => JobState::Failed,
            _ => return Err(HttpError::InvalidResponse),
        };
        let result = if status == JobState::Completed {
            let (url, data) = if self.authenticated {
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
            let error_type = match failure.code {
                Some(Value::Number(number)) => Some(number.to_string()),
                Some(Value::String(code)) => Some(code),
                _ => None,
            };
            JobError {
                error_type,
                message: failure
                    .message
                    .unwrap_or_else(|| "Kandinsky video generation failed.".to_owned()),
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

fn video_form(model: &str, params: Generate<'_>) -> Result<Form, HttpError> {
    let distilled = model.to_ascii_lowercase().contains("-distill");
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
                format!(
                    "{}x{}",
                    dimension(params.width.unwrap_or(864)),
                    dimension(params.height.unwrap_or(480))
                )
            },
            str::to_owned,
        );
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
        let rate = params.fps.filter(|rate| *rate > 0.0).unwrap_or(DEFAULT_FPS);
        let target = duration * rate;
        if !target.is_finite() {
            return Err(HttpError::InvalidRequest);
        }
        let frames = 1.0 + 4.0 * ((target.round().max(1.0) - 1.0) / 4.0).round();
        form = form.text("num_frames", frames.to_string());
    }
    if let Some(steps) = params.steps.or(distilled.then_some(10)) {
        form = form.text("num_inference_steps", steps.to_string());
    }
    if let Some(guidance) = params.guidance_scale.or(distilled.then_some(1.0)) {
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

fn dimension(pixels: u32) -> u64 {
    ((u64::from(pixels) + 8) / 16).max(1) * 16
}
