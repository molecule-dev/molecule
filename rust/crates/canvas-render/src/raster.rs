use std::{
    io::Cursor,
    sync::{
        LazyLock,
        atomic::{AtomicBool, Ordering},
    },
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::ImageReader;
use resvg::{tiny_skia, usvg};

use crate::{
    CanvasDocument, Format, ImageSource, Layer, RasterSize, Rasterizer, RenderError, RenderOptions,
    svg, within_raster_limit,
};

pub(super) struct Native;

static FONTS: LazyLock<usvg::FontdbResolver> = LazyLock::new(|| {
    usvg::FontdbResolver::new(|| {
        let mut fonts = usvg::fontdb::Database::new();
        fonts.load_system_fonts();
        fonts.set_sans_serif_family("DejaVu Sans");
        fonts.set_serif_family("DejaVu Serif");
        fonts.set_monospace_family("DejaVu Sans Mono");
        fonts
    })
});

impl Rasterizer for Native {
    fn png(&self, document: &CanvasDocument, size: RasterSize) -> Result<Vec<u8>, RenderError> {
        validate_png_images(&document.layers, 0)?;
        let invalid = AtomicBool::new(false);
        let default_data = usvg::ImageHrefResolver::default_data_resolver();
        let resolvers = usvg::Resolvers {
            font: &*FONTS,
            image_href: usvg::ImageHrefResolver {
                resolve_data: Box::new(|mime, bytes, options, resolvers| {
                    let resolved_mime = if mime == "image/svg+xml" {
                        Some(mime)
                    } else {
                        sniff_raster_mime(bytes.as_slice())
                    };
                    let resolved = match resolved_mime {
                        Some(actual_mime) => default_data(actual_mime, bytes, options, resolvers),
                        None => None,
                    };
                    if resolved.is_none() {
                        invalid.store(true, Ordering::Relaxed);
                    }
                    resolved
                }),
                // A canvas may name external SVG images. The native PNG renderer only
                // resolves inline content and leaves external resources to custom adapters.
                resolve_string: Box::new(|_, _, _| {
                    invalid.store(true, Ordering::Relaxed);
                    None
                }),
            },
        };
        let markup = svg::render(document, RenderOptions::new(Format::Png))?;
        let options = usvg::Options {
            max_depth: 128,
            ..usvg::Options::default()
        };
        let tree = usvg::Tree::from_str(&markup, &options, &resolvers)
            .map_err(|_| RenderError::RasterFailed)?;
        if invalid.load(Ordering::Relaxed) {
            return Err(RenderError::InvalidImage);
        }

        let transform = tiny_skia::Transform::from_scale(size.scale_x as f32, size.scale_y as f32);
        if !transform.is_finite() {
            return Err(RenderError::Geometry);
        }
        let mut pixels = tiny_skia::Pixmap::new(size.pixel_width, size.pixel_height)
            .ok_or(RenderError::RasterLimit)?;
        resvg::render(&tree, transform, &mut pixels.as_mut());
        pixels.encode_png().map_err(|_| RenderError::RasterFailed)
    }
}

fn sniff_raster_mime(bytes: &[u8]) -> Option<&'static str> {
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let format = reader.format()?;
    let (width, height) = reader.into_dimensions().ok()?;
    within_raster_limit(width, height).then_some(format.to_mime_type())
}

fn validate_png_images(layers: &[Layer], depth: usize) -> Result<(), RenderError> {
    if depth >= 32 {
        return Err(RenderError::Nesting);
    }
    for layer in layers {
        match layer {
            Layer::Group { children, .. } => validate_png_images(children, depth + 1)?,
            Layer::Image { source, .. } => match source {
                ImageSource::External { .. } => return Err(RenderError::InvalidImage),
                ImageSource::Inline { data } => {
                    let Some(rest) = data.strip_prefix("data:") else {
                        return Err(RenderError::InvalidImage);
                    };
                    let Some((header, payload)) = rest.split_once(',') else {
                        return Err(RenderError::InvalidImage);
                    };
                    let is_svg = header.starts_with("image/svg+xml");
                    let is_base64 = header.split(';').skip(1).any(|part| part == "base64");
                    if is_base64 {
                        let cleaned: String = payload
                            .chars()
                            .filter(|c| !c.is_ascii_whitespace())
                            .collect();
                        let decoded = STANDARD
                            .decode(&cleaned)
                            .map_err(|_| RenderError::InvalidImage)?;
                        if !is_svg && sniff_raster_mime(&decoded).is_none() {
                            return Err(RenderError::InvalidImage);
                        }
                    } else if !is_svg {
                        return Err(RenderError::InvalidImage);
                    }
                }
                ImageSource::Bytes { buffer, mime_type } => {
                    let is_svg = mime_type.as_deref() == Some("image/svg+xml");
                    if !is_svg && sniff_raster_mime(buffer).is_none() {
                        return Err(RenderError::InvalidImage);
                    }
                }
            },
            _ => {}
        }
    }
    Ok(())
}
