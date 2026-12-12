//! Bounded, cancellable mixdown of files under an application-owned media root.

mod graph;
pub mod jobs;
pub mod routes;

use std::{
    collections::BTreeMap,
    ffi::OsString,
    fmt,
    path::{Component, Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Wav,
    #[default]
    Mp3,
    Flac,
}

impl Format {
    pub const fn extension(self) -> &'static str {
        match self {
            Self::Wav => "wav",
            Self::Mp3 => "mp3",
            Self::Flac => "flac",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub audio_url: PathBuf,
    pub start_time: f64,
    pub duration: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_offset: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Parameter {
    Number(f64),
    Text(String),
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Effect {
    pub kind: String,
    #[serde(default)]
    pub params: BTreeMap<String, Parameter>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Channel {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub clips: Vec<Clip>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub volume: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pan: Option<f64>,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub effects: Vec<Effect>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub channels: Vec<Channel>,
    pub duration: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub master_volume: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Options {
    pub format: Format,
    pub sample_rate: u32,
    pub channels: u8,
    pub bitrate: String,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            format: Format::Mp3,
            sample_rate: 44_100,
            channels: 2,
            bitrate: "192k".into(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    InvalidSession,
    UnsafePath,
    OutputExists,
    ToolUnavailable,
    RenderFailed,
    TimedOut,
    Cancelled,
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidSession => "invalid audio render session or options",
            Self::UnsafePath => "audio path is outside the configured media or output directory",
            Self::OutputExists => "audio render destination already exists",
            Self::ToolUnavailable => "FFmpeg executable is unavailable",
            Self::RenderFailed => "FFmpeg did not produce the requested audio",
            Self::TimedOut => "audio render timed out",
            Self::Cancelled => "audio render was cancelled",
        })
    }
}
impl std::error::Error for Error {}

/// Resolved FFmpeg argument vector and filter graph for a render session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FfmpegCommand {
    pub args: Vec<OsString>,
    pub filter_graph: String,
    pub output_stream_label: String,
}

/// Resolve the FFmpeg binary path: explicit non-empty override -> `FFMPEG_PATH` -> `"ffmpeg"`.
pub fn resolve_ffmpeg_path(explicit: Option<&Path>) -> PathBuf {
    if let Some(path) = explicit
        && !path.as_os_str().is_empty()
    {
        return path.to_path_buf();
    }
    if let Some(path) = std::env::var_os("FFMPEG_PATH")
        && !path.is_empty()
    {
        return PathBuf::from(path);
    }
    PathBuf::from("ffmpeg")
}

/// Validate a caller-supplied audio source or destination path against control characters,
/// leading option dashes, and `..` traversal segments.
pub fn sanitize_audio_path(path: &Path) -> Result<&Path, Error> {
    let Some(text) = path.to_str() else {
        return Err(Error::UnsafePath);
    };
    if text.is_empty()
        || text.starts_with('-')
        || text.chars().any(char::is_control)
        || text.split(['/', '\\']).any(|segment| segment == "..")
    {
        return Err(Error::UnsafePath);
    }
    Ok(path)
}

/// Validate a mixer channel ID used inside FFmpeg filter-graph labels (`[A-Za-z0-9_-]{1,64}`).
pub fn assert_safe_channel_id(id: &str) -> Result<&str, Error> {
    if (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
    {
        Ok(id)
    } else {
        Err(Error::InvalidSession)
    }
}

/// Build the complete FFmpeg argv and filter graph for an offline mixdown without spawning FFmpeg.
pub fn build_ffmpeg_args(
    session: &Session,
    options: &Options,
    output_path: &Path,
) -> Result<FfmpegCommand, Error> {
    let (args, filter_graph, output_stream_label) = graph::command(session, options, output_path)?;
    Ok(FfmpegCommand {
        args,
        filter_graph,
        output_stream_label,
    })
}

pub struct Mixdown {
    ffmpeg: PathBuf,
    media: PathBuf,
    output: PathBuf,
    timeout: Duration,
}

impl Mixdown {
    pub async fn new(
        ffmpeg: PathBuf,
        media: &Path,
        output: &Path,
        timeout: Duration,
    ) -> Result<Self, Error> {
        if ffmpeg.as_os_str().is_empty() || timeout.is_zero() {
            return Err(Error::InvalidSession);
        }
        let media = directory(media).await?;
        let output = directory(output).await?;
        Ok(Self {
            ffmpeg,
            media,
            output,
            timeout,
        })
    }

    /// Construct a renderer resolving the FFmpeg executable from `FFMPEG_PATH` or `PATH`.
    pub async fn from_env(media: &Path, output: &Path, timeout: Duration) -> Result<Self, Error> {
        Self::new(resolve_ffmpeg_path(None), media, output, timeout).await
    }

    pub async fn render(
        &self,
        session: &Session,
        options: &Options,
        file_name: &Path,
        cancellation: &CancellationToken,
    ) -> Result<PathBuf, Error> {
        if cancellation.is_cancelled() {
            return Err(Error::Cancelled);
        }
        if !safe_relative(file_name)
            || file_name.components().count() != 1
            || file_name.extension().and_then(|value| value.to_str())
                != Some(options.format.extension())
        {
            return Err(Error::UnsafePath);
        }
        let target = self.output.join(file_name);
        if tokio::fs::symlink_metadata(&target).await.is_ok() {
            return Err(Error::OutputExists);
        }
        let plan = graph::plan(session, options)?;
        let mut sources = Vec::new();
        for path in &plan.sources {
            sources.push(self.source(path).await?);
        }
        let staging = tempfile::Builder::new()
            .prefix(".rust-audio-")
            .tempfile_in(&self.output)
            .map_err(|_| Error::RenderFailed)?;
        let mut args: Vec<OsString> = ["-nostdin", "-y", "-hide_banner", "-loglevel", "error"]
            .map(Into::into)
            .to_vec();
        for source in sources {
            args.extend([
                "-protocol_whitelist".into(),
                "file".into(),
                "-format_whitelist".into(),
                "wav,mp3,flac,ogg,aac,aiff".into(),
                "-i".into(),
                source.into_os_string(),
            ]);
        }
        args.extend(plan.arguments(session, options));
        args.push(staging.path().as_os_str().to_owned());
        let mut command = Command::new(&self.ffmpeg);
        command
            .args(args)
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let result = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(Error::Cancelled),
            result = tokio::time::timeout(self.timeout, command.status()) => result,
        }
        .map_err(|_| Error::TimedOut)?
        .map_err(|_| Error::ToolUnavailable)?;
        if !result.success()
            || !staging
                .as_file()
                .metadata()
                .is_ok_and(|meta| meta.len() > 0)
        {
            return Err(Error::RenderFailed);
        }
        if cancellation.is_cancelled() {
            return Err(Error::Cancelled);
        }
        staging.persist_noclobber(&target).map_err(|error| {
            if error.error.kind() == std::io::ErrorKind::AlreadyExists {
                Error::OutputExists
            } else {
                Error::RenderFailed
            }
        })?;
        Ok(target)
    }

    async fn source(&self, path: &Path) -> Result<PathBuf, Error> {
        if (!safe_relative(path) && !path.is_absolute())
            || path
                .to_str()
                .is_none_or(|path| path.chars().any(char::is_control))
            || path.components().any(|part| part == Component::ParentDir)
        {
            return Err(Error::UnsafePath);
        }
        let source = tokio::fs::canonicalize(self.media.join(path))
            .await
            .map_err(|_| Error::UnsafePath)?;
        if !source.starts_with(&self.media)
            || !tokio::fs::metadata(&source)
                .await
                .is_ok_and(|meta| meta.is_file())
        {
            return Err(Error::UnsafePath);
        }
        Ok(source)
    }
}

async fn directory(path: &Path) -> Result<PathBuf, Error> {
    let path = tokio::fs::canonicalize(path)
        .await
        .map_err(|_| Error::UnsafePath)?;
    if tokio::fs::metadata(&path)
        .await
        .is_ok_and(|metadata| metadata.is_dir())
    {
        Ok(path)
    } else {
        Err(Error::UnsafePath)
    }
}

fn safe_relative(path: &Path) -> bool {
    !path.as_os_str().is_empty()
        && path.components().all(|component| match component {
            Component::Normal(value) => value.to_str().is_some_and(|value| {
                !value.starts_with('-') && !value.chars().any(char::is_control)
            }),
            _ => false,
        })
}
