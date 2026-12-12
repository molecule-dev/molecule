use std::fmt;

use async_trait::async_trait;
use tokio_util::sync::CancellationToken;

use super::{
    AnimationDocument, AnimationFormat, RenderOptionError, RenderOptions, Resolution,
    ResolvedRenderOptions, Snapshot, snapshot_at_time, to_lottie,
};

const MAX_PENDING_FRAME_BYTES: usize = 256 * 1024 * 1024;

/// The raster formats supported by the animation encoder.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RasterFormat {
    Mp4,
    Gif,
}

/// A completed animation and its delivery metadata.
#[derive(Debug)]
pub struct RenderResult {
    pub buffer: Vec<u8>,
    pub content_type: &'static str,
    pub extension: &'static str,
    pub frame_count: f64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RenderError {
    InvalidOptions(RenderOptionError),
    MissingCanvas,
    MissingEncoder,
    Cancelled,
    Serialization,
    Rasterization,
    Encoding,
    FrameBudget,
}

impl fmt::Display for RenderError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidOptions(error) => error.fmt(formatter),
            Self::MissingCanvas => {
                formatter.write_str("Canvas adapter required for mp4/gif formats")
            }
            Self::MissingEncoder => {
                formatter.write_str("Ffmpeg adapter required for mp4/gif formats")
            }
            Self::Cancelled => formatter.write_str("cancelled"),
            Self::Serialization => formatter.write_str("Lottie serialization failed"),
            Self::Rasterization => formatter.write_str("animation frame rendering failed"),
            Self::Encoding => formatter.write_str("animation encoding failed"),
            Self::FrameBudget => formatter.write_str("animation frames exceeded the memory limit"),
        }
    }
}

impl std::error::Error for RenderError {}

/// Render one canvas snapshot as PNG at the requested output dimensions.
#[async_trait]
pub trait CanvasAdapter: Send + Sync {
    async fn render_png(
        &self,
        snapshot: Snapshot,
        resolution: Resolution,
    ) -> Result<Vec<u8>, RenderError>;
}

/// Encode a sequence of PNG frames in the order provided by the renderer.
#[async_trait]
pub trait EncoderAdapter: Send + Sync {
    async fn encode(
        &self,
        format: RasterFormat,
        frames: Vec<Vec<u8>>,
        resolution: Resolution,
        fps: f64,
    ) -> Result<Vec<u8>, RenderError>;
}

/// Lottie works without adapters. Raster output requires an explicit canvas and encoder.
#[derive(Default)]
pub struct StandardRunner<'a> {
    pub canvas: Option<&'a dyn CanvasAdapter>,
    pub encoder: Option<&'a dyn EncoderAdapter>,
}

impl StandardRunner<'_> {
    pub async fn render(
        &self,
        document: &AnimationDocument,
        options: RenderOptions,
        cancellation: &CancellationToken,
        progress: impl FnMut(f64),
    ) -> Result<RenderResult, RenderError> {
        let options = options
            .resolve(document)
            .map_err(RenderError::InvalidOptions)?;
        self.render_resolved(document, &options, cancellation, progress)
            .await
    }

    pub(super) async fn render_resolved(
        &self,
        document: &AnimationDocument,
        options: &ResolvedRenderOptions,
        cancellation: &CancellationToken,
        mut progress: impl FnMut(f64),
    ) -> Result<RenderResult, RenderError> {
        if cancellation.is_cancelled() {
            return Err(RenderError::Cancelled);
        }
        let (format, content_type, extension) = match options.format {
            AnimationFormat::Lottie => {
                let buffer = serde_json::to_vec(&to_lottie(document, options.lottie_options()))
                    .map_err(|_| RenderError::Serialization)?;
                progress(options.total_frames);
                return Ok(RenderResult {
                    buffer,
                    content_type: "application/json",
                    extension: "json",
                    frame_count: options.total_frames,
                });
            }
            AnimationFormat::Mp4 => (RasterFormat::Mp4, "video/mp4", "mp4"),
            AnimationFormat::Gif => (RasterFormat::Gif, "image/gif", "gif"),
        };
        let canvas = self.canvas.ok_or(RenderError::MissingCanvas)?;
        let encoder = self.encoder.ok_or(RenderError::MissingEncoder)?;
        let resolution = Resolution {
            width: options.width,
            height: options.height,
        };
        let mut frames = Vec::new();
        let mut frame = 0.0;
        let mut bytes = 0usize;
        while frame < options.total_frames {
            let snapshot = snapshot_at_time(document, frame / options.fps);
            let png = tokio::select! {
                biased;
                () = cancellation.cancelled() => return Err(RenderError::Cancelled),
                result = canvas.render_png(snapshot, resolution) => result?,
            };
            bytes = bytes.saturating_add(png.len());
            if bytes > MAX_PENDING_FRAME_BYTES {
                return Err(RenderError::FrameBudget);
            }
            frames.push(png);
            frame += 1.0;
            progress(frame);
        }
        let buffer = tokio::select! {
            biased;
            () = cancellation.cancelled() => return Err(RenderError::Cancelled),
            result = encoder.encode(format, frames, resolution, options.fps) => result?,
        };
        Ok(RenderResult {
            buffer,
            content_type,
            extension,
            frame_count: options.total_frames,
        })
    }
}
