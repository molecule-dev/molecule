//! Typed FFmpeg video render plans and a bounded local worker.

pub mod jobs;
pub mod web;
mod worker;

pub use worker::{
    DEFAULT_RENDER_TIMEOUT, LocalRenderer, VideoRenderer, parse_ffmpeg_progress_seconds,
    resolve_ffmpeg_binary,
};

use std::{collections::BTreeMap, fmt};

use serde::{Deserialize, Deserializer, Serialize};

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    #[default]
    Mp4,
    Webm,
}

impl Format {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Mp4 => "mp4",
            Self::Webm => "webm",
        }
    }

    pub const fn default_codec(self) -> Codec {
        match self {
            Self::Mp4 => Codec::LibX264,
            Self::Webm => Codec::LibVpxVp9,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum Codec {
    #[serde(rename = "libx264")]
    LibX264,
    #[serde(rename = "libx265")]
    LibX265,
    #[serde(rename = "libvpx")]
    LibVpx,
    #[serde(rename = "libvpx-vp9")]
    LibVpxVp9,
    #[serde(rename = "libaom-av1")]
    LibAomAv1,
}

impl Codec {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LibX264 => "libx264",
            Self::LibX265 => "libx265",
            Self::LibVpx => "libvpx",
            Self::LibVpxVp9 => "libvpx-vp9",
            Self::LibAomAv1 => "libaom-av1",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Resolution {
    pub width: u16,
    pub height: u16,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub id: String,
    pub source: String,
    pub start: f64,
    pub duration: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_start: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub muted: Option<bool>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum EffectKind {
    FadeIn,
    FadeOut,
    Crossfade,
    Crop,
    Scale,
    Volume,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Effect {
    pub id: String,
    pub kind: EffectKind,
    pub start: f64,
    pub duration: f64,
    #[serde(
        default,
        deserialize_with = "deserialize_null_default",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    pub params: BTreeMap<String, f64>,
}

fn deserialize_null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TrackKind {
    Audio,
    Video,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Track {
    pub id: String,
    pub kind: TrackKind,
    pub clips: Vec<Clip>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub effects: Vec<Effect>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volume: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub muted: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Timeline {
    pub duration: f64,
    pub resolution: Resolution,
    pub fps: f64,
    pub tracks: Vec<Track>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    pub output_path: String,
    #[serde(default)]
    pub format: Format,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codec: Option<Codec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<Resolution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fps: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crf: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default)]
    pub allow_remote_sources: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub job_id: String,
    pub timeline: Timeline,
    pub options: Options,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    Invalid(&'static str),
    UnsafePath,
    OutputExists,
    ToolUnavailable,
    BadOutput,
    TimedOut,
    Cancelled,
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(field) => write!(formatter, "invalid video render field {field}"),
            Self::UnsafePath => {
                formatter.write_str("video path is outside the configured directory")
            }
            Self::OutputExists => formatter.write_str("video destination already exists"),
            Self::ToolUnavailable => formatter.write_str(
                "FFmpeg executable is unavailable — install ffmpeg or set the FFMPEG_PATH environment variable to its absolute path",
            ),
            Self::BadOutput => formatter.write_str("FFmpeg did not produce the video"),
            Self::TimedOut => formatter.write_str("video render timed out"),
            Self::Cancelled => formatter.write_str("video render was cancelled"),
        }
    }
}

impl std::error::Error for Error {}

/// Returns `true` if `path` contains a `..` traversal segment using `/` or `\`.
pub fn has_traversal_segment(path: &str) -> bool {
    path.split(['/', '\\']).any(|part| part == "..")
}

/// Validates a path passed directly into FFmpeg argv (no option injection, traversal, or shell chars).
pub fn validate_path(path: &str) -> Result<(), Error> {
    if path.is_empty()
        || path.len() > 2048
        || path.starts_with('-')
        || has_traversal_segment(path)
        || !path
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_./:-+@%".contains(&byte))
    {
        return Err(Error::UnsafePath);
    }
    Ok(())
}

fn format_number(value: f64) -> String {
    let normalized = if value == 0.0 { 0.0 } else { value };
    normalized.to_string()
}

fn number(value: f64, max: f64, field: &'static str) -> Result<f64, Error> {
    if !(0.0..=max).contains(&value) {
        return Err(Error::Invalid(field));
    }
    Ok(if value == 0.0 { 0.0 } else { value })
}

fn dimension(value: f64) -> Result<u16, Error> {
    if !(2.0..=8192.0).contains(&value) || value % 2.0 != 0.0 {
        return Err(Error::Invalid("dimension"));
    }
    Ok(value as u16)
}

fn resolution(resolution: Resolution) -> Result<(), Error> {
    dimension(resolution.width.into())?;
    dimension(resolution.height.into())?;
    Ok(())
}

fn fps(value: f64) -> Result<f64, Error> {
    let value = number(value, 240.0, "fps")?;
    if value == 0.0 {
        return Err(Error::Invalid("fps"));
    }
    Ok(value)
}

/// Validates a timeline's duration, resolution, fps, tracks, clips, and effects.
pub fn validate_timeline(timeline: &Timeline) -> Result<(), Error> {
    number(timeline.duration, 86_400.0, "timeline.duration")?;
    resolution(timeline.resolution)?;
    fps(timeline.fps)?;
    for track in &timeline.tracks {
        if track.id.is_empty() {
            return Err(Error::Invalid("track.id"));
        }
        for clip in &track.clips {
            if clip.id.is_empty() {
                return Err(Error::Invalid("clip.id"));
            }
            validate_path(&clip.source)?;
            number(clip.start, 86_400.0, "clip.start")?;
            number(clip.duration, 86_400.0, "clip.duration")?;
            number(clip.volume.unwrap_or(1.0), 8.0, "clip.volume")?;
            number(
                clip.source_start.unwrap_or_default(),
                86_400.0,
                "clip.sourceStart",
            )?;
        }
        for effect in &track.effects {
            effect_to_filter(effect)?;
        }
    }
    Ok(())
}

/// Map a typed effect to the same fixed filter expressions used by the Node worker.
pub fn effect_to_filter(effect: &Effect) -> Result<String, Error> {
    let start = format_number(number(effect.start, 86_400.0, "effect.start")?);
    let duration = format_number(number(effect.duration, 86_400.0, "effect.duration")?);
    let parameter = |name: &str| effect.params.get(name).copied().unwrap_or(f64::NAN);
    match effect.kind {
        EffectKind::FadeIn | EffectKind::Crossfade => {
            Ok(format!("fade=t=in:st={start}:d={duration}"))
        }
        EffectKind::FadeOut => Ok(format!("fade=t=out:st={start}:d={duration}")),
        EffectKind::Crop => {
            let width = dimension(parameter("width"))?;
            let height = dimension(parameter("height"))?;
            let x = format_number(number(
                *effect.params.get("x").unwrap_or(&0.0),
                8192.0,
                "effect.params.x",
            )?);
            let y = format_number(number(
                *effect.params.get("y").unwrap_or(&0.0),
                8192.0,
                "effect.params.y",
            )?);
            Ok(format!("crop={width}:{height}:{x}:{y}"))
        }
        EffectKind::Scale => {
            let width = dimension(parameter("width"))?;
            let height = dimension(parameter("height"))?;
            Ok(format!("scale={width}:{height}"))
        }
        EffectKind::Volume => {
            let level = format_number(number(parameter("level"), 8.0, "effect.params.level")?);
            Ok(format!("volume={level}"))
        }
    }
}

/// Build the safe argv consumed by FFmpeg. Values go to the process without a shell.
pub fn build_ffmpeg_args(message: &Message) -> Result<Vec<String>, Error> {
    let Message {
        timeline, options, ..
    } = message;
    validate_timeline(timeline)?;
    validate_path(&options.output_path)?;
    let selected = options.resolution.unwrap_or(timeline.resolution);
    resolution(selected)?;
    let selected_fps = fps(options.fps.unwrap_or(timeline.fps))?;
    let codec = options
        .codec
        .unwrap_or_else(|| options.format.default_codec());
    let protocols = if options.allow_remote_sources {
        "file,http,https,tcp,tls,crypto"
    } else {
        "file"
    };
    let mut args = vec!["-nostdin".into()];
    let mut filters = Vec::new();
    for track in &timeline.tracks {
        for clip in &track.clips {
            let trim = number(
                clip.source_start.unwrap_or_default(),
                86_400.0,
                "clip.sourceStart",
            )?;
            if trim > 0.0 {
                args.extend(["-ss".into(), format_number(trim)]);
            }
            args.extend([
                "-t".into(),
                format_number(clip.duration),
                "-protocol_whitelist".into(),
                protocols.into(),
                "-i".into(),
                clip.source.clone(),
            ]);
        }
        for effect in &track.effects {
            filters.push(effect_to_filter(effect)?);
        }
    }
    if !filters.is_empty() {
        args.extend(["-filter_complex".into(), filters.join(",")]);
    }
    args.extend([
        "-c:v".into(),
        codec.as_str().into(),
        "-r".into(),
        format_number(selected_fps),
        "-s".into(),
        format!("{}x{}", selected.width, selected.height),
    ]);
    if let Some(crf) = options.crf {
        args.extend(["-crf".into(), format_number(number(crf, 63.0, "crf")?)]);
    }
    args.extend([
        "-f".into(),
        options.format.as_str().into(),
        "-y".into(),
        options.output_path.clone(),
    ]);
    Ok(args)
}
