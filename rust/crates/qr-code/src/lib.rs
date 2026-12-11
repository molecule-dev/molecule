//! QR codes rendered as SVG, PNG, or an embeddable data URL.

mod handler;
mod mask;

use std::{borrow::Cow, fmt, fmt::Write as _};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use molecule_api::middleware::validation::trim_coercion_whitespace;
use qrcodegen::{Mask, QrCode, QrCodeEcc, QrSegment, Version};

pub use handler::{Handler, HandlerOptions, Validator, router};

pub const SVG_CONTENT_TYPE: &str = "image/svg+xml";
pub const PNG_CONTENT_TYPE: &str = "image/png";
const MAX_IMAGE_SIDE: u32 = 4096;
const MAX_QR_BYTES: usize = 2953;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Correction {
    Low,
    #[default]
    Medium,
    Quartile,
    High,
}

impl From<Correction> for QrCodeEcc {
    fn from(value: Correction) -> Self {
        match value {
            Correction::Low => Self::Low,
            Correction::Medium => Self::Medium,
            Correction::Quartile => Self::Quartile,
            Correction::High => Self::High,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Format {
    #[default]
    Svg,
    Png,
    DataUrl,
}

/// The content encoding determines how scanners interpret non-ASCII input.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Encoding {
    /// Store the original UTF-8 text and identify it with a UTF-8 ECI segment.
    #[default]
    Utf8,
    /// Reproduce the published JavaScript encoder's low byte per UTF-16 unit.
    /// Use this when reproducing an existing symbol or comparing saved assets.
    LegacyByteMode,
}

pub struct Options<'a> {
    pub format: Format,
    pub size: u32,
    pub correction: Correction,
    pub margin: u32,
    pub foreground: &'a str,
    pub background: &'a str,
}

impl Default for Options<'_> {
    fn default() -> Self {
        Self {
            format: Format::Svg,
            size: 200,
            correction: Correction::Medium,
            margin: 2,
            foreground: "#000",
            background: "#fff",
        }
    }
}

pub enum Output {
    Svg(String),
    Png(Vec<u8>),
    DataUrl(String),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum QrError {
    MissingValue,
    DataTooLong,
    InvalidSize,
    InvalidMargin,
    InvalidColor,
    Encode,
}

impl fmt::Display for QrError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::MissingValue => "value must be a non-empty string",
            Self::DataTooLong => "value exceeds the selected QR correction capacity",
            Self::InvalidSize => "size must be a positive integer at most 4096",
            Self::InvalidMargin => {
                "margin must be a non-negative integer within the QR output limit"
            }
            Self::InvalidColor => "unsupported QR color",
            Self::Encode => "QR image encoding failed",
        })
    }
}

impl std::error::Error for QrError {}

pub struct Matrix {
    qr: QrCode,
    margin: u32,
}

impl Matrix {
    pub fn module_count(&self) -> u32 {
        self.qr.size() as u32
    }
    pub fn margin(&self) -> u32 {
        self.margin
    }
    pub fn is_dark(&self, row: u32, column: u32) -> bool {
        row < self.module_count()
            && column < self.module_count()
            && self.qr.get_module(column as i32, row as i32)
    }
    fn extent(&self) -> u32 {
        self.module_count() + self.margin * 2
    }
}

pub fn build_matrix(value: &str, correction: Correction, margin: u32) -> Result<Matrix, QrError> {
    build_matrix_with_encoding(value, correction, margin, Encoding::Utf8)
}

pub fn build_matrix_with_encoding(
    value: &str,
    correction: Correction,
    margin: u32,
    encoding: Encoding,
) -> Result<Matrix, QrError> {
    if value.is_empty() {
        return Err(QrError::MissingValue);
    }
    if value.len() > MAX_QR_BYTES * 3 {
        return Err(QrError::DataTooLong);
    }
    let ascii = value.is_ascii();
    let use_eci = !ascii && encoding == Encoding::Utf8;
    let bytes = match encoding {
        Encoding::LegacyByteMode if !ascii => Cow::Owned(
            value
                .encode_utf16()
                .take(MAX_QR_BYTES + 1)
                .map(|unit| unit.to_le_bytes()[0])
                .collect(),
        ),
        _ => Cow::Borrowed(value.as_bytes()),
    };
    if bytes.len() > MAX_QR_BYTES {
        return Err(QrError::DataTooLong);
    }
    let correction = correction.into();
    let mut segments = Vec::with_capacity(2);
    if use_eci {
        segments.push(QrSegment::make_eci(26));
    }
    segments.push(QrSegment::make_bytes(&bytes));
    let qr = QrCode::encode_segments_advanced(
        &segments,
        correction,
        Version::MIN,
        Version::MAX,
        (!use_eci).then_some(Mask::new(0)),
        false,
    )
    .map_err(|_| QrError::DataTooLong)?;
    if margin > (MAX_IMAGE_SIDE - qr.size() as u32) / 2 {
        return Err(QrError::InvalidMargin);
    }
    let qr = if use_eci {
        qr
    } else {
        mask::client_compatible(&segments, correction, qr)?
    };
    Ok(Matrix { qr, margin })
}

pub fn generate(value: &str, options: &Options<'_>) -> Result<Output, QrError> {
    generate_with_encoding(value, options, Encoding::Utf8)
}

pub fn generate_with_encoding(
    value: &str,
    options: &Options<'_>,
    encoding: Encoding,
) -> Result<Output, QrError> {
    let matrix = build_matrix_with_encoding(value, options.correction, options.margin, encoding)?;
    match options.format {
        Format::Svg => render_svg(&matrix, options).map(Output::Svg),
        Format::Png => render_png(&matrix, options).map(Output::Png),
        Format::DataUrl => render_svg(&matrix, options).map(svg_data_url),
    }
}

fn svg_data_url(svg: String) -> Output {
    Output::DataUrl(format!(
        "data:{SVG_CONTENT_TYPE};base64,{}",
        STANDARD.encode(svg)
    ))
}

pub fn svg_path(matrix: &Matrix) -> String {
    svg_path_with_margin(matrix, f64::from(matrix.margin))
}

fn svg_path_with_margin(matrix: &Matrix, margin: f64) -> String {
    let mut path = String::new();
    let mut x = ryu_js::Buffer::new();
    let mut y = ryu_js::Buffer::new();
    let count = matrix.module_count();
    for row in 0..count {
        let mut column = 0;
        while column < count {
            if !matrix.is_dark(row, column) {
                column += 1;
                continue;
            }
            let start = column;
            while column < count && matrix.is_dark(row, column) {
                column += 1;
            }
            let length = column - start;
            let _ = write!(
                path,
                "M{} {}h{length}v1h-{length}z",
                x.format_finite(f64::from(start) + margin),
                y.format_finite(f64::from(row) + margin)
            );
        }
    }
    path
}

pub fn render_svg(matrix: &Matrix, options: &Options<'_>) -> Result<String, QrError> {
    let size = checked_size(options.size)?;
    render_svg_with_dimensions(matrix, options, f64::from(size), f64::from(matrix.margin))
}

fn render_svg_with_dimensions(
    matrix: &Matrix,
    options: &Options<'_>,
    size: f64,
    margin: f64,
) -> Result<String, QrError> {
    let background = safe_fill(options.background)?;
    let foreground = safe_fill(options.foreground)?;
    let extent = f64::from(matrix.module_count()) + margin * 2.0;
    let path = svg_path_with_margin(matrix, margin);
    let mut size_string = ryu_js::Buffer::new();
    let mut extent_string = ryu_js::Buffer::new();
    let size = size_string.format_finite(size);
    let extent = extent_string.format_finite(extent);
    Ok(format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{size}\" height=\"{size}\" viewBox=\"0 0 {extent} {extent}\" shape-rendering=\"crispEdges\"><rect x=\"0\" y=\"0\" width=\"{extent}\" height=\"{extent}\" fill=\"{background}\"/><path d=\"{path}\" fill=\"{foreground}\"/></svg>"
    ))
}

pub fn render_png(matrix: &Matrix, options: &Options<'_>) -> Result<Vec<u8>, QrError> {
    let size = checked_size(options.size)?;
    let extent = matrix.extent();
    let module_size = (size / extent).max(1);
    let drawn = module_size * extent;
    let pixels = size.max(drawn) as usize;
    let padding = (size.max(drawn) - drawn) / 2;
    let foreground = parse_color(options.foreground)?;
    let background = parse_color(options.background)?;
    let mut image = background.repeat(pixels * pixels);
    for y in 0..matrix.module_count() {
        for x in 0..matrix.module_count() {
            if !matrix.is_dark(y, x) {
                continue;
            }
            let row_start = padding + (y + matrix.margin) * module_size;
            let column_start = padding + (x + matrix.margin) * module_size;
            for row in row_start..row_start + module_size {
                let start = (row as usize * pixels + column_start as usize) * 3;
                let end = start + module_size as usize * 3;
                for pixel in image[start..end].chunks_exact_mut(3) {
                    pixel.copy_from_slice(&foreground);
                }
            }
        }
    }
    let mut output = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut output, pixels as u32, pixels as u32);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_filter(png::Filter::NoFilter);
        let mut encoder = encoder.write_header().map_err(|_| QrError::Encode)?;
        encoder
            .write_image_data(&image)
            .map_err(|_| QrError::Encode)?;
        encoder.finish().map_err(|_| QrError::Encode)?;
    }
    Ok(output)
}

fn checked_size(size: u32) -> Result<u32, QrError> {
    if (1..=MAX_IMAGE_SIDE).contains(&size) {
        Ok(size)
    } else {
        Err(QrError::InvalidSize)
    }
}

pub fn parse_color(value: &str) -> Result<[u8; 3], QrError> {
    let value = trim_coercion_whitespace(value);
    let value = value.strip_prefix('#').unwrap_or(value);
    let number = u32::from_str_radix(value, 16).map_err(|_| QrError::InvalidColor)?;
    if !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(QrError::InvalidColor);
    }
    match value.len() {
        3 => Ok([
            ((number >> 8) & 15) as u8 * 17,
            ((number >> 4) & 15) as u8 * 17,
            (number & 15) as u8 * 17,
        ]),
        6 => Ok([(number >> 16) as u8, (number >> 8) as u8, number as u8]),
        _ => Err(QrError::InvalidColor),
    }
}

fn safe_fill(value: &str) -> Result<&str, QrError> {
    let fill = trim_coercion_whitespace(value);
    if !fill.is_empty() && fill.len() <= 64 && fill.bytes().all(|byte| byte.is_ascii_alphabetic()) {
        return Ok(value);
    }
    if let Some(hex) = fill.strip_prefix('#') {
        if matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Ok(value);
        }
    }
    if let Some((scheme, parameters)) = fill.split_once('(') {
        if ["rgb", "rgba", "hsl", "hsla"]
            .iter()
            .any(|name| scheme.eq_ignore_ascii_case(name))
            && parameters.strip_suffix(')').is_some_and(|list| {
                !list.is_empty()
                    && list.len() <= 64
                    && list.bytes().all(|byte| {
                        byte.is_ascii_digit()
                            || matches!(byte, b' ' | b',' | b'.' | b'%' | b'-' | b'+' | b'/')
                    })
            })
        {
            return Ok(value);
        }
    }
    Err(QrError::InvalidColor)
}
