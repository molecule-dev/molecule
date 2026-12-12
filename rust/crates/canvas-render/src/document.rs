use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CanvasDocument {
    pub width: f64,
    pub height: f64,
    pub background: Option<String>,
    pub layers: Vec<Layer>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Affine {
    pub rotation: Option<f64>,
    pub scale_x: Option<f64>,
    pub scale_y: Option<f64>,
    pub opacity: Option<f64>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub struct Transform {
    pub x: Option<f64>,
    pub y: Option<f64>,
    #[serde(flatten)]
    pub affine: Affine,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShapeStyle {
    pub fill: Option<String>,
    pub stroke: Option<String>,
    pub stroke_width: Option<f64>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TextAlign {
    #[default]
    Left,
    Center,
    Right,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TextBaseline {
    Top,
    Middle,
    #[default]
    Alphabetic,
    Bottom,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum FontWeight {
    Named(String),
    Numeric(f64),
}

/// Exactly one image source is present in a typed canvas.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(try_from = "ImageFields", untagged, rename_all_fields = "camelCase")]
pub enum ImageSource {
    External {
        src: String,
    },
    Inline {
        data: String,
    },
    Bytes {
        buffer: Vec<u8>,
        mime_type: Option<String>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImageFields {
    src: Option<String>,
    data: Option<String>,
    buffer: Option<Vec<u8>>,
    mime_type: Option<String>,
}

impl TryFrom<ImageFields> for ImageSource {
    type Error = &'static str;

    fn try_from(fields: ImageFields) -> Result<Self, Self::Error> {
        match (fields.src, fields.data, fields.buffer) {
            (Some(src), None, None) => Ok(Self::External { src }),
            (None, Some(data), None) => Ok(Self::Inline { data }),
            (None, None, Some(buffer)) => Ok(Self::Bytes {
                buffer,
                mime_type: fields.mime_type,
            }),
            (None, None, None) => Err("image layer requires one of: src, data, buffer"),
            _ => Err("image layer accepts only one of: src, data, buffer"),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Layer {
    Rect {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        radius: Option<f64>,
        #[serde(flatten)]
        affine: Affine,
        #[serde(flatten)]
        style: ShapeStyle,
    },
    Ellipse {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        #[serde(flatten)]
        affine: Affine,
        #[serde(flatten)]
        style: ShapeStyle,
    },
    Line {
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
        #[serde(flatten)]
        transform: Transform,
        #[serde(flatten)]
        style: ShapeStyle,
    },
    Path {
        d: String,
        #[serde(flatten)]
        transform: Transform,
        #[serde(flatten)]
        style: ShapeStyle,
    },
    Text {
        x: f64,
        y: f64,
        text: String,
        font_family: Option<String>,
        font_size: Option<f64>,
        font_weight: Option<FontWeight>,
        italic: Option<bool>,
        align: Option<TextAlign>,
        baseline: Option<TextBaseline>,
        #[serde(flatten)]
        affine: Affine,
        #[serde(flatten)]
        style: ShapeStyle,
    },
    Image {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        #[serde(flatten)]
        affine: Affine,
        #[serde(flatten)]
        source: ImageSource,
    },
    Group {
        children: Vec<Layer>,
        #[serde(flatten)]
        transform: Transform,
    },
}
