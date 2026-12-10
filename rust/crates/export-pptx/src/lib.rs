//! Editable PowerPoint decks exported from typed, framework-neutral documents.

mod drawing;
pub mod http;
mod package;
mod spreadsheet;

use std::fmt;

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};

pub const CONTENT_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const MAX_MEDIA: usize = 16 * 1024 * 1024;
const MAX_ASSETS: usize = 64 * 1024 * 1024;
const EMUS_PER_INCH: f64 = 914_400.0;

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct Placement {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Placement {
    fn units(self) -> Result<[i64; 4], Error> {
        let values = [self.x, self.y, self.w, self.h];
        if self.w < 0.0
            || self.h < 0.0
            || values
                .iter()
                .any(|value| !value.is_finite() || value.abs() > 1000.0)
        {
            return Err(Error::InvalidElement);
        }
        Ok(values.map(|value| (value * EMUS_PER_INCH).round() as i64))
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Alignment {
    #[default]
    Left,
    Center,
    Right,
    Justify,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum VerticalAlignment {
    #[default]
    Top,
    Middle,
    Bottom,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextStyle {
    pub font_face: Option<String>,
    pub font_size: Option<f64>,
    pub color: Option<String>,
    pub bold: Option<bool>,
    pub italic: Option<bool>,
    pub underline: Option<bool>,
    pub align: Option<Alignment>,
    pub valign: Option<VerticalAlignment>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ShapeKind {
    Rect,
    RoundedRect,
    Ellipse,
    Line,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ChartKind {
    Bar,
    Line,
    Pie,
}

impl ChartKind {
    fn displayed_series(self, series: &[Series]) -> &[Series] {
        match self {
            Self::Pie => series.get(..1).unwrap_or(series),
            Self::Bar | Self::Line => series,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DataPoint {
    pub label: String,
    pub value: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Series {
    pub name: String,
    pub data: Vec<DataPoint>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageSource {
    pub src: Option<String>,
    pub data: Option<String>,
    pub buffer: Option<Vec<u8>>,
    pub mime_type: Option<String>,
    pub alt_text: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Element {
    Text {
        #[serde(flatten)]
        placement: Placement,
        body: String,
        #[serde(flatten)]
        style: TextStyle,
    },
    Image {
        #[serde(flatten)]
        placement: Placement,
        #[serde(flatten)]
        image: ImageSource,
    },
    Shape {
        #[serde(flatten)]
        placement: Placement,
        shape: ShapeKind,
        fill: Option<String>,
        line: Option<String>,
        line_width: Option<f64>,
        rect_radius: Option<f64>,
    },
    Chart {
        #[serde(flatten)]
        placement: Placement,
        chart: ChartKind,
        title: Option<String>,
        series: Vec<Series>,
        show_legend: Option<bool>,
    },
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Layout {
    #[default]
    Widescreen,
    Standard,
}

impl Layout {
    fn dimensions(self) -> (u32, u32) {
        match self {
            Self::Widescreen => (12_192_000, 6_858_000),
            Self::Standard => (9_144_000, 6_858_000),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Slide {
    pub layout: Option<Layout>,
    pub background: Option<String>,
    pub elements: Vec<Element>,
    pub notes: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Deck {
    pub title: Option<String>,
    pub author: Option<String>,
    pub subject: Option<String>,
    pub company: Option<String>,
    pub slides: Vec<Slide>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    EmptyDeck,
    InvalidElement,
    InvalidColour,
    InvalidImage,
    UnresolvedImage,
    SizeLimit,
    Package,
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::EmptyDeck => "Deck must contain at least one slide",
            Self::InvalidElement => "Invalid slide element",
            Self::InvalidColour => "Invalid slide color",
            Self::InvalidImage => "Unsupported image format or invalid image data",
            Self::UnresolvedImage => "An image src requires an image resolver",
            Self::SizeLimit => "Deck exceeds export limits",
            Self::Package => "PowerPoint package generation failed",
        })
    }
}

impl std::error::Error for Error {}

pub enum ResolvedImage {
    Bytes(Vec<u8>),
    DataUri(String),
}

#[async_trait]
pub trait ImageResolver: Send + Sync {
    async fn resolve(&self, source: &str, image: &ImageSource) -> Result<ResolvedImage, Error>;
}

#[derive(Default)]
pub struct Options<'a> {
    pub filename: Option<&'a str>,
    pub resolver: Option<&'a dyn ImageResolver>,
}

pub struct Export {
    pub buffer: Vec<u8>,
    pub filename: String,
    pub content_type: &'static str,
}

pub async fn export_pptx(deck: &Deck, options: Options<'_>) -> Result<Export, Error> {
    if deck.slides.is_empty() {
        return Err(Error::EmptyDeck);
    }
    if deck.slides.len() > 256 {
        return Err(Error::SizeLimit);
    }
    let mut export = package::PowerPoint::new(deck)?;
    for slide in &deck.slides {
        if slide.elements.len() > 1024 {
            return Err(Error::SizeLimit);
        }
        export.slide(slide, options.resolver).await?;
    }
    Ok(Export {
        buffer: export.finish()?,
        filename: sanitize_filename(options.filename.or(deck.title.as_deref()).unwrap_or("deck")),
        content_type: CONTENT_TYPE,
    })
}

pub fn sanitize_filename(input: &str) -> String {
    let trusted = input
        .chars()
        .map(|character| {
            if character.is_ascii_control()
                || matches!(
                    character,
                    '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
                )
            {
                ' '
            } else {
                character
            }
        })
        .collect::<String>();
    let mut name = trusted.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        name.push_str("deck");
    }
    if !name.to_ascii_lowercase().ends_with(".pptx") {
        name.push_str(".pptx");
    }
    name
}

async fn asset(
    image: &ImageSource,
    resolver: Option<&dyn ImageResolver>,
) -> Result<(Vec<u8>, &'static str), Error> {
    let resolved = match (&image.src, &image.data, &image.buffer) {
        (Some(src), None, None) => {
            resolver
                .ok_or(Error::UnresolvedImage)?
                .resolve(src, image)
                .await?
        }
        (None, Some(data), None) => ResolvedImage::DataUri(data.clone()),
        (None, None, Some(bytes)) => ResolvedImage::Bytes(bytes.clone()),
        _ => return Err(Error::InvalidImage),
    };
    let (bytes, declared) = match resolved {
        ResolvedImage::Bytes(bytes) => (bytes, image.mime_type.as_deref().map(str::to_owned)),
        ResolvedImage::DataUri(uri) => {
            let (meta, body) = uri
                .strip_prefix("data:")
                .and_then(|body| body.split_once(','))
                .ok_or(Error::InvalidImage)?;
            let declared = meta.strip_suffix(";base64").ok_or(Error::InvalidImage)?;
            if body.len() > MAX_MEDIA * 2 {
                return Err(Error::SizeLimit);
            }
            let bytes = STANDARD.decode(body).map_err(|_| Error::InvalidImage)?;
            (bytes, Some(declared.into()))
        }
    };
    if bytes.len() > MAX_MEDIA {
        return Err(Error::SizeLimit);
    }
    let (extension, mime) = image_format(&bytes).ok_or(Error::InvalidImage)?;
    if declared
        .as_ref()
        .is_some_and(|declared| !declared.eq_ignore_ascii_case(mime))
    {
        return Err(Error::InvalidImage);
    }
    Ok((bytes, extension))
}

fn image_format(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("png", "image/png"))
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(("jpeg", "image/jpeg"))
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(("gif", "image/gif"))
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some(("webp", "image/webp"))
    } else if bytes.starts_with(b"BM") {
        Some(("bmp", "image/bmp"))
    } else {
        None
    }
}

fn color(value: &str) -> Result<String, Error> {
    let hex = value.trim_start_matches('#');
    if hex.len() != 6 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(Error::InvalidColour);
    }
    Ok(hex.to_ascii_uppercase())
}

fn escape(value: &str) -> String {
    let mut xml = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => xml.push_str("&amp;"),
            '<' => xml.push_str("&lt;"),
            '>' => xml.push_str("&gt;"),
            '"' => xml.push_str("&quot;"),
            '\'' => xml.push_str("&apos;"),
            '\t'
            | '\n'
            | '\r'
            | ' '..='\u{d7ff}'
            | '\u{e000}'..='\u{fffd}'
            | '\u{10000}'..='\u{10ffff}' => xml.push(character),
            _ => {}
        }
    }
    xml
}
