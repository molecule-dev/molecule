use std::{
    io::Cursor,
    sync::{
        LazyLock,
        atomic::{AtomicBool, Ordering},
    },
};

use image::ImageReader;
use resvg::{tiny_skia, usvg};

use crate::{
    CanvasDocument, Format, RasterSize, Rasterizer, RenderError, RenderOptions, svg,
    within_raster_limit,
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
        let invalid = AtomicBool::new(false);
        let default_data = usvg::ImageHrefResolver::default_data_resolver();
        let resolvers = usvg::Resolvers {
            font: &*FONTS,
            image_href: usvg::ImageHrefResolver {
                resolve_data: Box::new(|mime, bytes, options, resolvers| {
                    let supported = if mime == "image/svg+xml" {
                        true
                    } else {
                        ImageReader::new(Cursor::new(bytes.as_slice()))
                            .with_guessed_format()
                            .ok()
                            .and_then(|reader| reader.into_dimensions().ok())
                            .is_some_and(|(width, height)| within_raster_limit(width, height))
                    };
                    let resolved = if supported {
                        default_data(mime, bytes, options, resolvers)
                    } else {
                        None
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
