use std::fmt;

use serde::{Deserialize, Serialize};

use super::{AnimationDocument, LottieOptions};

const DEFAULT_FPS: f64 = 30.0;
const MAX_RASTER_FRAMES: f64 = 10_000.0;

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AnimationFormat {
    #[default]
    Lottie,
    Mp4,
    Gif,
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct Resolution {
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderOptions {
    pub format: Option<AnimationFormat>,
    pub resolution: Option<Resolution>,
    pub fps: Option<f64>,
    pub job_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedRenderOptions {
    pub format: AnimationFormat,
    pub width: f64,
    pub height: f64,
    pub fps: f64,
    pub total_frames: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
}

impl ResolvedRenderOptions {
    /// The same frame rate and resolution used by the render runner.
    pub fn lottie_options(&self) -> LottieOptions {
        LottieOptions {
            fps: self.fps,
            width: self.width,
            height: self.height,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RenderOptionError {
    NonPositiveDuration,
    NonPositiveFrameRate,
    InvalidGeometry,
    NonFiniteFrameCount,
    InvalidRasterDimensionsOrFrameCount,
}

impl fmt::Display for RenderOptionError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::NonPositiveDuration => "renderAnimation: doc.duration must be a positive number",
            Self::NonPositiveFrameRate => "renderAnimation: fps must be > 0",
            Self::InvalidGeometry => {
                "Animation duration, dimensions and fps must be positive finite numbers"
            }
            Self::NonFiniteFrameCount => "Animation frame count must be finite",
            Self::InvalidRasterDimensionsOrFrameCount => {
                "Raster animation requires integral dimensions and at most 10,000 frames"
            }
        })
    }
}

impl std::error::Error for RenderOptionError {}

impl RenderOptions {
    /// Apply document defaults and validate the dimensions, timing, and raster bound.
    pub fn resolve(
        self,
        document: &AnimationDocument,
    ) -> Result<ResolvedRenderOptions, RenderOptionError> {
        if document.duration <= 0.0 {
            return Err(RenderOptionError::NonPositiveDuration);
        }
        let fps = self.fps.or(document.fps).unwrap_or(DEFAULT_FPS);
        if fps <= 0.0 {
            return Err(RenderOptionError::NonPositiveFrameRate);
        }
        let Resolution { width, height } = self.resolution.unwrap_or(Resolution {
            width: document.width,
            height: document.height,
        });
        if ![fps, width, height, document.duration]
            .into_iter()
            .all(|value| value.is_finite() && value > 0.0)
        {
            return Err(RenderOptionError::InvalidGeometry);
        }
        let total_frames = (document.duration * fps).floor().max(1.0);
        if !total_frames.is_finite() {
            return Err(RenderOptionError::NonFiniteFrameCount);
        }
        let format = self.format.unwrap_or_default();
        if format != AnimationFormat::Lottie
            && (width.fract() != 0.0 || height.fract() != 0.0 || total_frames > MAX_RASTER_FRAMES)
        {
            return Err(RenderOptionError::InvalidRasterDimensionsOrFrameCount);
        }
        Ok(ResolvedRenderOptions {
            format,
            width,
            height,
            fps,
            total_frames,
            job_id: self.job_id,
        })
    }
}
