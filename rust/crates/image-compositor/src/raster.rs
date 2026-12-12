use std::io::Cursor;

use image::{
    DynamicImage, ExtendedColorType, ImageEncoder, ImageReader, Limits, RgbaImage,
    codecs::{jpeg::JpegEncoder, png::PngEncoder, webp::WebPEncoder},
    imageops,
};

use crate::{Error, Format, dimensions};

pub trait RasterCodec: Send + Sync {
    fn decode(&self, input: &[u8]) -> Result<RgbaImage, Error>;
    fn encode(
        &self,
        image: &RgbaImage,
        format: Format,
        quality: Option<u8>,
    ) -> Result<Vec<u8>, Error>;

    fn resize(&self, image: &RgbaImage, width: u32, height: u32) -> Result<RgbaImage, Error> {
        dimensions(width, height)?;
        Ok(imageops::resize(
            image,
            width,
            height,
            imageops::FilterType::Nearest,
        ))
    }
}

pub struct NativeRasterCodec;

impl RasterCodec for NativeRasterCodec {
    fn decode(&self, input: &[u8]) -> Result<RgbaImage, Error> {
        if input.len() > 64 * 1024 * 1024 {
            return Err(Error::ResourceLimit);
        }
        let reader = ImageReader::new(Cursor::new(input))
            .with_guessed_format()
            .map_err(|_| Error::InvalidImage)?;
        let format = reader.format().ok_or(Error::UnsupportedEncoding)?;
        let (width, height) = reader.into_dimensions().map_err(|_| Error::InvalidImage)?;
        dimensions(width, height)?;
        let mut reader = ImageReader::with_format(Cursor::new(input), format);
        let mut bounds = Limits::default();
        bounds.max_image_width = Some(8192);
        bounds.max_image_height = Some(8192);
        bounds.max_alloc = Some(96 * 1024 * 1024);
        reader.limits(bounds);
        reader
            .decode()
            .map(DynamicImage::into_rgba8)
            .map_err(|_| Error::InvalidImage)
    }

    fn encode(
        &self,
        image: &RgbaImage,
        format: Format,
        quality: Option<u8>,
    ) -> Result<Vec<u8>, Error> {
        let (width, height) = image.dimensions();
        dimensions(width, height)?;
        let rgba = image.as_raw();
        let mut encoded = Vec::new();
        match format {
            Format::Png => PngEncoder::new(&mut encoded).write_image(
                rgba,
                width,
                height,
                ExtendedColorType::Rgba8,
            ),
            Format::Jpeg => {
                let pixels = rgba
                    .chunks_exact(4)
                    .flat_map(|pixel| pixel[..3].iter().copied())
                    .collect::<Vec<_>>();
                JpegEncoder::new_with_quality(&mut encoded, quality.unwrap_or(85)).write_image(
                    &pixels,
                    width,
                    height,
                    ExtendedColorType::Rgb8,
                )
            }
            Format::Webp => WebPEncoder::new_lossless(&mut encoded).write_image(
                rgba,
                width,
                height,
                ExtendedColorType::Rgba8,
            ),
        }
        .map_err(|_| Error::InvalidImage)?;
        Ok(encoded)
    }
}
