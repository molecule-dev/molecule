//! The published PostgreSQL driver parses points and circles and exposes the
//! other built-in geometric values as their PostgreSQL text representation.

use std::fmt::Write as _;

use molecule_api::database::Cell;
use serde_json::{Value, json};
use sqlx::postgres::{
    PgTypeInfo, PgValueFormat, PgValueRef,
    types::{PgCircle, PgPoint},
};

use super::{binary_array::read_i32, invalid_display_value, parse_opaque_array_delimited};

type Render = fn(&[u8]) -> Option<String>;

pub(super) enum Display {
    Scalar(Render),
    Array(u32, Render, char),
}

impl Display {
    pub(super) fn for_type(info: &PgTypeInfo) -> Option<Self> {
        Some(match info.oid()?.0 {
            601 => Self::Scalar(segment),
            602 => Self::Scalar(path),
            603 => Self::Scalar(box_text),
            604 => Self::Scalar(polygon),
            628 => Self::Scalar(line),
            629 => Self::Array(628, line, ','),
            719 => Self::Array(718, circle, ','),
            1018 => Self::Array(601, segment, ','),
            1019 => Self::Array(602, path, ','),
            1020 => Self::Array(603, box_text, ';'),
            1027 => Self::Array(604, polygon, ','),
            _ => return None,
        })
    }

    pub(super) fn decode(self, raw: PgValueRef<'_>, index: usize) -> Result<Cell, sqlx::Error> {
        let render = match self {
            Self::Scalar(render) => render,
            Self::Array(oid, render, delimiter) => {
                return parse_opaque_array_delimited(raw, index, oid, render, delimiter);
            }
        };
        let value = match raw.format() {
            PgValueFormat::Binary => raw.as_bytes().ok().and_then(render),
            PgValueFormat::Text => raw.as_str().ok().map(str::to_owned),
        };
        value
            .map(Cell::Text)
            .ok_or_else(|| invalid_display_value(index))
    }
}

pub(super) fn point_json(PgPoint { x, y }: PgPoint) -> Value {
    json!({"x": coordinate_json(x), "y": coordinate_json(y)})
}

pub(super) fn circle_json(PgCircle { x, y, radius }: PgCircle) -> Value {
    json!({"x": coordinate_json(x), "y": coordinate_json(y), "radius": coordinate_json(radius)})
}

pub(super) fn decode_point_json(mut bytes: &[u8]) -> Option<Value> {
    let point = read_point(&mut bytes)?;
    bytes.is_empty().then(|| point_json(point))
}

fn coordinate_json(value: f64) -> Value {
    if value == 0.0 {
        return Value::from(0);
    }
    serde_json::from_str(&value.to_string()).unwrap_or(Value::Null)
}

fn segment(mut bytes: &[u8]) -> Option<String> {
    let first = point_text(read_point(&mut bytes)?);
    let second = point_text(read_point(&mut bytes)?);
    bytes.is_empty().then(|| format!("[{first},{second}]"))
}

fn box_text(mut bytes: &[u8]) -> Option<String> {
    let upper_right = point_text(read_point(&mut bytes)?);
    let lower_left = point_text(read_point(&mut bytes)?);
    bytes
        .is_empty()
        .then(|| format!("{upper_right},{lower_left}"))
}

fn line(mut bytes: &[u8]) -> Option<String> {
    let a = float_text(read_f64(&mut bytes)?);
    let b = float_text(read_f64(&mut bytes)?);
    let c = float_text(read_f64(&mut bytes)?);
    bytes.is_empty().then(|| format!("{{{a},{b},{c}}}"))
}

fn circle(mut bytes: &[u8]) -> Option<String> {
    let center = point_text(read_point(&mut bytes)?);
    let radius = float_text(read_f64(&mut bytes)?);
    bytes.is_empty().then(|| format!("<{center},{radius}>"))
}

fn polygon(bytes: &[u8]) -> Option<String> {
    point_list(bytes, '(', ')')
}

fn path(bytes: &[u8]) -> Option<String> {
    let (closed, rest) = bytes.split_first()?;
    match closed {
        0 => point_list(rest, '[', ']'),
        1 => point_list(rest, '(', ')'),
        _ => None,
    }
}

fn point_list(mut bytes: &[u8], open: char, close: char) -> Option<String> {
    let count = usize::try_from(read_i32(&mut bytes)?).ok()?;
    if count.checked_mul(16)? != bytes.len() {
        return None;
    }
    let mut text = String::from(open);
    for index in 0..count {
        let PgPoint { x, y } = read_point(&mut bytes)?;
        if index != 0 {
            text.push(',');
        }
        write!(text, "({},{})", float_text(x), float_text(y)).ok()?;
    }
    text.push(close);
    Some(text)
}

fn point_text(PgPoint { x, y }: PgPoint) -> String {
    format!("({},{})", float_text(x), float_text(y))
}

fn float_text(value: f64) -> String {
    match value {
        f64::INFINITY => "Infinity".to_owned(),
        f64::NEG_INFINITY => "-Infinity".to_owned(),
        _ if value == 0.0 || (1e-4..1e15).contains(&value.abs()) || value.is_nan() => {
            value.to_string()
        }
        _ => {
            let scientific = format!("{value:e}");
            let (mantissa, exponent) = scientific
                .split_once('e')
                .expect("finite float formatted in scientific notation");
            let exponent = exponent
                .parse::<i32>()
                .expect("a float exponent fits in i32");
            format!("{mantissa}e{exponent:+03}")
        }
    }
}

fn read_point(bytes: &mut &[u8]) -> Option<PgPoint> {
    Some(PgPoint {
        x: read_f64(bytes)?,
        y: read_f64(bytes)?,
    })
}

fn read_f64(bytes: &mut &[u8]) -> Option<f64> {
    let (value, rest) = bytes.split_first_chunk::<8>()?;
    *bytes = rest;
    Some(f64::from_be_bytes(*value))
}
