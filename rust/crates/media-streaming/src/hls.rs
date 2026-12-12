//! Local FFmpeg HLS provider and in-process playlist rendering.

mod playlist;

use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    io::ErrorKind,
    path::{Path, PathBuf},
    process::Stdio,
    sync::RwLock,
    time::Duration,
};

use async_trait::async_trait;
use tokio::{fs, process::Command, sync::Semaphore, time::timeout};
use uuid::Uuid;

use crate::{
    MediaError, MediaInput, StreamManifest, StreamOptions, StreamProtocol, StreamSegment,
    StreamingProvider, TranscodeProfile, TranscodeResult, TranscodeVariant,
};

pub use playlist::{PlaylistOptions, PlaylistType, master_playlist, media_playlist};

pub struct HlsConfig {
    pub ffmpeg_path: PathBuf,
    pub output_base_path: PathBuf,
    pub segment_duration: f64,
    pub hls_version: u32,
    pub processing_timeout: Duration,
}

impl Default for HlsConfig {
    fn default() -> Self {
        Self {
            ffmpeg_path: "ffmpeg".into(),
            output_base_path: std::env::temp_dir(),
            segment_duration: 6.0,
            hls_version: 3,
            processing_timeout: Duration::from_secs(120),
        }
    }
}

pub struct HlsProvider {
    config: HlsConfig,
    overrides: RwLock<HashMap<String, PathBuf>>,
    workers: Semaphore,
}

impl HlsProvider {
    pub async fn new(mut config: HlsConfig) -> Result<Self, MediaError> {
        validate_duration(config.segment_duration)?;
        if config.hls_version == 0 {
            return Err(MediaError::InvalidVersion);
        }
        fs::create_dir_all(&config.output_base_path)
            .await
            .map_err(|_| MediaError::InvalidOutput)?;
        config.output_base_path = fs::canonicalize(&config.output_base_path)
            .await
            .map_err(|_| MediaError::InvalidOutput)?;
        Ok(Self {
            config,
            overrides: RwLock::new(HashMap::new()),
            workers: Semaphore::new(2),
        })
    }

    async fn output_base(&self, requested: Option<&Path>) -> Result<PathBuf, MediaError> {
        let root = &self.config.output_base_path;
        let Some(requested) = requested else {
            return Ok(root.clone());
        };
        let directory = fs::canonicalize(root.join(requested))
            .await
            .map_err(|_| MediaError::InvalidOutput)?;
        if !directory.starts_with(root)
            || !fs::metadata(&directory)
                .await
                .is_ok_and(|entry| entry.is_dir())
        {
            return Err(MediaError::InvalidOutput);
        }
        Ok(directory)
    }

    async fn run(
        &self,
        input: &Path,
        output: &Path,
        segment_duration: f64,
        encoding: &[OsString],
    ) -> Result<(), MediaError> {
        let index = output.join("index.m3u8");
        let segments = output.join("seg-%03d.ts");
        let mut command = Command::new(&self.config.ffmpeg_path);
        command
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .args(["-nostdin", "-protocol_whitelist", "file,crypto"])
            // Allow self-contained media containers and exclude playlist and concat demuxers.
            .args(["-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mpegts,mpeg,mpegvideo,avi,flv,ogg,wav,mp3,aac,flac"])
            .arg("-i")
            .arg(input)
            .args(encoding)
            .args(["-start_number", "0", "-hls_time"])
            .arg(segment_duration.to_string())
            .args(["-hls_list_size", "0", "-hls_segment_filename"])
            .arg(segments)
            .args(["-f", "hls"])
            .arg(index);
        let status = timeout(self.config.processing_timeout, command.status())
            .await
            .map_err(|_| MediaError::Timeout)?
            .map_err(|error| {
                if error.kind() == ErrorKind::NotFound {
                    MediaError::ToolUnavailable
                } else {
                    MediaError::ProcessingFailed
                }
            })?;
        if !status.success() {
            return Err(MediaError::ProcessingFailed);
        }
        Ok(())
    }
}

#[async_trait]
impl StreamingProvider for HlsProvider {
    async fn create_stream(
        &self,
        input: MediaInput<'_>,
        options: StreamOptions,
    ) -> Result<StreamManifest, MediaError> {
        let target_duration = options
            .segment_duration
            .unwrap_or(self.config.segment_duration);
        validate_duration(target_duration)?;
        let directory = self.output_base(options.output_path.as_deref()).await?;
        let _worker = self.workers.acquire().await.expect("HLS workers stay open");
        let job = JobDirectory::open(&directory).await?;
        let input_file = job.input(&input).await?;
        self.run(
            &input_file,
            &job.staging,
            target_duration,
            &["-codec".into(), "copy".into()],
        )
        .await?;
        let segments = read_segments(&job, target_duration).await?;
        job.publish(&directory, &input).await?;
        if directory != self.config.output_base_path {
            self.overrides
                .write()
                .expect("HLS path catalog lock poisoned")
                .insert(job.id.clone(), directory);
        }
        Ok(StreamManifest {
            id: job.id.clone(),
            protocol: StreamProtocol::Hls,
            manifest_uri: format!("/{}/index.m3u8", job.id),
            duration: segments.iter().map(|segment| segment.duration).sum(),
            segments,
        })
    }

    async fn transcode(
        &self,
        input: MediaInput<'_>,
        profiles: &[TranscodeProfile],
    ) -> Result<TranscodeResult, MediaError> {
        let mut seen = HashSet::new();
        for profile in profiles {
            let codec_valid = profile.codec.as_deref().is_none_or(|codec| {
                codec
                    .as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_alphanumeric)
                    && codec
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            });
            if !safe_component(&profile.name)
                || !seen.insert(&profile.name)
                || !codec_valid
                || profile.width == 0
                || profile.height == 0
                || profile.video_bitrate == 0
            {
                return Err(MediaError::InvalidProfile);
            }
        }
        let _worker = self.workers.acquire().await.expect("HLS workers stay open");
        let directory = &self.config.output_base_path;
        let job = JobDirectory::open(directory).await?;
        let input_file = job.input(&input).await?;
        let mut variants = Vec::with_capacity(profiles.len());
        for profile in profiles {
            let profile_dir = job.staging.join(&profile.name);
            fs::create_dir(&profile_dir)
                .await
                .map_err(|_| MediaError::Filesystem)?;
            self.run(
                &input_file,
                &profile_dir,
                self.config.segment_duration,
                &encoding(profile),
            )
            .await?;
            variants.push(TranscodeVariant {
                profile: profile.name.clone(),
                uri: format!("/{}/{}/index.m3u8", job.id, profile.name),
                width: profile.width,
                height: profile.height,
                bitrate: profile.video_bitrate,
            });
        }
        fs::write(job.staging.join("master.m3u8"), master_playlist(&variants)?)
            .await
            .map_err(|_| MediaError::Filesystem)?;
        job.publish(directory, &input).await?;
        Ok(TranscodeResult {
            id: job.id.clone(),
            master_manifest_uri: format!("/{}/master.m3u8", job.id),
            variants,
        })
    }

    fn generate_manifest(
        &self,
        segments: &[StreamSegment],
        options: StreamOptions,
    ) -> Result<String, MediaError> {
        media_playlist(
            segments,
            PlaylistOptions {
                version: Some(self.config.hls_version),
                target_duration: Some(
                    options
                        .segment_duration
                        .unwrap_or(self.config.segment_duration),
                ),
                ..PlaylistOptions::default()
            },
        )
    }

    async fn get_segment(&self, stream_id: &str, index: usize) -> Result<Vec<u8>, MediaError> {
        if !safe_component(stream_id) {
            return Err(MediaError::InvalidSegment);
        }
        let root = self
            .overrides
            .read()
            .expect("HLS path catalog lock poisoned")
            .get(stream_id)
            .cloned()
            .unwrap_or_else(|| self.config.output_base_path.clone());
        let requested = resolve_within_base(&root, &[stream_id, &format!("seg-{index:03}.ts")])?;
        let file = fs::canonicalize(requested).await.map_err(|error| {
            if error.kind() == ErrorKind::NotFound {
                MediaError::SegmentNotFound
            } else {
                MediaError::Filesystem
            }
        })?;
        if !file.starts_with(root.join(stream_id)) {
            return Err(MediaError::InvalidSegment);
        }
        fs::read(file).await.map_err(|_| MediaError::Filesystem)
    }
}

fn encoding(profile: &TranscodeProfile) -> Vec<OsString> {
    let codec = match profile.codec.as_deref() {
        None | Some("h264") => "libx264",
        Some(codec) => codec,
    };
    [
        "-c:v".into(),
        codec.into(),
        "-b:v".into(),
        profile.video_bitrate.to_string(),
        "-c:a".into(),
        "aac".into(),
        "-b:a".into(),
        profile.audio_bitrate.to_string(),
        "-vf".into(),
        format!("scale={}:{}", profile.width, profile.height),
    ]
    .into_iter()
    .map(Into::into)
    .collect()
}

fn validate_duration(duration: f64) -> Result<(), MediaError> {
    if !duration.is_finite() || duration <= 0.0 {
        return Err(MediaError::InvalidDuration);
    }
    Ok(())
}

/// Returns whether text can be used as a single component in media paths and manifests.
pub fn safe_component(value: &str) -> bool {
    !matches!(value, "" | "." | "..")
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// Builds a path from validated components beneath the given base.
pub fn resolve_within_base(base: &Path, components: &[&str]) -> Result<PathBuf, MediaError> {
    if !components.iter().all(|part| safe_component(part)) {
        return Err(MediaError::InvalidOutput);
    }
    Ok(components
        .iter()
        .fold(base.to_owned(), |path, part| path.join(part)))
}

struct JobDirectory {
    id: String,
    staging: PathBuf,
}

impl JobDirectory {
    async fn open(directory: &Path) -> Result<Self, MediaError> {
        let nonce = Uuid::new_v4();
        let staging = directory.join(format!(".rust-hls-stage-{nonce}"));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        builder.mode(0o700);
        builder
            .create(&staging)
            .await
            .map_err(|_| MediaError::Filesystem)?;
        Ok(Self {
            id: format!("hls-{nonce}"),
            staging,
        })
    }

    async fn input(&self, source: &MediaInput<'_>) -> Result<PathBuf, MediaError> {
        match source {
            MediaInput::File(file) => Ok(file.0.clone()),
            MediaInput::Bytes(bytes) if !bytes.is_empty() => {
                let output = self.staging.join("input.tmp");
                fs::write(&output, bytes)
                    .await
                    .map_err(|_| MediaError::Filesystem)?;
                Ok(output)
            }
            MediaInput::Bytes(_) => Err(MediaError::InvalidInput),
        }
    }

    async fn publish(&self, directory: &Path, input: &MediaInput<'_>) -> Result<(), MediaError> {
        if matches!(input, MediaInput::Bytes(_)) {
            fs::remove_file(self.staging.join("input.tmp"))
                .await
                .map_err(|_| MediaError::Filesystem)?;
        }
        fs::rename(&self.staging, directory.join(&self.id))
            .await
            .map_err(|_| MediaError::Filesystem)
    }
}

impl Drop for JobDirectory {
    fn drop(&mut self) {
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let staging = self.staging.clone();
            runtime.spawn_blocking(move || {
                let _ = std::fs::remove_dir_all(staging);
            });
        }
    }
}

async fn read_segments(
    job: &JobDirectory,
    duration: f64,
) -> Result<Vec<StreamSegment>, MediaError> {
    let mut entries = fs::read_dir(&job.staging)
        .await
        .map_err(|_| MediaError::Filesystem)?;
    let mut segments = Vec::new();
    while let Some(file) = entries
        .next_entry()
        .await
        .map_err(|_| MediaError::Filesystem)?
    {
        let name = file.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(index) = name
            .strip_prefix("seg-")
            .and_then(|name| name.strip_suffix(".ts"))
            .and_then(|number| number.parse::<usize>().ok())
        else {
            continue;
        };
        segments.push(StreamSegment {
            index,
            duration,
            uri: format!("/{}/{name}", job.id),
        });
    }
    if segments.is_empty() {
        return Err(MediaError::ProcessingFailed);
    }
    segments.sort_unstable_by_key(|segment| segment.index);
    Ok(segments)
}
