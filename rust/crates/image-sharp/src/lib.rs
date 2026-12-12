//! Sharp-compatible image transformations through a bounded native image process.

use std::{
    io,
    num::NonZeroU32,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::{
    http::{HttpError, ServiceError},
    image::{Crop, Fit, Format, ImageProvider, Metadata, Optimize, Resize, Rotate},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Semaphore,
    time::timeout,
};

const MAX_INPUT: usize = 32 * 1024 * 1024;
const MAX_OUTPUT: usize = 64 * 1024 * 1024;
const MAX_DIMENSION: u32 = 16_384;
const MAX_PIXELS: u64 = 25_000_000;
const PROCESS_DEADLINE: Duration = Duration::from_secs(30);

#[derive(Clone, Debug)]
pub struct Config {
    pub jpeg_quality: u8,
    pub webp_quality: u8,
    pub avif_quality: u8,
    pub png_compression: u8,
    pub strip_metadata: bool,
    pub progressive: bool,
    pub max_pixels: u64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            jpeg_quality: 80,
            webp_quality: 80,
            avif_quality: 50,
            png_compression: 6,
            strip_metadata: true,
            progressive: false,
            max_pixels: MAX_PIXELS,
        }
    }
}

pub struct NativeSharp {
    config: Config,
    executable: PathBuf,
    slots: Arc<Semaphore>,
}

impl Default for NativeSharp {
    fn default() -> Self {
        Self {
            config: Config::default(),
            executable: "magick".into(),
            slots: Arc::new(Semaphore::new(2)),
        }
    }
}

impl NativeSharp {
    pub fn new(config: Config) -> Result<Self, ServiceError> {
        for value in [
            config.jpeg_quality,
            config.webp_quality,
            config.avif_quality,
        ] {
            quality(value)?;
        }
        if config.png_compression > 9 || config.max_pixels == 0 || config.max_pixels > MAX_PIXELS {
            return Err(invalid());
        }
        Ok(Self {
            config,
            ..Self::default()
        })
    }

    pub fn with_executable(mut self, executable: PathBuf) -> Result<Self, ServiceError> {
        if !executable.is_absolute() {
            return Err(invalid());
        }
        self.executable = executable;
        Ok(self)
    }

    async fn inspect(&self, input: &[u8], format: Format) -> Result<Metadata, ServiceError> {
        let coding = format!("{}:-[0]", format.as_str());
        let arguments = [
            "-ping",
            "-format",
            "%w|%h|%[channels]|%x|%U|%[orientation]",
            &coding,
        ];
        let output = self.run(input, arguments, 4096, true).await?;
        let fields = std::str::from_utf8(&output)
            .map_err(|_| HttpError::InvalidResponse)?
            .trim()
            .split('|')
            .collect::<Vec<_>>();
        let [width, height, channels, density, unit, orientation] = fields.as_slice() else {
            return Err(HttpError::InvalidResponse.into());
        };
        let width = width
            .trim()
            .parse()
            .map_err(|_| HttpError::InvalidResponse)?;
        let height = height
            .trim()
            .parse()
            .map_err(|_| HttpError::InvalidResponse)?;
        self.check_size(width, height)?;
        let (channel_name, count) = channels
            .trim()
            .rsplit_once(' ')
            .unwrap_or((channels.trim(), ""));
        let channel_lower = channel_name.trim_end().to_ascii_lowercase();
        let channels =
            count
                .trim_end_matches(".0")
                .parse::<u8>()
                .ok()
                .or(match channel_lower.as_str() {
                    "gray" | "grey" => Some(1),
                    "graya" | "greya" => Some(2),
                    "rgb" | "srgb" => Some(3),
                    "rgba" | "srgba" | "cmyk" => Some(4),
                    "cmyka" => Some(5),
                    _ => None,
                });
        let density = density
            .split_whitespace()
            .next()
            .and_then(|token| token.parse::<f64>().ok())
            .filter(|value| value.is_finite() && *value > 0.0)
            .and_then(|value| {
                match unit.trim() {
                    "PixelsPerInch" => Some(value),
                    "PixelsPerCentimeter" => Some(value * 2.54),
                    _ => None,
                }
                .map(|value| value.round() as u32)
            });
        let orientation = match orientation.trim() {
            "TopLeft" => Some(1),
            "TopRight" => Some(2),
            "BottomRight" => Some(3),
            "BottomLeft" => Some(4),
            "LeftTop" => Some(5),
            "RightTop" => Some(6),
            "RightBottom" => Some(7),
            "LeftBottom" => Some(8),
            _ => None,
        };
        Ok(Metadata {
            width,
            height,
            channels,
            density,
            orientation,
            has_alpha: channel_lower.ends_with('a'),
            size: input.len(),
            format: format.as_str().into(),
        })
    }

    fn check_size(&self, width: u32, height: u32) -> Result<(), ServiceError> {
        if width == 0
            || height == 0
            || width > MAX_DIMENSION
            || height > MAX_DIMENSION
            || u64::from(width) * u64::from(height) > self.config.max_pixels
        {
            return Err(invalid());
        }
        Ok(())
    }

    async fn resize_image(
        &self,
        input: &[u8],
        options: Resize,
        orient: bool,
    ) -> Result<Vec<u8>, ServiceError> {
        let format = input_format(input)?;
        let image = self.inspect(input, format).await?;
        let (image_width, image_height) = if orient && matches!(image.orientation, Some(5..=8)) {
            (image.height, image.width)
        } else {
            (image.width, image.height)
        };
        let (mut args, width, height) =
            resize_args(image_width, image_height, options, self.config.max_pixels)?;
        self.check_size(width, height)?;
        if orient {
            args.insert(0, "-auto-orient".into());
        }
        self.transform(
            input,
            format,
            args,
            Output {
                strip: !orient || self.config.strip_metadata,
                ..Output::default()
            },
        )
        .await
    }

    async fn transform(
        &self,
        input: &[u8],
        input_format: Format,
        operations: Vec<String>,
        output: Output,
    ) -> Result<Vec<u8>, ServiceError> {
        let (requested, strip) = (output.format.unwrap_or(input_format), output.strip);
        let avif_quality = if requested == Format::Avif {
            Some(quality(output.quality.unwrap_or(self.config.avif_quality))?)
        } else {
            None
        };
        let format = if requested == Format::Avif {
            Format::Png
        } else {
            requested
        };
        let mut args = vec![format!("{}:-[0]", input_format.as_str())];
        args.extend(operations);
        if strip {
            args.extend(["-strip".into(), "-orient".into(), "Undefined".into()]);
        }
        if avif_quality.is_none()
            && matches!(format, Format::Jpeg | Format::Png)
            && output.progressive.unwrap_or(self.config.progressive)
        {
            args.extend(["-interlace".into(), "Plane".into()]);
        }
        match format {
            Format::Jpeg | Format::Webp | Format::Avif | Format::Tiff => {
                let default = match format {
                    Format::Webp => self.config.webp_quality,
                    Format::Avif => self.config.avif_quality,
                    _ => self.config.jpeg_quality,
                };
                let precision = quality(output.quality.unwrap_or(default))?;
                args.extend(["-quality".into(), precision.to_string()]);
                if format == Format::Jpeg {
                    args.extend([
                        "-background".into(),
                        "black".into(),
                        "-alpha".into(),
                        "remove".into(),
                    ]);
                }
            }
            Format::Png => {
                let level = if avif_quality.is_some() {
                    1
                } else {
                    self.config.png_compression
                };
                args.extend(["-define".into(), format!("png:compression-level={level}")]);
            }
            Format::Gif => {}
        }
        args.push(format!("{}:-", format.as_str()));
        let bytes = self.run(input, args, MAX_OUTPUT, false).await?;
        if let Some(precision) = avif_quality {
            self.encode_avif(bytes, precision).await
        } else {
            Ok(bytes)
        }
    }

    async fn encode_avif(&self, png: Vec<u8>, quality: u8) -> Result<Vec<u8>, ServiceError> {
        let permit = self
            .slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| HttpError::Unavailable)?;
        timeout(
            PROCESS_DEADLINE,
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                let image = image::load_from_memory_with_format(&png, image::ImageFormat::Png)
                    .map_err(|_| HttpError::InvalidResponse)?
                    .into_rgba8();
                let pixels = image
                    .pixels()
                    .map(|pixel| ravif::RGBA8::new(pixel[0], pixel[1], pixel[2], pixel[3]))
                    .collect::<Vec<_>>();
                let encoded = ravif::Encoder::new()
                    .with_speed(8)
                    .with_quality(f32::from(quality))
                    .encode_rgba(ravif::Img::new(
                        &pixels,
                        image.width() as usize,
                        image.height() as usize,
                    ))
                    .map_err(|_| HttpError::InvalidResponse)?
                    .avif_file;
                if encoded.len() > MAX_OUTPUT {
                    return Err(HttpError::InvalidResponse.into());
                }
                Ok(encoded)
            }),
        )
        .await
        .map_err(|_| HttpError::TimedOut)?
        .map_err(|_| HttpError::Unavailable)?
    }

    async fn run<S: AsRef<std::ffi::OsStr>>(
        &self,
        input: &[u8],
        args: impl IntoIterator<Item = S>,
        limit: usize,
        identify: bool,
    ) -> Result<Vec<u8>, ServiceError> {
        let _permit = self
            .slots
            .acquire()
            .await
            .map_err(|_| HttpError::Unavailable)?;
        let scratch = tempfile::tempdir().map_err(|_| HttpError::Unavailable)?;
        let mut process = secure_command(&self.executable, identify);
        process
            .current_dir(scratch.path())
            .env("MAGICK_TEMPORARY_PATH", scratch.path())
            .args(args);
        timeout(PROCESS_DEADLINE, async {
            let mut child = process.spawn().map_err(|_| HttpError::Unavailable)?;
            let mut stdin = child.stdin.take().ok_or(HttpError::Unavailable)?;
            let stdout = child.stdout.take().ok_or(HttpError::Unavailable)?;
            let mut output = Vec::new();
            let write = async move {
                let sent = async {
                    stdin.write_all(input).await?;
                    stdin.shutdown().await
                }
                .await;
                match sent {
                    Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(()),
                    result => result,
                }
            };
            let read = async {
                stdout
                    .take((limit as u64) + 1)
                    .read_to_end(&mut output)
                    .await?;
                if output.len() > limit {
                    return Err(io::Error::other("native image output exceeded limit"));
                }
                Ok(())
            };
            tokio::try_join!(write, read).map_err(|_| HttpError::InvalidResponse)?;
            if !child
                .wait()
                .await
                .map_err(|_| HttpError::Unavailable)?
                .success()
            {
                return Err(invalid());
            }
            Ok(output)
        })
        .await
        .map_err(|_| HttpError::TimedOut)?
    }

    async fn modify(&self, input: &[u8], operations: Vec<String>) -> Result<Vec<u8>, ServiceError> {
        let format = input_format(input)?;
        self.inspect(input, format).await?;
        self.transform(
            input,
            format,
            operations,
            Output {
                strip: true,
                ..Output::default()
            },
        )
        .await
    }
}

#[derive(Default)]
struct Output {
    format: Option<Format>,
    quality: Option<u8>,
    progressive: Option<bool>,
    strip: bool,
}

#[async_trait]
impl ImageProvider for NativeSharp {
    async fn resize(&self, input: &[u8], options: Resize) -> Result<Vec<u8>, ServiceError> {
        self.resize_image(input, options, true).await
    }

    async fn crop(&self, input: &[u8], options: Crop) -> Result<Vec<u8>, ServiceError> {
        let format = input_format(input)?;
        let source = self.inspect(input, format).await?;
        if options.left.saturating_add(options.width.get()) > source.width
            || options.top.saturating_add(options.height.get()) > source.height
        {
            return Err(invalid());
        }
        let area = format!(
            "{}x{}+{}+{}",
            options.width, options.height, options.left, options.top
        );
        self.transform(
            input,
            format,
            vec!["-crop".into(), area, "+repage".into()],
            Output {
                strip: true,
                ..Output::default()
            },
        )
        .await
    }

    async fn convert(
        &self,
        input: &[u8],
        format: Format,
        quality: Option<u8>,
    ) -> Result<Vec<u8>, ServiceError> {
        let input_format = input_format(input)?;
        self.inspect(input, input_format).await?;
        self.transform(
            input,
            input_format,
            Vec::new(),
            Output {
                format: Some(format),
                quality,
                strip: true,
                ..Output::default()
            },
        )
        .await
    }

    async fn thumbnail(&self, input: &[u8], size: NonZeroU32) -> Result<Vec<u8>, ServiceError> {
        // The thumbnail operation crops encoded pixels and always drops metadata.
        self.resize_image(
            input,
            Resize {
                width: Some(size),
                height: Some(size),
                fit: Some(Fit::Cover),
                ..Resize::default()
            },
            false,
        )
        .await
    }

    async fn optimize(
        &self,
        input: &[u8],
        options: Option<Optimize>,
    ) -> Result<Vec<u8>, ServiceError> {
        let input_format = input_format(input)?;
        self.inspect(input, input_format).await?;
        let options = options.unwrap_or_default();
        self.transform(
            input,
            input_format,
            vec!["-auto-orient".into()],
            Output {
                format: options.format,
                quality: options.quality,
                progressive: options.progressive,
                strip: options.strip_metadata.unwrap_or(self.config.strip_metadata),
            },
        )
        .await
    }

    async fn metadata(&self, input: &[u8]) -> Result<Metadata, ServiceError> {
        self.inspect(input, input_format(input)?).await
    }

    async fn rotate(&self, input: &[u8], options: Rotate) -> Result<Vec<u8>, ServiceError> {
        if !options.angle.is_finite() {
            return Err(invalid());
        }
        let background = color(options.background.as_deref().unwrap_or("black"))?;
        let angle = options.angle.rem_euclid(360.0).to_string();
        self.modify(
            input,
            vec!["-background".into(), background, "-rotate".into(), angle],
        )
        .await
    }

    async fn flip(&self, input: &[u8]) -> Result<Vec<u8>, ServiceError> {
        self.modify(input, vec!["-flip".into()]).await
    }

    async fn flop(&self, input: &[u8]) -> Result<Vec<u8>, ServiceError> {
        self.modify(input, vec!["-flop".into()]).await
    }
}

fn resize_args(
    width: u32,
    height: u32,
    options: Resize,
    max_pixels: u64,
) -> Result<(Vec<String>, u32, u32), ServiceError> {
    let keep = options.without_enlargement.unwrap_or_default();
    let (w, h) = (
        options.width.map(NonZeroU32::get),
        options.height.map(NonZeroU32::get),
    );
    if w.is_some_and(|value| value > MAX_DIMENSION) || h.is_some_and(|value| value > MAX_DIMENSION)
    {
        return Err(invalid());
    }
    let fit = options.fit.unwrap_or_default();
    let (resized, output) = match (w, h, fit) {
        (None, None, _) => return Ok((Vec::new(), width, height)),
        (Some(w), Some(h), Fit::Fill) => {
            let size = if keep {
                (w.min(width), h.min(height))
            } else {
                (w, h)
            };
            (size, size)
        }
        (Some(w), Some(h), fit) => {
            let x = f64::from(w) / f64::from(width);
            let y = f64::from(h) / f64::from(height);
            let factor = if matches!(fit, Fit::Cover | Fit::Outside) {
                x.max(y)
            } else {
                x.min(y)
            };
            let size = scaled(width, height, factor, keep);
            let target = match fit {
                Fit::Cover => (w.min(size.0), h.min(size.1)),
                Fit::Contain => {
                    if keep && factor > 1.0 {
                        size
                    } else {
                        (w, h)
                    }
                }
                _ => size,
            };
            (size, target)
        }
        (Some(w), None, _) => {
            let size = scaled(width, height, f64::from(w) / f64::from(width), keep);
            (size, size)
        }
        (None, Some(h), _) => {
            let size = scaled(width, height, f64::from(h) / f64::from(height), keep);
            (size, size)
        }
    };
    if resized.0 > MAX_DIMENSION
        || resized.1 > MAX_DIMENSION
        || u64::from(resized.0) * u64::from(resized.1) > max_pixels
    {
        return Err(invalid());
    }
    let mut args = vec!["-resize".into(), format!("{}x{}!", resized.0, resized.1)];
    if output != resized {
        let background = color(options.background.as_deref().unwrap_or("black"))?;
        args.extend([
            "-background".into(),
            background,
            "-gravity".into(),
            "center".into(),
            "-extent".into(),
            format!("{}x{}", output.0, output.1),
        ]);
    }
    Ok((args, output.0, output.1))
}

fn scaled(width: u32, height: u32, factor: f64, keep: bool) -> (u32, u32) {
    let factor = if keep { factor.min(1.0) } else { factor };
    let scale = |pixels| (f64::from(pixels) * factor).round().max(1.0) as u32;
    (scale(width), scale(height))
}

fn color(color: &str) -> Result<String, ServiceError> {
    let color = color.trim();
    if color.is_empty()
        || color.len() > 64
        || !color.as_bytes()[0].is_ascii_alphabetic() && !color.starts_with('#')
        || !color.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'#' | b'(' | b')' | b'.' | b',' | b'%' | b' ')
        })
    {
        return Err(invalid());
    }
    Ok(color.to_owned())
}

fn input_format(input: &[u8]) -> Result<Format, ServiceError> {
    if input.is_empty() || input.len() > MAX_INPUT {
        return Err(invalid());
    }
    use image::ImageFormat;
    match image::guess_format(input) {
        Ok(ImageFormat::Jpeg) => Ok(Format::Jpeg),
        Ok(ImageFormat::Png) => Ok(Format::Png),
        Ok(ImageFormat::WebP) => Ok(Format::Webp),
        Ok(ImageFormat::Avif) => Ok(Format::Avif),
        Ok(ImageFormat::Gif) => Ok(Format::Gif),
        Ok(ImageFormat::Tiff) => Ok(Format::Tiff),
        _ => Err(ServiceError::refused(
            415,
            Some("image.error.unsupportedFormat"),
        )),
    }
}

fn secure_command(program: &Path, identify: bool) -> Command {
    let mut command = Command::new(program);
    command
        .env_clear()
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(path) = std::env::var_os("PATH") {
        command.env("PATH", path);
    }
    if identify {
        command.arg("identify");
    }
    command.args([
        "-limit", "thread", "2", "-limit", "width", "16KP", "-limit", "height", "16KP", "-limit",
        "memory", "192MiB", "-limit", "map", "0", "-limit", "disk", "0",
    ]);
    command
}

fn invalid() -> ServiceError {
    ServiceError::refused(400, Some("image.error.invalidInput"))
}

fn quality(value: u8) -> Result<u8, ServiceError> {
    if !(1..=100).contains(&value) {
        return Err(invalid());
    }
    Ok(value)
}
