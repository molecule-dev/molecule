use std::{collections::BTreeMap, fmt, time::Duration};

use async_trait::async_trait;
use http::{Method, Request, header};
use molecule_api::ai_image_generation::ImageInput;
use molecule_api::ai_video_generation::{
    CameraMotion, Generate, JobError, JobResult, JobState, JobStatus, VideoJob, VideoProvider,
};
use molecule_api::http::{HttpClient, HttpError};
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::{
    Fetch, Incoming, ServiceClient, ai_transport::secure_endpoint, json, json_with_limit, send,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::reference::{image_bytes, image_type, pollable};

pub const LTX_DEFAULT_BASE_URL: &str = "https://api.ltx.io";
pub const LTX_DEFAULT_MODEL: &str = "ltx-2-5-fast";
pub const LTX_DEFAULT_RESOLUTION: &str = "1280x720";
pub const LTX_DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);
pub const LTX_MODELS: [&str; 4] = ["ltx-2-3-fast", "ltx-2-3-pro", "ltx-2-5-fast", "ltx-2-5-pro"];
pub const LTX_CAMERA_MOTIONS: [CameraMotion; 8] = [
    CameraMotion::DollyIn,
    CameraMotion::DollyOut,
    CameraMotion::DollyLeft,
    CameraMotion::DollyRight,
    CameraMotion::JibUp,
    CameraMotion::JibDown,
    CameraMotion::Static,
    CameraMotion::FocusShift,
];
const TEXT: &str = "text-to-video";
const IMAGE: &str = "image-to-video";
const MAX_ERROR_BYTES: usize = 8 * 1024;

/// LTX request failure with an optional vendor error type code.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LtxVideoError {
    pub http: HttpError,
    code: Option<String>,
}

impl LtxVideoError {
    pub fn code(&self) -> Option<&str> {
        self.code.as_deref()
    }
}

impl From<HttpError> for LtxVideoError {
    fn from(http: HttpError) -> Self {
        Self { http, code: None }
    }
}

impl fmt::Display for LtxVideoError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.http.fmt(formatter)
    }
}

impl std::error::Error for LtxVideoError {}

pub struct LtxConfig {
    pub base_url: String,
    pub default_model: String,
    pub timeout: Duration,
}

impl Default for LtxConfig {
    fn default() -> Self {
        Self {
            base_url: LTX_DEFAULT_BASE_URL.to_owned(),
            default_model: LTX_DEFAULT_MODEL.to_owned(),
            timeout: LTX_DEFAULT_TIMEOUT,
        }
    }
}

pub struct Ltx {
    client: ServiceClient,
    upload: Fetch,
    config: LtxConfig,
    allow_loopback_upload: bool,
}

impl Ltx {
    pub fn new(key: &SecretValue, config: LtxConfig) -> Result<Self, HttpError> {
        let endpoint = Url::parse(config.base_url.trim().trim_end_matches('/'))
            .map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) || key.expose().trim().is_empty() {
            return Err(HttpError::InvalidConfiguration);
        }
        let client = ServiceClient::new(
            endpoint.as_str(),
            Some((header::AUTHORIZATION, format!("Bearer {}", key.expose()))),
            config.timeout,
        )?;
        Ok(Self {
            client,
            upload: Fetch::new(config.timeout)?,
            config,
            allow_loopback_upload: endpoint.scheme() == "http",
        })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        let key = SecretValue::new(
            std::env::var("LTXV_API_KEY").map_err(|_| HttpError::InvalidConfiguration)?,
        );
        let mut config = LtxConfig::default();
        if let Ok(url) = std::env::var("LTX_BASE_URL") {
            config.base_url = url;
        }
        if let Some(model) = std::env::var("LTX_MODEL")
            .ok()
            .filter(|model| !model.is_empty())
        {
            config.default_model = model;
        }
        Self::new(&key, config)
    }

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register_many([
            Definition {
                help_url: Some("https://console.ltx.video".to_owned()),
                example: Some("ltx-...".to_owned()),
                ..Definition::required(
                    "LTXV_API_KEY",
                    "LTX API key — Create one in the LTX developer console (console.ltx.video); sent as a Bearer token on every request. This is the env-var name the LTX docs themselves use.",
                )
            },
            Definition {
                required: false,
                help_url: Some("https://docs.ltx.io/models".to_owned()),
                example: Some(LTX_DEFAULT_MODEL.to_owned()),
                ..Definition::required(
                    "LTX_MODEL",
                    "LTX model id — One of ltx-2-5-fast, ltx-2-5-pro, ltx-2-3-fast, ltx-2-3-pro. Defaults to ltx-2-5-fast.",
                )
            },
            Definition {
                required: false,
                help_url: Some("https://docs.ltx.io".to_owned()),
                example: Some(LTX_DEFAULT_BASE_URL.to_owned()),
                ..Definition::required(
                    "LTX_BASE_URL",
                    "LTX API base URL — Override only for a broker or compatible endpoint. Defaults to https://api.ltx.io.",
                )
            },
        ]);
    }

    async fn image_uri(&self, image: ImageInput<'_>) -> Result<String, LtxVideoError> {
        if let ImageInput::Uri(value) | ImageInput::Base64(value) = image {
            let trimmed = value.trim();
            let scheme = trimmed
                .split_once(':')
                .map(|(scheme, _)| scheme.to_ascii_lowercase());
            if matches!(scheme.as_deref(), Some("https" | "http" | "ltx")) {
                let uri = Url::parse(trimmed).map_err(|_| HttpError::InvalidRequest)?;
                if !uri.username().is_empty() || uri.password().is_some() {
                    return Err(HttpError::InvalidRequest.into());
                }
                return Ok(trimmed.to_owned());
            }
        }
        let bytes = image_bytes(image)?;
        let (mime, _) = image_type(&bytes);
        let response =
            accepted_with_code(send(self.client.request(Method::POST, &["v1", "upload"])?).await?)
                .await?;
        let ticket: Upload = json(response).await.map_err(|_| HttpError::Rejected(502))?;
        let url = Url::parse(&ticket.upload_url).map_err(|_| HttpError::Rejected(502))?;
        if !secure_endpoint(&url)
            || (url.scheme() != "https" && !self.allow_loopback_upload)
            || ticket.storage_uri.is_empty()
        {
            return Err(HttpError::Rejected(502).into());
        }
        let mut upload = Request::put(url.as_str());
        for (name, value) in ticket.required_headers.unwrap_or_default() {
            let name = header::HeaderName::try_from(name).map_err(|_| HttpError::Rejected(502))?;
            if matches!(
                name,
                header::AUTHORIZATION
                    | header::COOKIE
                    | header::PROXY_AUTHORIZATION
                    | header::HOST
                    | header::CONTENT_LENGTH
                    | header::TRANSFER_ENCODING
                    | header::CONNECTION
            ) {
                return Err(HttpError::Rejected(502).into());
            }
            if name != header::CONTENT_TYPE {
                upload = upload.header(name, value);
            }
        }
        let upload = upload
            .header(header::CONTENT_TYPE, mime)
            .body(bytes)
            .map_err(|_| HttpError::Rejected(502))?;
        self.upload.request(upload, None).await?;
        Ok(ticket.storage_uri)
    }

    pub async fn generate_with_diagnostics(
        &self,
        params: Generate<'_>,
    ) -> Result<VideoJob, LtxVideoError> {
        let model = params.model.unwrap_or(&self.config.default_model);
        if !LTX_MODELS.contains(&model)
            || params
                .duration_seconds
                .is_some_and(|value| !value.is_finite())
            || params.fps.is_some_and(|value| !value.is_finite())
            || (params.duration_seconds.is_none() && model.starts_with("ltx-2-3"))
        {
            return Err(HttpError::InvalidRequest.into());
        }
        let resolution = params.resolution.map(str::to_owned).unwrap_or_else(|| {
            params.width.zip(params.height).map_or_else(
                || LTX_DEFAULT_RESOLUTION.to_owned(),
                |(width, height)| format!("{width}x{height}"),
            )
        });
        if !resolution.split_once('x').is_some_and(|(width, height)| {
            [width, height].into_iter().all(|dimension| {
                !dimension.is_empty() && dimension.bytes().all(|byte| byte.is_ascii_digit())
            })
        }) {
            return Err(HttpError::InvalidRequest.into());
        }
        let duration = params
            .duration_seconds
            .map(|value| {
                let rounded = js_round(value)?.max(1);
                u64::try_from(rounded).map_err(|_| HttpError::InvalidRequest)
            })
            .transpose()?;
        let fps = params.fps.map(js_round).transpose()?;
        let (endpoint, image_uri) = match params.image {
            Some(image) => (IMAGE, Some(self.image_uri(image).await?)),
            None => (TEXT, None),
        };
        let submit = Submit {
            model,
            prompt: params.prompt,
            resolution,
            duration,
            fps,
            generate_audio: params.generate_audio,
            camera_motion: params.camera_motion,
            image_uri,
        };
        let response = accepted_with_code(
            send(
                self.client
                    .request(Method::POST, &["v2", endpoint])?
                    .json(&submit),
            )
            .await?,
        )
        .await?;
        let payload: Submitted = json(response).await.map_err(|_| HttpError::Rejected(502))?;
        if !pollable(&payload.id) {
            return Err(HttpError::Rejected(502).into());
        }
        Ok(VideoJob {
            id: format!("ltx/{endpoint}/{model}/{}", payload.id),
            model: model.to_owned(),
            created_at: payload.created_at.filter(|value| !value.is_empty()),
        })
    }

    pub async fn status_with_diagnostics(&self, id: &str) -> Result<JobStatus, LtxVideoError> {
        let mut parts = id.splitn(4, '/');
        let (Some("ltx"), Some(endpoint @ (TEXT | IMAGE)), Some(model), Some(tail)) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(HttpError::InvalidRequest.into());
        };
        if !LTX_MODELS.contains(&model) || !pollable(tail) {
            return Err(HttpError::InvalidRequest.into());
        }
        let path: Vec<_> = ["v2", endpoint]
            .into_iter()
            .chain(tail.split('/'))
            .collect();
        let response =
            accepted_with_code(send(self.client.request(Method::GET, &path)?).await?).await?;
        let payload: Polled = json(response).await.map_err(|_| HttpError::Rejected(502))?;
        let mut job = JobStatus {
            id: id.to_owned(),
            model: Some(model.to_owned()),
            created_at: payload.created_at.filter(|value| !value.is_empty()),
            completed_at: payload.completed_at.filter(|value| !value.is_empty()),
            status: JobState::Pending,
            error: None,
            result: None,
        };
        job.status = match payload.status.as_str() {
            "pending" => JobState::Pending,
            "processing" => JobState::Processing,
            "completed" => {
                let url = payload
                    .result
                    .and_then(|result| result.video_url)
                    .filter(|url| !url.is_empty())
                    .ok_or(HttpError::Rejected(502))?;
                job.result = Some(JobResult {
                    url: Some(url),
                    mime_type: Some("video/mp4".to_owned()),
                    ..JobResult::default()
                });
                JobState::Completed
            }
            "failed" => {
                let failure = payload.error.unwrap_or_default();
                job.error = Some(JobError {
                    error_type: failure.error_type.filter(|value| !value.is_empty()),
                    message: failure
                        .message
                        .unwrap_or_else(|| "LTX video generation failed.".to_owned()),
                });
                JobState::Failed
            }
            _ => return Err(HttpError::InvalidResponse.into()),
        };
        Ok(job)
    }
}

#[derive(Serialize)]
struct Submit<'a> {
    model: &'a str,
    prompt: &'a str,
    resolution: String,
    duration: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fps: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    generate_audio: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    camera_motion: Option<CameraMotion>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_uri: Option<String>,
}

#[derive(Deserialize)]
struct Submitted {
    id: String,
    created_at: Option<String>,
}

#[derive(Deserialize)]
struct Upload {
    upload_url: String,
    storage_uri: String,
    required_headers: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
struct Polled {
    status: String,
    created_at: Option<String>,
    completed_at: Option<String>,
    result: Option<Output>,
    error: Option<Failure>,
}

#[derive(Deserialize)]
struct Output {
    video_url: Option<String>,
}

#[derive(Deserialize, Default)]
struct Failure {
    #[serde(rename = "type")]
    error_type: Option<String>,
    message: Option<String>,
}

#[derive(Deserialize)]
struct VendorFailure {
    error: Option<VendorError>,
}

#[derive(Deserialize)]
struct VendorError {
    #[serde(rename = "type")]
    error_type: Option<Value>,
}

async fn accepted_with_code(response: Incoming) -> Result<Incoming, LtxVideoError> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let code = json_with_limit::<VendorFailure>(response, MAX_ERROR_BYTES)
        .await
        .ok()
        .and_then(|failure| failure.error)
        .and_then(|error| error.error_type)
        .as_ref()
        .and_then(safe_ltx_code);
    Err(LtxVideoError {
        http: HttpError::Rejected(status.as_u16()),
        code,
    })
}

fn safe_ltx_code(value: &Value) -> Option<String> {
    match value {
        Value::String(code)
            if !code.is_empty()
                && code.len() <= 64
                && code.bytes().all(|ch| {
                    ch.is_ascii_alphanumeric() || matches!(ch, b'_' | b'-' | b'.' | b':')
                }) =>
        {
            Some(code.clone())
        }
        _ => None,
    }
}

#[async_trait]
impl VideoProvider for Ltx {
    fn name(&self) -> &'static str {
        "ltx"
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

fn js_round(value: f64) -> Result<i64, HttpError> {
    if !value.is_finite() || value.abs() > 1e15 {
        return Err(HttpError::InvalidRequest);
    }
    Ok((value + 0.5).floor() as i64)
}
