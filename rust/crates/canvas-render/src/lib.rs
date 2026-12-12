//! Portable SVG, PDF and PNG rendering for typed 2D canvas documents.

mod document;
mod handler;
mod pdf;
mod raster;
mod svg;

pub use document::{
    Affine, CanvasDocument, FontWeight, ImageSource, Layer, ShapeStyle, TextAlign, TextBaseline,
    Transform,
};
pub use handler::{Handler, HandlerOptions, InvalidFilename, Validator};

/// Content type for PNG canvas exports.
pub const PNG_CONTENT_TYPE: &str = "image/png";
/// Content type for SVG canvas exports.
pub const SVG_CONTENT_TYPE: &str = "image/svg+xml";
/// Content type for PDF canvas exports.
pub const PDF_CONTENT_TYPE: &str = "application/pdf";

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Svg,
    Pdf,
    Png,
}

impl Format {
    pub const fn content_type(self) -> &'static str {
        match self {
            Self::Svg => SVG_CONTENT_TYPE,
            Self::Pdf => PDF_CONTENT_TYPE,
            Self::Png => PNG_CONTENT_TYPE,
        }
    }

    pub const fn extension(self) -> &'static str {
        match self {
            Self::Svg => "svg",
            Self::Pdf => "pdf",
            Self::Png => "png",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct RenderOptions {
    pub format: Format,
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub dpi: Option<f64>,
}

impl RenderOptions {
    pub const fn new(format: Format) -> Self {
        Self {
            format,
            width: None,
            height: None,
            dpi: None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RenderResult {
    pub buffer: Vec<u8>,
    pub content_type: &'static str,
    pub extension: &'static str,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]
pub enum RenderError {
    #[error("canvas dimensions must be finite and positive")]
    Dimensions,
    #[error("canvas geometry must use finite numbers")]
    Geometry,
    #[error("canvas groups may nest at most 32 levels")]
    Nesting,
    #[error("Requested PNG dimensions exceed the canvas raster limit")]
    RasterLimit,
    #[error("the native PNG renderer requires a supported inline image")]
    InvalidImage,
    #[error("canvas raster rendering failed")]
    RasterFailed,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RasterSize {
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub scale_x: f64,
    pub scale_y: f64,
}

/// Render the document into a PNG using the validated pixel dimensions and scale.
pub trait Rasterizer: Send + Sync {
    fn png(&self, document: &CanvasDocument, size: RasterSize) -> Result<Vec<u8>, RenderError>;
}

/// Render a canvas document to UTF-8 SVG bytes.
pub fn render_svg(
    document: &CanvasDocument,
    mut options: RenderOptions,
) -> Result<Vec<u8>, RenderError> {
    options.format = Format::Svg;
    svg::render(document, options).map(String::into_bytes)
}

/// Render a canvas document to PDF bytes containing an embedded SVG stream.
pub fn render_pdf(
    document: &CanvasDocument,
    mut options: RenderOptions,
) -> Result<Vec<u8>, RenderError> {
    options.format = Format::Pdf;
    pdf::render(document, options)
}

/// Render a canvas document to PNG bytes using the built-in native rasterizer.
pub fn render_png(
    document: &CanvasDocument,
    options: RenderOptions,
) -> Result<Vec<u8>, RenderError> {
    render_png_with(document, options, None)
}

/// Render a canvas document to PNG bytes using an optional custom rasterizer.
pub fn render_png_with(
    document: &CanvasDocument,
    mut options: RenderOptions,
    rasterizer: Option<&dyn Rasterizer>,
) -> Result<Vec<u8>, RenderError> {
    options.format = Format::Png;
    let size = raster_size(document, options)?;
    rasterizer.unwrap_or(&raster::Native).png(document, size)
}

pub fn render_canvas_document(
    document: &CanvasDocument,
    options: RenderOptions,
) -> Result<RenderResult, RenderError> {
    render_canvas_document_with(document, options, None)
}

pub fn render_canvas_document_with(
    document: &CanvasDocument,
    options: RenderOptions,
    rasterizer: Option<&dyn Rasterizer>,
) -> Result<RenderResult, RenderError> {
    let buffer = match options.format {
        Format::Svg => svg::render(document, options)?.into_bytes(),
        Format::Pdf => pdf::render(document, options)?,
        Format::Png => render_png_with(document, options, rasterizer)?,
    };
    Ok(RenderResult {
        buffer,
        content_type: options.format.content_type(),
        extension: options.format.extension(),
    })
}

fn within_raster_limit(width: u32, height: u32) -> bool {
    width > 0
        && height > 0
        && width.max(height) <= 32_768
        && u64::from(width) * u64::from(height) <= 64_000_000
}

fn raster_size(
    document: &CanvasDocument,
    options: RenderOptions,
) -> Result<RasterSize, RenderError> {
    let [width, height] = dimensions(document, options)?;
    let dpi = options.dpi.unwrap_or(1.0);
    if !dpi.is_finite() || dpi <= 0.0 {
        return Err(RenderError::Dimensions);
    }
    let pixel_width = (width * dpi).round().max(1.0);
    let pixel_height = (height * dpi).round().max(1.0);
    if !within_raster_limit(pixel_width as u32, pixel_height as u32) {
        return Err(RenderError::RasterLimit);
    }
    let scale_x = (width / document.width) * dpi;
    let scale_y = (height / document.height) * dpi;
    if !scale_x.is_finite() || !scale_y.is_finite() {
        return Err(RenderError::Geometry);
    }
    Ok(RasterSize {
        pixel_width: pixel_width as u32,
        pixel_height: pixel_height as u32,
        scale_x,
        scale_y,
    })
}

fn dimensions(document: &CanvasDocument, options: RenderOptions) -> Result<[f64; 2], RenderError> {
    let target = [
        options.width.unwrap_or(document.width),
        options.height.unwrap_or(document.height),
    ];
    if [document.width, document.height, target[0], target[1]]
        .iter()
        .all(|value| value.is_finite() && *value > 0.0)
    {
        Ok(target)
    } else {
        Err(RenderError::Dimensions)
    }
}

fn num(value: f64) -> String {
    if value == 0.0 {
        return "0".to_owned();
    }
    if value.abs() >= 1e21 {
        let text = format!("{value:e}");
        let (mantissa, exponent) = text.split_once('e').expect("scientific notation");
        return format!("{mantissa}e+{exponent}");
    }
    if value.fract() == 0.0 {
        return value.to_string();
    }
    let absolute = value.abs();
    let scaled = absolute * 10_000.0;
    let fixed = if scaled.fract() == 0.5 && absolute.mul_add(10_000.0, -scaled) == 0.0 {
        let units = scaled.ceil() as u64;
        let sign = if value.is_sign_negative() { "-" } else { "" };
        format!("{sign}{}.{:04}", units / 10_000, units % 10_000)
    } else {
        format!("{value:.4}")
    };
    fixed.trim_end_matches('0').trim_end_matches('.').to_owned()
}
