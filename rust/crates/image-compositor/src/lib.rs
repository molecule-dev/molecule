//! Layered-image flattening with bounded rasters and an injectable codec.

mod color;
pub mod http;
mod raster;

use std::fmt;

use image::{Rgba, RgbaImage};
use molecule_api::bond::{Category, Registry};
use serde::{Deserialize, Serialize};

pub use color::{blend_channel, clamp, compose_pixel, lerp_rgba, parse_css_color};
pub use raster::{NativeRasterCodec, RasterCodec};

pub const RASTER: Category<dyn RasterCodec> = Category::new("image-raster");
pub const MAX_PIXELS: u64 = 16_777_216;
const MAX_LAYERS: usize = 256;
const MAX_LAYER_PIXELS: u64 = MAX_PIXELS * 8;

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum Error {
    InvalidDimensions,
    InvalidMask,
    InvalidLayer,
    InvalidQuality,
    ResourceLimit,
    UnsupportedEncoding,
    InvalidImage,
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidDimensions => "image dimensions must be positive",
            Self::InvalidMask => "mask data does not match its dimensions",
            Self::InvalidLayer => "layer parameters must be finite",
            Self::InvalidQuality => "image quality must be between 1 and 100",
            Self::ResourceLimit => "composite image exceeds raster limits",
            Self::UnsupportedEncoding => "unsupported image encoding",
            Self::InvalidImage => "invalid encoded image",
        })
    }
}

impl std::error::Error for Error {}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum BlendMode {
    #[default]
    Normal,
    Multiply,
    Screen,
    Overlay,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    #[default]
    Png,
    Jpeg,
    Webp,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct Position {
    pub x: f64,
    pub y: f64,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Mask {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

impl Mask {
    fn validate(&self) -> Result<(), Error> {
        if self.width == 0
            || self.height == 0
            || u64::from(self.width) * u64::from(self.height) != self.data.len() as u64
        {
            return Err(Error::InvalidMask);
        }
        dimensions(self.width, self.height).map(|_| ())
    }

    fn sample(&self, x: u32, y: u32, width: u32, height: u32) -> u8 {
        let column = u64::from(x) * u64::from(self.width) / u64::from(width);
        let row = u64::from(y) * u64::from(self.height) / u64::from(height);
        self.data[(row * u64::from(self.width) + column) as usize]
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Stop {
    pub offset: f64,
    pub color: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Gradient {
    Linear {
        x0: f64,
        y0: f64,
        x1: f64,
        y1: f64,
        stops: Vec<Stop>,
    },
    Radial {
        cx: f64,
        cy: f64,
        r: f64,
        stops: Vec<Stop>,
    },
}

impl Gradient {
    fn stops(&self) -> &[Stop] {
        match self {
            Self::Linear { stops, .. } | Self::Radial { stops, .. } => stops,
        }
    }

    fn sample(&self, x: f64, y: f64, width: f64, height: f64) -> f64 {
        let offset = match *self {
            Self::Linear { x0, y0, x1, y1, .. } => {
                let x0 = x0 * width;
                let y0 = y0 * height;
                let dx = x1 * width - x0;
                let dy = y1 * height - y0;
                let length = dx * dx + dy * dy;
                if length == 0.0 {
                    0.0
                } else {
                    ((x - x0) * dx + (y - y0) * dy) / length
                }
            }
            Self::Radial { cx, cy, r, .. } => {
                if r <= 0.0 {
                    1.0
                } else {
                    (x - cx * width).hypot(y - cy * height) / (r * width.max(height))
                }
            }
        };
        if offset.is_finite() {
            offset.clamp(0.0, 1.0)
        } else {
            0.0
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum LayerContent {
    Image { src: Vec<u8> },
    Fill { color: String },
    Gradient { gradient: Gradient },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Layer {
    pub position: Position,
    pub opacity: Option<f64>,
    #[serde(default)]
    pub blend_mode: BlendMode,
    pub mask: Option<Mask>,
    #[serde(flatten)]
    pub content: LayerContent,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Document {
    pub width: u32,
    pub height: u32,
    pub background: Option<String>,
    pub layers: Vec<Layer>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub struct Resize {
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub struct Options {
    #[serde(default)]
    pub format: Format,
    pub quality: Option<u8>,
    pub resize: Option<Resize>,
}

pub fn composite_with_bonds(
    doc: &Document,
    options: Options,
    bonds: &Registry,
) -> Result<Vec<u8>, Error> {
    let codec = bonds.get(RASTER);
    composite_image(doc, options, codec.as_deref().unwrap_or(&NativeRasterCodec))
}

pub fn composite_image(
    doc: &Document,
    options: Options,
    codec: &dyn RasterCodec,
) -> Result<Vec<u8>, Error> {
    if options
        .quality
        .is_some_and(|quality| !(1..=100).contains(&quality))
    {
        return Err(Error::InvalidQuality);
    }
    let mut image = composite_rgba(doc, codec)?;
    if let Some(resize) = options.resize {
        let width = resize.width.unwrap_or_else(|| image.width());
        let height = resize.height.unwrap_or_else(|| image.height());
        dimensions(width, height)?;
        if (width, height) != image.dimensions() {
            image = codec.resize(&image, width, height)?;
        }
    }
    codec.encode(&image, options.format, options.quality)
}

pub fn composite_rgba(doc: &Document, codec: &dyn RasterCodec) -> Result<RgbaImage, Error> {
    dimensions(doc.width, doc.height)?;
    if doc.layers.len() > MAX_LAYERS {
        return Err(Error::ResourceLimit);
    }
    let background = doc
        .background
        .as_deref()
        .and_then(parse_css_color)
        .unwrap_or([0; 4]);
    let mut result = RgbaImage::from_pixel(doc.width, doc.height, Rgba(background));
    let mut work = 0;
    for layer in &doc.layers {
        let position = layer.position;
        let opacity = layer.opacity.unwrap_or(1.0);
        if ![position.x, position.y, opacity]
            .into_iter()
            .all(f64::is_finite)
        {
            return Err(Error::InvalidLayer);
        }
        if let Some(mask) = &layer.mask {
            mask.validate()?;
        }
        let decoded = match &layer.content {
            LayerContent::Image { src } => Some(codec.decode(src)?),
            _ => None,
        };
        let width = position
            .width
            .or_else(|| decoded.as_ref().map(RgbaImage::width))
            .unwrap_or_default();
        let height = position
            .height
            .or_else(|| decoded.as_ref().map(RgbaImage::height))
            .unwrap_or_default();
        if width == 0 || height == 0 {
            continue;
        }
        work += dimensions(width, height)?;
        if work > MAX_LAYER_PIXELS {
            return Err(Error::ResourceLimit);
        }
        let source = match (&layer.content, decoded) {
            (LayerContent::Image { .. }, Some(image)) => {
                if image.dimensions() == (width, height) {
                    image
                } else {
                    codec.resize(&image, width, height)?
                }
            }
            (LayerContent::Fill { color }, _) => RgbaImage::from_pixel(
                width,
                height,
                Rgba(parse_css_color(color).unwrap_or([0; 4])),
            ),
            (LayerContent::Gradient { gradient }, _) => raster_gradient(width, height, gradient)?,
            _ => return Err(Error::InvalidImage),
        };
        let dx = round_position(position.x);
        let dy = round_position(position.y);
        let end_x = i64::from(doc.width).min(dx.saturating_add(i64::from(source.width())));
        let end_y = i64::from(doc.height).min(dy.saturating_add(i64::from(source.height())));
        for y in dy.max(0)..end_y {
            for x in dx.max(0)..end_x {
                let column = (x - dx) as u32;
                let row = (y - dy) as u32;
                let mut pixel = source.get_pixel(column, row).0;
                if let Some(mask) = &layer.mask {
                    let coverage = mask.sample(column, row, source.width(), source.height());
                    pixel[3] = (f64::from(pixel[3]) * f64::from(coverage) / 255.0).round() as u8;
                }
                let dest = result.get_pixel_mut(x as u32, y as u32);
                dest.0 = compose_pixel(layer.blend_mode, opacity, dest.0, pixel);
            }
        }
    }
    Ok(result)
}

fn round_position(position: f64) -> i64 {
    let below = position.floor();
    let rounded = if position - below < 0.5 {
        below
    } else {
        below + 1.0
    };
    rounded as i64
}

fn raster_gradient(width: u32, height: u32, gradient: &Gradient) -> Result<RgbaImage, Error> {
    let stops = gradient.stops();
    if stops.len() > 256 {
        return Err(Error::ResourceLimit);
    }
    let mut stops = stops
        .iter()
        .map(|stop| {
            if !stop.offset.is_finite() {
                return Err(Error::InvalidLayer);
            }
            Ok((stop.offset, parse_css_color(&stop.color).unwrap_or([0; 4])))
        })
        .collect::<Result<Vec<_>, _>>()?;
    stops.sort_by(|(a, _), (b, _)| a.partial_cmp(b).expect("gradient stops are finite"));
    for (offset, _) in &mut stops {
        *offset = offset.clamp(0.0, 1.0);
    }
    let Some(&(start, first)) = stops.first() else {
        return Ok(RgbaImage::new(width, height));
    };
    let &(end, last) = stops.last().expect("at least one gradient stop");
    Ok(RgbaImage::from_fn(width, height, |x, y| {
        let t = gradient.sample(x.into(), y.into(), width.into(), height.into());
        if t <= start {
            return Rgba(first);
        }
        if t >= end {
            return Rgba(last);
        }
        let upper = stops.partition_point(|(offset, _)| *offset < t);
        let (a, from) = stops[upper - 1];
        let (b, to) = stops[upper];
        let fraction = (t - a) / (b - a);
        Rgba(std::array::from_fn(|i| {
            (f64::from(from[i]) + (f64::from(to[i]) - f64::from(from[i])) * fraction).round() as u8
        }))
    }))
}

fn dimensions(width: u32, height: u32) -> Result<u64, Error> {
    if width == 0 || height == 0 {
        return Err(Error::InvalidDimensions);
    }
    let area = u64::from(width) * u64::from(height);
    if area > MAX_PIXELS || width > 8192 || height > 8192 {
        return Err(Error::ResourceLimit);
    }
    Ok(area)
}
