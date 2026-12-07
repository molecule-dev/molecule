use std::{collections::BTreeMap, time::Duration};

use async_trait::async_trait;
use http::{Method, Request, header};
use molecule_api::ai_image_generation::ImageInput;
use molecule_api::ai_video_generation::{
    CameraMotion, Generate, JobError, JobResult, JobState, JobStatus, VideoJob, VideoProvider,
};
use molecule_api::http::{HttpClient, HttpError};
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::{
    Fetch, ServiceClient, accepted, ai_transport::secure_endpoint, json, send,
};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::reference::{image_bytes, image_type, pollable};

pub const LTX_MODELS: [&str; 4] = ["ltx-2-3-fast", "ltx-2-3-pro", "ltx-2-5-fast", "ltx-2-5-pro"];
const TEXT: &str = "text-to-video";
const IMAGE: &str = "image-to-video";

pub struct LtxConfig {
    pub base_url: String,
    pub default_model: String,
    pub timeout: Duration,
}

impl Default for LtxConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.ltx.io".to_owned(),
            default_model: "ltx-2-5-fast".to_owned(),
            timeout: Duration::from_secs(120),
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
        let endpoint =
            Url::parse(config.base_url.trim()).map_err(|_| HttpError::InvalidConfiguration)?;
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
        definitions.register(Definition::required(
            "LTXV_API_KEY",
            "LTX video generation bearer key.",
        ));
    }

    async fn image_uri(&self, image: ImageInput<'_>) -> Result<String, HttpError> {
        if let ImageInput::Uri(value) | ImageInput::Base64(value) = image {
            let trimmed = value.trim();
            let scheme = trimmed
                .split_once(':')
                .map(|(scheme, _)| scheme.to_ascii_lowercase());
            if matches!(scheme.as_deref(), Some("https" | "http" | "ltx")) {
                let uri = Url::parse(trimmed).map_err(|_| HttpError::InvalidRequest)?;
                if !uri.username().is_empty() || uri.password().is_some() {
                    return Err(HttpError::InvalidRequest);
                }
                return Ok(trimmed.to_owned());
            }
        }
        let bytes = image_bytes(image)?;
        let (mime, _) = image_type(&bytes);
        let response =
            accepted(send(self.client.request(Method::POST, &["v1", "upload"])?).await?)?;
        let ticket: Upload = json(response).await.map_err(|_| HttpError::Rejected(502))?;
        let url = Url::parse(&ticket.upload_url).map_err(|_| HttpError::Rejected(502))?;
        if !secure_endpoint(&url)
            || (url.scheme() != "https" && !self.allow_loopback_upload)
            || ticket.storage_uri.is_empty()
        {
            return Err(HttpError::Rejected(502));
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
                return Err(HttpError::Rejected(502));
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
}

#[derive(Serialize)]
struct Submit<'a> {
    model: &'a str,
    prompt: &'a str,
    resolution: String,
    duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fps: Option<f64>,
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

#[async_trait]
impl VideoProvider for Ltx {
    fn name(&self) -> &'static str {
        "ltx"
    }

    async fn generate(&self, params: Generate<'_>) -> Result<VideoJob, HttpError> {
        let model = params.model.unwrap_or(&self.config.default_model);
        if !LTX_MODELS.contains(&model)
            || params
                .duration_seconds
                .is_some_and(|value| !value.is_finite())
            || params.fps.is_some_and(|value| !value.is_finite())
            || (params.duration_seconds.is_none() && model.starts_with("ltx-2-3"))
        {
            return Err(HttpError::InvalidRequest);
        }
        let resolution = params.resolution.map(str::to_owned).unwrap_or_else(|| {
            params.width.zip(params.height).map_or_else(
                || "1280x720".to_owned(),
                |(width, height)| format!("{width}x{height}"),
            )
        });
        if !resolution.split_once('x').is_some_and(|(width, height)| {
            [width, height].into_iter().all(|dimension| {
                !dimension.is_empty() && dimension.bytes().all(|byte| byte.is_ascii_digit())
            })
        }) {
            return Err(HttpError::InvalidRequest);
        }
        let (endpoint, image_uri) = match params.image {
            Some(image) => (IMAGE, Some(self.image_uri(image).await?)),
            None => (TEXT, None),
        };
        let submit = Submit {
            model,
            prompt: params.prompt,
            resolution,
            duration: params.duration_seconds.map(|value| round(value).max(1.0)),
            fps: params.fps.map(round),
            generate_audio: params.generate_audio,
            camera_motion: params.camera_motion,
            image_uri,
        };
        let response = accepted(
            send(
                self.client
                    .request(Method::POST, &["v2", endpoint])?
                    .json(&submit),
            )
            .await?,
        )?;
        let payload: Submitted = json(response).await.map_err(|_| HttpError::Rejected(502))?;
        if !pollable(&payload.id) {
            return Err(HttpError::Rejected(502));
        }
        Ok(VideoJob {
            id: format!("ltx/{endpoint}/{model}/{}", payload.id),
            model: model.to_owned(),
            created_at: payload.created_at.filter(|value| !value.is_empty()),
        })
    }

    async fn status(&self, id: &str) -> Result<JobStatus, HttpError> {
        let mut parts = id.splitn(4, '/');
        let (Some("ltx"), Some(endpoint @ (TEXT | IMAGE)), Some(model), Some(tail)) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(HttpError::InvalidRequest);
        };
        if !LTX_MODELS.contains(&model) || !pollable(tail) {
            return Err(HttpError::InvalidRequest);
        }
        let path: Vec<_> = ["v2", endpoint]
            .into_iter()
            .chain(tail.split('/'))
            .collect();
        let response = accepted(send(self.client.request(Method::GET, &path)?).await?)?;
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
            _ => return Err(HttpError::InvalidResponse),
        };
        Ok(job)
    }
}

fn round(value: f64) -> f64 {
    if value.fract() == -0.5 {
        value.ceil()
    } else {
        value.round()
    }
}
