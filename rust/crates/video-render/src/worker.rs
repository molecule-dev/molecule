use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use async_trait::async_trait;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    sync::watch,
};
use tokio_util::sync::CancellationToken;

use crate::{Error, Message, build_ffmpeg_args, validate_path, web::has_url_scheme};

/// Default per-render deadline matching `@molecule/api-video-render` (`600_000ms`).
pub const DEFAULT_RENDER_TIMEOUT: Duration = Duration::from_secs(600);

/// Injectable video rendering backend seam (real FFmpeg via [`LocalRenderer`] or test doubles).
#[async_trait]
pub trait VideoRenderer: Send + Sync {
    async fn render_with_progress(
        &self,
        message: &Message,
        cancellation: &CancellationToken,
        progress: Option<&watch::Sender<f64>>,
    ) -> Result<PathBuf, Error>;
}

/// Resolves the FFmpeg binary path: explicit override -> `FFMPEG_PATH` env var -> `ffmpeg` on `$PATH`.
pub fn resolve_ffmpeg_binary(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = explicit
        && !path.as_os_str().is_empty()
    {
        return if path.is_absolute() {
            Some(path.to_path_buf())
        } else {
            find_in_path(path)
        };
    }
    if let Ok(from_env) = std::env::var("FFMPEG_PATH")
        && !from_env.is_empty()
    {
        let path = PathBuf::from(from_env);
        return if path.is_absolute() {
            Some(path)
        } else {
            find_in_path(&path)
        };
    }
    find_in_path(Path::new("ffmpeg"))
}

fn find_in_path(binary: &Path) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(binary);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Parses the latest FFmpeg `time=HH:MM:SS(.frac)` timestamp from a stderr chunk into seconds.
pub fn parse_ffmpeg_progress_seconds(chunk: &str) -> Option<f64> {
    let mut last: Option<f64> = None;
    for (idx, _) in chunk.match_indices("time=") {
        let rest = &chunk[idx + 5..];
        let bytes = rest.as_bytes();
        let mut pos = 0;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        if pos == 0 || bytes.get(pos) != Some(&b':') {
            continue;
        }
        let hours: f64 = rest[..pos].parse().ok()?;
        pos += 1;
        let min_end = pos + 2;
        if bytes
            .get(pos..min_end)
            .is_none_or(|s| !s.iter().all(u8::is_ascii_digit))
            || bytes.get(min_end) != Some(&b':')
        {
            continue;
        }
        let minutes: f64 = rest[pos..min_end].parse().ok()?;
        pos = min_end + 1;
        let sec_int_end = pos + 2;
        if bytes
            .get(pos..sec_int_end)
            .is_none_or(|s| !s.iter().all(u8::is_ascii_digit))
        {
            continue;
        }
        let mut sec_end = sec_int_end;
        if bytes.get(sec_end) == Some(&b'.') {
            let frac_start = sec_end + 1;
            let mut frac_end = frac_start;
            while frac_end < bytes.len() && bytes[frac_end].is_ascii_digit() {
                frac_end += 1;
            }
            if frac_end > frac_start {
                sec_end = frac_end;
            }
        }
        let seconds: f64 = rest[pos..sec_end].parse().ok()?;
        let total = hours * 3600.0 + minutes * 60.0 + seconds;
        if total.is_finite() {
            last = Some(total);
        }
    }
    last
}

/// Runs FFmpeg with local inputs restricted to a configured media directory.
pub struct LocalRenderer {
    executable: PathBuf,
    media: PathBuf,
    output: PathBuf,
    deadline: Duration,
}

impl LocalRenderer {
    pub async fn new(
        executable: PathBuf,
        media: &Path,
        output: &Path,
        deadline: Duration,
    ) -> Result<Self, Error> {
        if !executable.is_absolute() || deadline.is_zero() {
            return Err(Error::ToolUnavailable);
        }
        Ok(Self {
            executable,
            media: directory(media).await?,
            output: directory(output).await?,
            deadline,
        })
    }

    /// Creates a renderer using `FFMPEG_PATH` or `ffmpeg` resolved from `$PATH`.
    pub async fn from_env(media: &Path, output: &Path, deadline: Duration) -> Result<Self, Error> {
        let executable = resolve_ffmpeg_binary(None).ok_or(Error::ToolUnavailable)?;
        Self::new(executable, media, output, deadline).await
    }

    pub fn executable(&self) -> &Path {
        &self.executable
    }

    pub async fn render(
        &self,
        message: &Message,
        cancellation: &CancellationToken,
    ) -> Result<PathBuf, Error> {
        <Self as VideoRenderer>::render_with_progress(self, message, cancellation, None).await
    }
}

#[async_trait]
impl VideoRenderer for LocalRenderer {
    async fn render_with_progress(
        &self,
        message: &Message,
        cancellation: &CancellationToken,
        progress: Option<&watch::Sender<f64>>,
    ) -> Result<PathBuf, Error> {
        if cancellation.is_cancelled() {
            return Err(Error::Cancelled);
        }
        if message.options.allow_remote_sources {
            return Err(Error::UnsafePath);
        }
        let output = Path::new(&message.options.output_path);
        validate_path(&message.options.output_path)?;
        let file = if output.is_absolute() {
            output
                .strip_prefix(&self.output)
                .map_err(|_| Error::UnsafePath)?
        } else {
            output
        };
        if file.components().count() != 1
            || file.extension().and_then(|ext| ext.to_str())
                != Some(message.options.format.as_str())
        {
            return Err(Error::UnsafePath);
        }
        let output = self.output.join(file);
        if tokio::fs::symlink_metadata(&output).await.is_ok() {
            return Err(Error::OutputExists);
        }
        let mut bounded = message.clone();
        for clip in bounded
            .timeline
            .tracks
            .iter_mut()
            .flat_map(|track| &mut track.clips)
        {
            validate_path(&clip.source)?;
            if has_url_scheme(&clip.source) {
                return Err(Error::UnsafePath);
            }
            let input = tokio::fs::canonicalize(self.media.join(&clip.source))
                .await
                .map_err(|_| Error::UnsafePath)?;
            if !input.starts_with(&self.media)
                || !tokio::fs::metadata(&input)
                    .await
                    .is_ok_and(|meta| meta.is_file())
            {
                return Err(Error::UnsafePath);
            }
            clip.source = input.to_str().ok_or(Error::UnsafePath)?.to_owned();
        }
        let mut args = build_ffmpeg_args(&bounded)?;
        let staged = tempfile::Builder::new()
            .prefix(".rust-video-")
            .tempfile_in(&self.output)
            .map_err(|_| Error::BadOutput)?;
        args.pop();
        let mut command = Command::new(&self.executable);
        command
            .env_clear()
            .args(["-hide_banner", "-loglevel", "error"])
            .args(args.iter().flat_map(|arg| {
                if arg == "-i" {
                    vec![
                        "-format_whitelist",
                        "mov,matroska,webm,avi,mpeg,mp3,wav,flac,ogg,aac",
                        "-i",
                    ]
                } else {
                    vec![arg.as_str()]
                }
            }))
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if progress.is_some() {
            command
                .args(["-progress", "pipe:1", "-nostats"])
                .stdout(Stdio::piped());
        }
        command.arg(staged.path());
        let duration = if message.timeline.duration > 0.0 {
            message.timeline.duration
        } else {
            1.0
        };
        let run = async {
            let mut child = command.spawn()?;
            let stdout = child.stdout.take();
            let read = async {
                if let (Some(output), Some(progress)) = (stdout, progress) {
                    let mut lines = BufReader::new(output).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let parsed = line
                            .strip_prefix("out_time_us=")
                            .and_then(|value| value.parse::<u64>().ok())
                            .map(|micros| micros as f64 / 1_000_000.0)
                            .or_else(|| parse_ffmpeg_progress_seconds(&line));
                        if let Some(seconds) = parsed {
                            let ratio = (seconds / duration).min(1.0);
                            progress.send_if_modified(|last| {
                                if ratio > *last {
                                    *last = ratio;
                                    true
                                } else {
                                    false
                                }
                            });
                        }
                    }
                }
            };
            let (exit, ()) = tokio::join!(child.wait(), read);
            exit
        };
        let status = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(Error::Cancelled),
            result = tokio::time::timeout(self.deadline, run) => result,
        }
        .map_err(|_| Error::TimedOut)?
        .map_err(|_| Error::ToolUnavailable)?;
        if !status.success() || !staged.as_file().metadata().is_ok_and(|meta| meta.len() > 0) {
            return Err(Error::BadOutput);
        }
        if cancellation.is_cancelled() {
            return Err(Error::Cancelled);
        }
        staged.persist_noclobber(&output).map_err(|error| {
            if error.error.kind() == std::io::ErrorKind::AlreadyExists {
                Error::OutputExists
            } else {
                Error::BadOutput
            }
        })?;
        Ok(output)
    }
}

pub(crate) async fn directory(path: &Path) -> Result<PathBuf, Error> {
    let dir = tokio::fs::canonicalize(path)
        .await
        .map_err(|_| Error::UnsafePath)?;
    if !tokio::fs::metadata(&dir)
        .await
        .is_ok_and(|meta| meta.is_dir())
    {
        return Err(Error::UnsafePath);
    }
    Ok(dir)
}
