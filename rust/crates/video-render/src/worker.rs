use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    sync::watch,
};
use tokio_util::sync::CancellationToken;

use crate::{Error, Message, build_ffmpeg_args, validate_path};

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

    pub async fn render(
        &self,
        message: &Message,
        cancellation: &CancellationToken,
    ) -> Result<PathBuf, Error> {
        self.render_with_progress(message, cancellation, None).await
    }

    pub(crate) async fn render_with_progress(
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
            if clip.source.contains(':') {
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
                        if let Some(seconds) = line
                            .strip_prefix("out_time_us=")
                            .and_then(|value| value.parse::<u64>().ok())
                        {
                            let ratio = (seconds as f64 / 1_000_000.0 / duration).min(1.0);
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
