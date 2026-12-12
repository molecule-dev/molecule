//! Asynchronous video generation, task status polling, and optional upscaling.

use async_trait::async_trait;
use serde::Serialize;

use crate::{ai_image_generation::ImageInput, bond::Category, http::HttpError};

pub const VIDEO_GENERATION: Category<dyn VideoProvider> = Category::new("ai-video-generation");

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CameraMotion {
    DollyIn,
    DollyOut,
    DollyLeft,
    DollyRight,
    JibUp,
    JibDown,
    Static,
    FocusShift,
}

#[derive(Default)]
pub struct Generate<'a> {
    pub prompt: &'a str,
    pub negative_prompt: Option<&'a str>,
    pub image: Option<ImageInput<'a>>,
    pub model: Option<&'a str>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub resolution: Option<&'a str>,
    pub fps: Option<f64>,
    pub duration_seconds: Option<f64>,
    pub generate_audio: Option<bool>,
    pub seed: Option<u32>,
    pub steps: Option<u32>,
    pub guidance_scale: Option<f64>,
    pub camera_motion: Option<CameraMotion>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoJob {
    pub id: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum JobState {
    Pending,
    Processing,
    Completed,
    Failed,
}

#[derive(Serialize)]
pub struct JobError {
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub error_type: Option<String>,
    pub message: String,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Vec<u8>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_seconds: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStatus {
    pub id: String,
    pub status: JobState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JobError>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<JobResult>,
}

#[derive(Clone, Copy)]
pub enum VideoInput<'a> {
    Bytes(&'a [u8]),
    Uri(&'a str),
}

pub struct Upscale<'a> {
    pub video: VideoInput<'a>,
    pub factor: Option<f64>,
    pub prompt: Option<&'a str>,
}

#[async_trait]
pub trait VideoProvider: Send + Sync {
    fn name(&self) -> &'static str;
    fn supports_upscale(&self) -> bool {
        false
    }
    async fn generate(&self, params: Generate<'_>) -> Result<VideoJob, HttpError>;
    async fn status(&self, id: &str) -> Result<JobStatus, HttpError>;
    async fn upscale(&self, _params: Upscale<'_>) -> Result<VideoJob, HttpError> {
        Err(HttpError::InvalidRequest)
    }
}
