use std::{fmt, time::Duration};

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use chrono::{DateTime, SecondsFormat, Utc};
use http::{Method, header::AUTHORIZATION};
use molecule_api::ai_image_generation::ImageInput;
use molecule_api::ai_video_generation::{
    Generate, JobError, JobResult, JobState, JobStatus, VideoJob, VideoProvider,
};
use molecule_api::http::HttpError;
use molecule_api::middleware::validation::trim_coercion_whitespace;
use molecule_api::secrets::{Definition, Definitions, SecretValue, environment};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{Incoming, ServiceClient, json, json_with_limit, send};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::{Host, Url};

use crate::reference::{image_type, pollable};

pub const MINIMAX_MODELS: [&str; 4] = [
    "MiniMax-H3",
    "MiniMax-H3-Highspeed",
    "MiniMax-H3-Lite",
    "MiniMax-H3-Max",
];
pub const MINIMAX_RESOLUTIONS: [&str; 3] = ["480P", "768P", "2K"];
pub const MINIMAX_RATIOS: [&str; 6] = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];
pub const DEFAULT_BASE_URL: &str = "https://api.minimax.io";
pub const DEFAULT_MODEL: &str = MINIMAX_MODELS[0];
pub const DEFAULT_DURATION_SECONDS: u8 = 5;
pub const DEFAULT_RESOLUTION: &str = "768P";
pub const DEFAULT_RATIO: &str = "16:9";
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_REFERENCE_BYTES: usize = 40 * 1024 * 1024;
const MAX_ERROR_BYTES: usize = 8 * 1024;

/// MiniMax request failure with an optional public vendor code.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MiniMaxVideoError {
    pub http: HttpError,
    code: Option<String>,
}

impl MiniMaxVideoError {
    pub fn code(&self) -> Option<&str> {
        self.code.as_deref()
    }
}

impl From<HttpError> for MiniMaxVideoError {
    fn from(http: HttpError) -> Self {
        Self { http, code: None }
    }
}

impl fmt::Display for MiniMaxVideoError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.http.fmt(formatter)
    }
}

impl std::error::Error for MiniMaxVideoError {}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptExpansion {
    Disabled,
    Balanced,
    Quality,
}

pub struct MiniMaxVideoConfig {
    pub base_url: String,
    pub default_model: String,
    pub timeout: Duration,
    pub prompt_expansion: Option<PromptExpansion>,
}

impl Default for MiniMaxVideoConfig {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_BASE_URL.to_owned(),
            default_model: DEFAULT_MODEL.to_owned(),
            timeout: DEFAULT_TIMEOUT,
            prompt_expansion: None,
        }
    }
}

pub struct MiniMaxVideo {
    client: ServiceClient,
    config: MiniMaxVideoConfig,
}

impl MiniMaxVideo {
    pub fn new(key: &SecretValue, config: MiniMaxVideoConfig) -> Result<Self, HttpError> {
        let mut endpoint = Url::parse(config.base_url.trim().trim_end_matches('/'))
            .map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint)
            || key.expose().trim().is_empty()
            || !MINIMAX_MODELS.contains(&config.default_model.as_str())
        {
            return Err(HttpError::InvalidConfiguration);
        }
        if !endpoint.path().trim_end_matches('/').ends_with("/v2") {
            endpoint
                .path_segments_mut()
                .map_err(|_| HttpError::InvalidConfiguration)?
                .pop_if_empty()
                .push("v2");
        }
        let client = ServiceClient::new(
            endpoint.as_str(),
            Some((AUTHORIZATION, format!("Bearer {}", key.expose()))),
            config.timeout,
        )?;
        Ok(Self { client, config })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = environment("MINIMAX_API_KEY").ok_or(HttpError::InvalidConfiguration)?;
        let mut config = MiniMaxVideoConfig::default();
        if let Ok(url) = std::env::var("MINIMAX_BASE_URL") {
            config.base_url = url;
        }
        if let Ok(model) = std::env::var("MINIMAX_VIDEO_MODEL") {
            if !model.is_empty() {
                config.default_model = model;
            }
        }
        Self::new(&key, config)
    }

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register_many([
            Definition {
                help_url: Some("https://platform.minimax.io/".to_owned()),
                ..Definition::required(
                    "MINIMAX_API_KEY",
                    "MiniMax API key — Create an interface key in the MiniMax platform user center.",
                )
            },
            Definition {
                required: false,
                help_url: Some("https://platform.minimax.io/docs".to_owned()),
                example: Some(DEFAULT_BASE_URL.to_owned()),
                ..Definition::required(
                    "MINIMAX_BASE_URL",
                    "MiniMax API base URL — Override only for a broker or compatible endpoint. Defaults to https://api.minimax.io.",
                )
            },
            Definition {
                required: false,
                help_url: Some("https://platform.minimax.io/docs/guides/video-generation".to_owned()),
                example: Some(DEFAULT_MODEL.to_owned()),
                ..Definition::required(
                    "MINIMAX_VIDEO_MODEL",
                    "MiniMax video model id — One of MiniMax-H3, MiniMax-H3-Highspeed, MiniMax-H3-Lite, MiniMax-H3-Max. Defaults to MiniMax-H3.",
                )
            },
        ]);
    }
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Content<'a> {
    Text {
        text: &'a str,
    },
    ImageUrl {
        image_url: Reference,
        role: &'static str,
    },
}

#[derive(Serialize)]
struct Reference {
    url: String,
}

#[derive(Serialize)]
struct Request<'a> {
    model: &'a str,
    content: Vec<Content<'a>>,
    duration: u8,
    resolution: &'static str,
    ratio: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    extra: Option<Expansion>,
}

#[derive(Serialize)]
struct Expansion {
    prompt_expansion_mode: PromptExpansion,
}

#[derive(Deserialize)]
struct Submitted {
    task_id: Option<String>,
    base_resp: Option<BaseResponse>,
}

#[derive(Deserialize)]
struct BaseResponse {
    status_code: Option<i64>,
}

#[derive(Deserialize)]
struct Queried {
    task: Option<Task>,
}

#[derive(Deserialize)]
struct Task {
    id: Option<String>,
    model: Option<String>,
    status: Option<String>,
    error: Option<TaskError>,
    created_at: Option<f64>,
    updated_at: Option<f64>,
    content: Option<TaskContent>,
    duration: Option<f64>,
}

#[derive(Deserialize)]
struct TaskError {
    code: Option<Value>,
    message: Option<String>,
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

#[derive(Deserialize)]
struct TaskContent {
    url: Option<String>,
}

impl MiniMaxVideo {
    pub async fn generate_with_diagnostics(
        &self,
        params: Generate<'_>,
    ) -> Result<VideoJob, MiniMaxVideoError> {
        let model = params.model.unwrap_or(&self.config.default_model);
        let expansion = self.config.prompt_expansion;
        if !MINIMAX_MODELS.contains(&model)
            || params.prompt.trim().is_empty()
            || (expansion.is_some() && model != MINIMAX_MODELS[3])
        {
            return Err(HttpError::InvalidRequest.into());
        }
        let duration = duration(model, params.duration_seconds)?;
        let dimensions = dimensions(&params)?;
        let resolution = resolution(model, dimensions)?;
        let mut content = vec![Content::Text {
            text: params.prompt,
        }];
        let ratio = if let Some(source) = params.image {
            if model == MINIMAX_MODELS[2] {
                return Err(HttpError::InvalidRequest.into());
            }
            content.push(Content::ImageUrl {
                image_url: Reference {
                    url: reference_url(source)?,
                },
                role: "first_frame",
            });
            "adaptive"
        } else {
            dimensions.map_or(DEFAULT_RATIO, |(width, height)| {
                nearest_ratio(width, height)
            })
        };
        let request = Request {
            model,
            content,
            duration,
            resolution,
            ratio,
            extra: expansion.map(|prompt_expansion_mode| Expansion {
                prompt_expansion_mode,
            }),
        };
        let response = send(
            self.client
                .request(Method::POST, &["video_generation"])?
                .json(&request),
        )
        .await?;
        let payload: Submitted = json(accepted(response).await?)
            .await
            .map_err(|_| HttpError::Rejected(502))?;
        if payload
            .base_resp
            .is_some_and(|value| value.status_code.is_some_and(|code| code != 0))
        {
            return Err(HttpError::Rejected(502).into());
        }
        let id = payload
            .task_id
            .filter(|id| pollable(id))
            .ok_or(HttpError::Rejected(502))?;
        Ok(VideoJob {
            id,
            model: model.to_owned(),
            created_at: None,
        })
    }

    pub async fn status_with_diagnostics(&self, id: &str) -> Result<JobStatus, MiniMaxVideoError> {
        if !pollable(id) {
            return Err(HttpError::InvalidRequest.into());
        }
        let path = ["query", "video_generation"]
            .into_iter()
            .chain(id.split('/'))
            .collect::<Vec<_>>();
        let response = send(self.client.request(Method::GET, &path)?).await?;
        let reply: Queried = json(accepted(response).await?)
            .await
            .map_err(|_| HttpError::Rejected(502))?;
        let task = reply
            .task
            .filter(|task| task.id.as_ref().is_some_and(|id| !id.is_empty()))
            .ok_or(HttpError::Rejected(502))?;
        let status = match task.status.as_deref() {
            Some("queued") => JobState::Pending,
            Some("running") => JobState::Processing,
            Some("succeeded") => JobState::Completed,
            Some("failed" | "cancelled") => JobState::Failed,
            _ => return Err(HttpError::InvalidResponse.into()),
        };
        let result = if status == JobState::Completed {
            let url = task
                .content
                .and_then(|content| content.url)
                .filter(|url| !url.is_empty())
                .ok_or(HttpError::Rejected(502))?;
            Some(JobResult {
                url: Some(url),
                mime_type: Some("video/mp4".to_owned()),
                duration_seconds: task.duration,
                ..JobResult::default()
            })
        } else {
            None
        };
        let error = if status == JobState::Failed {
            let cancelled = task.status.as_deref() == Some("cancelled");
            let raw = task.error;
            let error_type = raw
                .as_ref()
                .and_then(|error| error.code.as_ref())
                .and_then(public_code)
                .or_else(|| cancelled.then(|| "cancelled".to_owned()));
            let fallback = if cancelled {
                "The MiniMax video task was cancelled."
            } else {
                "MiniMax video generation failed."
            };
            let message = raw
                .and_then(|error| error.message)
                .filter(|text| {
                    !text.is_empty()
                        && text.len() <= 250
                        && !text.contains("://")
                        && !text.chars().any(char::is_control)
                })
                .unwrap_or_else(|| fallback.to_owned());
            Some(JobError {
                error_type,
                message,
            })
        } else {
            None
        };
        Ok(JobStatus {
            id: id.to_owned(),
            status,
            model: task.model.filter(|model| !model.is_empty()),
            created_at: iso(task.created_at),
            completed_at: if matches!(status, JobState::Completed | JobState::Failed) {
                iso(task.updated_at)
            } else {
                None
            },
            error,
            result,
        })
    }
}

#[async_trait]
impl VideoProvider for MiniMaxVideo {
    fn name(&self) -> &'static str {
        "minimax"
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

async fn accepted(response: Incoming) -> Result<Incoming, MiniMaxVideoError> {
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
        .and_then(public_code);
    Err(MiniMaxVideoError {
        http: HttpError::Rejected(status.as_u16()),
        code,
    })
}

fn public_code(value: &Value) -> Option<String> {
    match value {
        Value::Number(number) => Some(number.to_string()),
        Value::String(code)
            if !code.is_empty()
                && code.len() <= 48
                && code
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'_' | b'-' | b'.')) =>
        {
            Some(code.clone())
        }
        _ => None,
    }
}

fn iso(seconds: Option<f64>) -> Option<String> {
    seconds
        .filter(|seconds| seconds.is_finite() && *seconds >= 0.0)
        .and_then(|seconds| DateTime::<Utc>::from_timestamp_millis((seconds * 1000.0) as i64))
        .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn duration(model: &str, seconds: Option<f64>) -> Result<u8, HttpError> {
    let min = if model == MINIMAX_MODELS[3] { 5.0 } else { 4.0 };
    let seconds = seconds
        .unwrap_or(f64::from(DEFAULT_DURATION_SECONDS))
        .round();
    if !(min..=15.0).contains(&seconds) {
        return Err(HttpError::InvalidRequest);
    }
    Ok(seconds as u8)
}

fn dimensions(params: &Generate<'_>) -> Result<Option<(u32, u32)>, HttpError> {
    let dims = if let Some(size) = params.resolution {
        let (width, height) = trim_coercion_whitespace(size)
            .split_once('x')
            .ok_or(HttpError::InvalidRequest)?;
        if !width
            .bytes()
            .chain(height.bytes())
            .all(|byte| byte.is_ascii_digit())
        {
            return Err(HttpError::InvalidRequest);
        }
        let (width, height) = (
            width
                .parse::<u32>()
                .map_err(|_| HttpError::InvalidRequest)?,
            height
                .parse::<u32>()
                .map_err(|_| HttpError::InvalidRequest)?,
        );
        Some((width, height))
    } else {
        params.width.zip(params.height)
    };
    if dims.is_some_and(|(width, height)| width == 0 || height == 0) {
        return Err(HttpError::InvalidRequest);
    }
    Ok(dims)
}

fn resolution(model: &str, dims: Option<(u32, u32)>) -> Result<&'static str, HttpError> {
    let bucket = match dims.map(|(width, height)| width.min(height)) {
        Some(0..=624) => "480P",
        Some(1105..) => "2K",
        _ => DEFAULT_RESOLUTION,
    };
    if (bucket == "2K" && model != MINIMAX_MODELS[0])
        || (bucket == "480P" && model == MINIMAX_MODELS[0])
    {
        return Err(HttpError::InvalidRequest);
    }
    Ok(bucket)
}

fn nearest_ratio(width: u32, height: u32) -> &'static str {
    let target = (f64::from(width) / f64::from(height)).ln();
    let options = [
        ("21:9", 21.0 / 9.0),
        ("16:9", 16.0 / 9.0),
        ("4:3", 4.0 / 3.0),
        ("1:1", 1.0),
        ("3:4", 3.0 / 4.0),
        ("9:16", 9.0 / 16.0),
    ];
    let distance = |ratio: f64| (ratio.ln() - target).abs();
    options
        .into_iter()
        .min_by(|left, right| distance(left.1).total_cmp(&distance(right.1)))
        .map_or(DEFAULT_RATIO, |(name, _)| name)
}

fn reference_url(input: ImageInput<'_>) -> Result<String, HttpError> {
    let bytes = match input {
        ImageInput::Bytes(bytes) if !bytes.is_empty() && bytes.len() <= MAX_REFERENCE_BYTES => {
            bytes.to_vec()
        }
        ImageInput::Base64(value) | ImageInput::Uri(value) => {
            let value = value.trim();
            if let Some(data) = value.strip_prefix("data:") {
                let (format, encoded) = data.split_once(',').ok_or(HttpError::InvalidRequest)?;
                if !matches!(
                    format,
                    "image/png;base64" | "image/jpeg;base64" | "image/webp;base64"
                ) {
                    return Err(HttpError::InvalidRequest);
                }
                decode_reference(encoded)?;
                return Ok(value.to_owned());
            }
            if let Some(id) = value.strip_prefix("mm_file://") {
                if !id.is_empty()
                    && id.len() <= 256
                    && id
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
                {
                    return Ok(value.to_owned());
                }
                return Err(HttpError::InvalidRequest);
            }
            if value.starts_with("https://") || value.starts_with("http://") {
                let url = Url::parse(value).map_err(|_| HttpError::InvalidRequest)?;
                if !url.username().is_empty()
                    || url.password().is_some()
                    || !matches!(url.host(),Some(Host::Domain(domain)) if domain.contains('.') && ![".local",".localhost",".internal"].iter().any(|suffix|domain.trim_end_matches('.').ends_with(suffix)))
                {
                    return Err(HttpError::InvalidRequest);
                }
                return Ok(url.to_string());
            }
            decode_reference(value)?
        }
        _ => return Err(HttpError::InvalidRequest),
    };
    let (mime, _) = image_type(&bytes);
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

fn decode_reference(value: &str) -> Result<Vec<u8>, HttpError> {
    if value.is_empty() || value.len() > MAX_REFERENCE_BYTES.div_ceil(3) * 4 {
        return Err(HttpError::InvalidRequest);
    }
    let bytes = STANDARD
        .decode(value)
        .map_err(|_| HttpError::InvalidRequest)?;
    if bytes.is_empty() || bytes.len() > MAX_REFERENCE_BYTES {
        return Err(HttpError::InvalidRequest);
    }
    Ok(bytes)
}
