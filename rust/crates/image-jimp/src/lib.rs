//! Native image operations with the Jimp provider's codec and resize semantics.

use std::{io::Cursor, num::NonZeroU32, sync::Arc};

use async_trait::async_trait;
use image::{
    DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits, RgbaImage,
    codecs::jpeg::JpegEncoder, imageops::FilterType,
};
use molecule_api::{
    http::{HttpError, ServiceError},
    image::{Crop, Format, ImageProvider, Metadata, Optimize, Resize, Rotate},
};
use tokio::sync::Semaphore;

const MAX_INPUT_BYTES: usize = 32 * 1024 * 1024;
const MAX_DIMENSION: u32 = 16_384;
const MAX_PIXELS: u64 = 25_000_000;

pub const SUPPORTED_FORMATS: &[Format] = &[Format::Jpeg, Format::Png, Format::Gif, Format::Tiff];

pub const fn get_supported_formats() -> &'static [Format] {
    SUPPORTED_FORMATS
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Config {
    pub default_jpeg_quality: u8,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            default_jpeg_quality: 80,
        }
    }
}

#[derive(Debug)]
pub struct NativeImage {
    slots: Arc<Semaphore>,
    default_jpeg_quality: u8,
}

impl Default for NativeImage {
    fn default() -> Self {
        Self {
            slots: Arc::new(Semaphore::new(2)),
            default_jpeg_quality: Config::default().default_jpeg_quality,
        }
    }
}

impl NativeImage {
    pub fn new(default_jpeg_quality: u8) -> Result<Self, ServiceError> {
        Self::with_config(Config {
            default_jpeg_quality,
        })
    }

    pub fn with_config(config: Config) -> Result<Self, ServiceError> {
        let default_jpeg_quality = quality(config.default_jpeg_quality)?;
        Ok(Self {
            default_jpeg_quality,
            ..Self::default()
        })
    }

    async fn decode_using<T: Send + 'static>(
        &self,
        input: &[u8],
        operation: impl FnOnce(DynamicImage, ImageFormat, usize) -> Result<T, ServiceError>
        + Send
        + 'static,
    ) -> Result<T, ServiceError> {
        if input.is_empty() || input.len() > MAX_INPUT_BYTES {
            return Err(invalid());
        }
        let permit = self
            .slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| HttpError::Unavailable)?;
        let bytes = input.to_vec();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let (image, format) = decode(&bytes)?;
            operation(image, format, bytes.len())
        })
        .await
        .map_err(|_| HttpError::Unavailable)?
    }

    async fn transform(
        &self,
        input: &[u8],
        output: Option<ImageFormat>,
        quality: Option<u8>,
        operation: impl FnOnce(DynamicImage) -> Result<DynamicImage, ServiceError> + Send + 'static,
    ) -> Result<Vec<u8>, ServiceError> {
        let quality = quality
            .map(self::quality)
            .transpose()?
            .unwrap_or(self.default_jpeg_quality);
        self.decode_using(input, move |image, format, _| {
            encode(operation(image)?, output.unwrap_or(format), quality)
        })
        .await
    }
}

#[async_trait]
impl ImageProvider for NativeImage {
    async fn resize(&self, input: &[u8], options: Resize) -> Result<Vec<u8>, ServiceError> {
        self.transform(input, None, None, move |image| {
            let (width, height) = match (options.width, options.height) {
                (Some(width), Some(height)) => (width.get(), height.get()),
                (Some(width), None) => (
                    width.get(),
                    proportional(width.get(), image.width(), image.height())?,
                ),
                (None, Some(height)) => (
                    proportional(height.get(), image.height(), image.width())?,
                    height.get(),
                ),
                (None, None) => return Ok(image),
            };
            dimensions(width, height)?;
            Ok(image.resize_exact(width, height, FilterType::Triangle))
        })
        .await
    }

    async fn crop(&self, input: &[u8], options: Crop) -> Result<Vec<u8>, ServiceError> {
        self.transform(input, None, None, move |image| {
            let width = options.width.get();
            let height = options.height.get();
            if options.left.saturating_add(width) > image.width()
                || options.top.saturating_add(height) > image.height()
            {
                return Err(invalid());
            }
            Ok(image.crop_imm(options.left, options.top, width, height))
        })
        .await
    }

    async fn convert(
        &self,
        input: &[u8],
        format: Format,
        quality: Option<u8>,
    ) -> Result<Vec<u8>, ServiceError> {
        self.transform(input, Some(output_format(format)?), quality, Ok)
            .await
    }

    async fn thumbnail(&self, input: &[u8], size: NonZeroU32) -> Result<Vec<u8>, ServiceError> {
        let size = size.get();
        self.transform(input, None, None, move |image| {
            dimensions(size, size)?;
            let width = image.width();
            let height = image.height();
            let (width, height) = if width >= height {
                (proportional(size, height, width)?, size)
            } else {
                (size, proportional(size, width, height)?)
            };
            dimensions(width, height)?;
            let scaled = image.resize_exact(width, height, FilterType::Triangle);
            Ok(scaled.crop_imm(
                (width - size).div_ceil(2),
                (height - size).div_ceil(2),
                size,
                size,
            ))
        })
        .await
    }

    async fn optimize(
        &self,
        input: &[u8],
        options: Option<Optimize>,
    ) -> Result<Vec<u8>, ServiceError> {
        let options = options.unwrap_or_default();
        self.transform(
            input,
            options.format.map(output_format).transpose()?,
            options.quality,
            Ok,
        )
        .await
    }

    async fn metadata(&self, input: &[u8]) -> Result<Metadata, ServiceError> {
        self.decode_using(input, |image, format, size| {
            let has_alpha =
                image.color().has_alpha() && image.to_rgba8().pixels().any(|pixel| pixel[3] < 255);
            Ok(Metadata {
                width: image.width(),
                height: image.height(),
                format: format_name(format).to_owned(),
                size,
                has_alpha,
                channels: None,
                density: None,
                orientation: None,
            })
        })
        .await
    }

    async fn rotate(&self, input: &[u8], options: Rotate) -> Result<Vec<u8>, ServiceError> {
        if !options.angle.is_finite() {
            return Err(invalid());
        }
        self.transform(input, None, None, move |image| {
            rotate(image, options.angle.rem_euclid(360.0))
        })
        .await
    }

    async fn flip(&self, input: &[u8]) -> Result<Vec<u8>, ServiceError> {
        self.transform(input, None, None, |image| Ok(image.flipv()))
            .await
    }

    async fn flop(&self, input: &[u8]) -> Result<Vec<u8>, ServiceError> {
        self.transform(input, None, None, |image| Ok(image.fliph()))
            .await
    }
}

fn decode(input: &[u8]) -> Result<(DynamicImage, ImageFormat), ServiceError> {
    if is_unsupported_input_magic(input) {
        return Err(ServiceError::refused(
            415,
            Some("image.error.unsupportedFormat"),
        ));
    }
    let mut reader = ImageReader::new(Cursor::new(input))
        .with_guessed_format()
        .map_err(|_| invalid())?;
    let format = reader.format().ok_or_else(invalid)?;
    if !matches!(
        format,
        ImageFormat::Jpeg
            | ImageFormat::Png
            | ImageFormat::Gif
            | ImageFormat::Tiff
            | ImageFormat::Bmp
    ) {
        return Err(ServiceError::refused(
            415,
            Some("image.error.unsupportedFormat"),
        ));
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(MAX_PIXELS * 8);
    reader.limits(limits);
    let decoder = reader.into_decoder().map_err(|_| invalid())?;
    let (width, height) = decoder.dimensions();
    dimensions(width, height)?;
    Ok((
        DynamicImage::from_decoder(decoder).map_err(|_| invalid())?,
        format,
    ))
}

fn encode(image: DynamicImage, format: ImageFormat, quality: u8) -> Result<Vec<u8>, ServiceError> {
    let mut bytes = Cursor::new(Vec::new());
    if format == ImageFormat::Jpeg {
        JpegEncoder::new_with_quality(&mut bytes, quality)
            .encode_image(&image.to_rgb8())
            .map_err(|_| HttpError::InvalidResponse)?;
    } else {
        image
            .write_to(&mut bytes, format)
            .map_err(|_| HttpError::InvalidResponse)?;
    }
    Ok(bytes.into_inner())
}

fn output_format(format: Format) -> Result<ImageFormat, ServiceError> {
    match format {
        Format::Jpeg => Ok(ImageFormat::Jpeg),
        Format::Png => Ok(ImageFormat::Png),
        Format::Gif => Ok(ImageFormat::Gif),
        Format::Tiff => Ok(ImageFormat::Tiff),
        _ => Err(ServiceError::refused(
            415,
            Some("image.error.unsupportedFormat"),
        )),
    }
}

fn proportional(size: u32, base: u32, other: u32) -> Result<u32, ServiceError> {
    let scale = u64::from(size) * u64::from(other) + u64::from(base / 2);
    u32::try_from((scale / u64::from(base)).max(1)).map_err(|_| invalid())
}

fn dimensions(width: u32, height: u32) -> Result<(), ServiceError> {
    if (1..=MAX_DIMENSION).contains(&width)
        && (1..=MAX_DIMENSION).contains(&height)
        && u64::from(width) * u64::from(height) <= MAX_PIXELS
    {
        Ok(())
    } else {
        Err(invalid())
    }
}

fn quality(quality: u8) -> Result<u8, ServiceError> {
    (1..=100)
        .contains(&quality)
        .then_some(quality)
        .ok_or_else(invalid)
}

fn rotate(image: DynamicImage, angle: f64) -> Result<DynamicImage, ServiceError> {
    match angle {
        0.0 => return Ok(image),
        90.0 => return Ok(image.rotate90()),
        180.0 => return Ok(image.rotate180()),
        270.0 => return Ok(image.rotate270()),
        _ => {}
    }
    let (sin, cos) = angle.to_radians().sin_cos();
    let (old_x, old_y) = (f64::from(image.width()), f64::from(image.height()));
    let width = (old_x * cos.abs() + old_y * sin.abs()).ceil() as u32;
    let height = (old_x * sin.abs() + old_y * cos.abs()).ceil() as u32;
    dimensions(width, height)?;
    let source = image.to_rgba8();
    let mut output = RgbaImage::new(width, height);
    for (x, y, pixel) in output.enumerate_pixels_mut() {
        let px = f64::from(x) + 0.5 - f64::from(width) / 2.0;
        let py = f64::from(y) + 0.5 - f64::from(height) / 2.0;
        let sx = cos * px + sin * py + old_x / 2.0;
        let sy = -sin * px + cos * py + old_y / 2.0;
        if (0.0..old_x).contains(&sx) && (0.0..old_y).contains(&sy) {
            *pixel = *source.get_pixel(sx as u32, sy as u32);
        }
    }
    Ok(output.into())
}

fn is_unsupported_input_magic(input: &[u8]) -> bool {
    if input.len() < 12 {
        return false;
    }
    let webp = &input[0..4] == b"RIFF" && &input[8..12] == b"WEBP";
    let avif = &input[4..8] == b"ftyp" && matches!(&input[8..12], b"avif" | b"avis");
    webp || avif
}

fn format_name(format: ImageFormat) -> &'static str {
    match format {
        ImageFormat::Jpeg => "jpeg",
        ImageFormat::Png => "png",
        ImageFormat::Gif => "gif",
        ImageFormat::Tiff => "tiff",
        ImageFormat::Bmp => "bmp",
        _ => "unknown",
    }
}

fn invalid() -> ServiceError {
    ServiceError::refused(400, Some("image.error.invalidInput"))
}
