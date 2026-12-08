//! Typed media segmentation and adaptive-bitrate transcoding.

pub mod hls;

use std::{
    fmt,
    path::{Path, PathBuf},
    sync::Arc,
};

use async_trait::async_trait;
use molecule_api::bond::{AlreadyBonded, Category, Registry};
use molecule_api::i18n::{I18N, TranslateOptions, translate};
use serde::{Deserialize, Serialize};

pub const MEDIA_STREAMING: Category<dyn StreamingProvider> = Category::new("media-streaming");

const MISSING_PROVIDER_MESSAGE: &str = "Media streaming provider not configured. Bond one first using bond('media-streaming', provider).";

pub enum MediaInput<'a> {
    Bytes(&'a [u8]),
    File(&'a LocalMedia),
}

/// A local source checked against the application's trusted input directory.
pub struct LocalMedia(PathBuf);

impl LocalMedia {
    pub async fn open(input_root: &Path, path: &Path) -> Result<Self, MediaError> {
        if !path.is_absolute() || path.to_string_lossy().contains("://") {
            return Err(MediaError::InvalidInput);
        }
        let root = tokio::fs::canonicalize(input_root)
            .await
            .map_err(|_| MediaError::InvalidInput)?;
        let path = tokio::fs::canonicalize(path)
            .await
            .map_err(|_| MediaError::InvalidInput)?;
        if !path.starts_with(&root)
            || !tokio::fs::metadata(&path)
                .await
                .is_ok_and(|entry| entry.is_file())
        {
            return Err(MediaError::InvalidInput);
        }
        Ok(Self(path))
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamProtocol {
    #[default]
    Hls,
    Dash,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamStatus {
    Pending,
    Processing,
    Ready,
    Error,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct StreamSegment {
    pub index: usize,
    pub duration: f64,
    pub uri: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol: Option<StreamProtocol>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_path: Option<PathBuf>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamManifest {
    pub id: String,
    pub protocol: StreamProtocol,
    pub manifest_uri: String,
    pub duration: f64,
    pub segments: Vec<StreamSegment>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscodeProfile {
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub video_bitrate: u32,
    pub audio_bitrate: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codec: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct TranscodeVariant {
    pub profile: String,
    pub uri: String,
    pub width: u32,
    pub height: u32,
    pub bitrate: u32,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscodeResult {
    pub id: String,
    pub master_manifest_uri: String,
    pub variants: Vec<TranscodeVariant>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamingConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol: Option<StreamProtocol>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_base_path: Option<PathBuf>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum MediaError {
    MissingProvider,
    LocalizedMissingProvider(String),
    InvalidInput,
    InvalidOutput,
    InvalidProfile,
    InvalidSegment,
    InvalidDuration,
    InvalidVersion,
    Filesystem,
    ToolUnavailable,
    ProcessingFailed,
    Timeout,
    SegmentNotFound,
}

impl fmt::Display for MediaError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str(match self {
            Self::MissingProvider => MISSING_PROVIDER_MESSAGE,
            Self::LocalizedMissingProvider(message) => message,
            Self::InvalidInput => {
                "Input must be a local file in the configured input directory or media bytes"
            }
            Self::InvalidOutput => "Output path must be within the configured output directory",
            Self::InvalidProfile => "Invalid transcode profile",
            Self::InvalidSegment => "Invalid media segment",
            Self::InvalidDuration => "Invalid segment duration",
            Self::InvalidVersion => "Invalid HLS playlist version",
            Self::Filesystem => "Could not read or write media files",
            Self::ToolUnavailable => "FFmpeg is unavailable",
            Self::ProcessingFailed => "FFmpeg could not process media",
            Self::Timeout => "FFmpeg processing timed out",
            Self::SegmentNotFound => "Media segment was not found",
        })
    }
}

impl std::error::Error for MediaError {}

#[async_trait]
pub trait StreamingProvider: Send + Sync {
    async fn create_stream(
        &self,
        input: MediaInput<'_>,
        options: StreamOptions,
    ) -> Result<StreamManifest, MediaError>;
    async fn transcode(
        &self,
        input: MediaInput<'_>,
        profiles: &[TranscodeProfile],
    ) -> Result<TranscodeResult, MediaError>;
    fn generate_manifest(
        &self,
        segments: &[StreamSegment],
        options: StreamOptions,
    ) -> Result<String, MediaError>;
    async fn get_segment(&self, stream_id: &str, index: usize) -> Result<Vec<u8>, MediaError>;
}

/// Require streaming to be configured when the application validates its bonds.
pub fn expect_provider(registry: &Registry) {
    registry.expect_bond(MEDIA_STREAMING);
}

/// Explicitly replace the active provider.
pub fn set_provider(registry: &Registry, provider: Arc<dyn StreamingProvider>) {
    registry.bond(MEDIA_STREAMING, provider);
}

/// Register a streaming provider while respecting strict startup configuration.
pub fn register_provider(
    registry: &Registry,
    provider: Arc<dyn StreamingProvider>,
) -> Result<(), AlreadyBonded> {
    registry.register(MEDIA_STREAMING, provider).map(|_| ())
}

pub fn get_provider(registry: &Registry) -> Result<Arc<dyn StreamingProvider>, MediaError> {
    registry.require(MEDIA_STREAMING).map_err(|_| {
        if registry.is_bonded(I18N) {
            MediaError::LocalizedMissingProvider(translate(
                registry,
                "mediaStreaming.error.noProvider",
                None,
                TranslateOptions {
                    default_value: Some(MISSING_PROVIDER_MESSAGE),
                    ..TranslateOptions::default()
                },
            ))
        } else {
            MediaError::MissingProvider
        }
    })
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.get(MEDIA_STREAMING).is_some()
}

pub async fn create_stream(
    registry: &Registry,
    input: MediaInput<'_>,
    options: StreamOptions,
) -> Result<StreamManifest, MediaError> {
    get_provider(registry)?.create_stream(input, options).await
}

pub async fn transcode(
    registry: &Registry,
    input: MediaInput<'_>,
    profiles: &[TranscodeProfile],
) -> Result<TranscodeResult, MediaError> {
    get_provider(registry)?.transcode(input, profiles).await
}

pub fn generate_manifest(
    registry: &Registry,
    segments: &[StreamSegment],
    options: StreamOptions,
) -> Result<String, MediaError> {
    get_provider(registry)?.generate_manifest(segments, options)
}

pub async fn get_segment(
    registry: &Registry,
    stream_id: &str,
    index: usize,
) -> Result<Vec<u8>, MediaError> {
    get_provider(registry)?.get_segment(stream_id, index).await
}
