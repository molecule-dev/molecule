//! Decode the network-value array shapes exposed by the published driver.

use std::fmt::Write as _;

use molecule_api::database::Cell;
use serde_json::Value;
use sqlx::postgres::{PgValueFormat, PgValueRef};

use super::{invalid_network, parse_mac_binary, parse_network_binary};

const MAX_DIMENSIONS: usize = 6;

#[derive(Clone, Copy)]
pub(super) enum Kind {
    Inet,
    Cidr,
    Mac,
    Mac8,
}

impl Kind {
    fn oid(self) -> i32 {
        match self {
            Self::Inet => 869,
            Self::Cidr => 650,
            Self::Mac => 829,
            Self::Mac8 => 774,
        }
    }

    fn element(self, bytes: &[u8]) -> Option<String> {
        match self {
            Self::Inet => parse_network_binary(bytes, false),
            Self::Cidr => parse_network_binary(bytes, true),
            Self::Mac => parse_mac_binary(bytes, 6),
            Self::Mac8 => parse_mac_binary(bytes, 8),
        }
    }
}

pub(super) fn decode(raw: PgValueRef<'_>, index: usize, kind: Kind) -> Result<Cell, sqlx::Error> {
    if matches!(raw.format(), PgValueFormat::Text) {
        let text = raw.as_str().map_err(|_| invalid_network(index))?;
        if matches!(kind, Kind::Mac8) {
            return Ok(Cell::Text(text.to_owned()));
        }
        let contents = text.split_once('=').map_or(text, |(_, data)| data);
        let mut input = contents;
        let value = read_text_array(&mut input, 0).ok_or_else(|| invalid_network(index))?;
        return if input.is_empty() {
            Ok(Cell::Json(value))
        } else {
            Err(invalid_network(index))
        };
    }
    let bytes = raw.as_bytes().map_err(|_| invalid_network(index))?;
    read_binary_array(bytes, kind).ok_or_else(|| invalid_network(index))
}

fn read_text_array(input: &mut &str, depth: usize) -> Option<Value> {
    if depth >= MAX_DIMENSIONS {
        return None;
    }
    *input = input.strip_prefix('{')?;
    let mut elements = Vec::new();
    if let Some(remainder) = input.strip_prefix('}') {
        *input = remainder;
        return Some(Value::Array(elements));
    }
    loop {
        let element = if input.starts_with('{') {
            read_text_array(input, depth + 1)?
        } else {
            let end = input.find([',', '}'])?;
            let (element, remainder) = input.split_at(end);
            if element.is_empty() {
                return None;
            }
            *input = remainder;
            if element == "NULL" {
                Value::Null
            } else {
                Value::String(element.to_owned())
            }
        };
        elements.push(element);
        if let Some(remainder) = input.strip_prefix('}') {
            *input = remainder;
            return Some(Value::Array(elements));
        }
        *input = input.strip_prefix(',')?;
    }
}

fn read_binary_array(mut input: &[u8], kind: Kind) -> Option<Cell> {
    let count = usize::try_from(read_i32(&mut input)?).ok()?;
    if count > MAX_DIMENSIONS
        || !matches!(read_i32(&mut input)?, 0 | 1)
        || read_i32(&mut input)? != kind.oid()
    {
        return None;
    }
    let mut dimensions = Vec::with_capacity(count);
    let mut elements = 1usize;
    for _ in 0..count {
        let length = usize::try_from(read_i32(&mut input)?).ok()?;
        if length == 0 {
            return None;
        }
        let start = read_i32(&mut input)?;
        elements = elements.checked_mul(length)?;
        dimensions.push((length, start));
    }
    let values = if dimensions.is_empty() {
        Value::Array(Vec::new())
    } else {
        if elements > input.len() / 4 {
            return None;
        }
        read_binary_level(&mut input, &dimensions, kind)?
    };
    if !input.is_empty() {
        return None;
    }
    if !matches!(kind, Kind::Mac8) {
        return Some(Cell::Json(values));
    }
    let mut text = String::new();
    if dimensions.iter().any(|(_, start)| *start != 1) {
        for (length, start) in dimensions {
            let end = i64::from(start) + i64::try_from(length).ok()? - 1;
            write!(text, "[{start}:{end}]").ok()?;
        }
        text.push('=');
    }
    write_text_array(&values, &mut text)?;
    Some(Cell::Text(text))
}

fn read_binary_level(input: &mut &[u8], dimensions: &[(usize, i32)], kind: Kind) -> Option<Value> {
    let ((length, _), rest) = dimensions.split_first()?;
    let mut level = Vec::new();
    for _ in 0..*length {
        if !rest.is_empty() {
            level.push(read_binary_level(input, rest, kind)?);
        } else {
            let length = read_i32(input)?;
            if length == -1 {
                level.push(Value::Null);
            } else {
                let length = usize::try_from(length).ok()?;
                let (element, remainder) = input.split_at_checked(length)?;
                level.push(Value::String(kind.element(element)?));
                *input = remainder;
            }
        }
    }
    Some(Value::Array(level))
}

fn read_i32(input: &mut &[u8]) -> Option<i32> {
    let (value, remainder) = input.split_first_chunk::<4>()?;
    *input = remainder;
    Some(i32::from_be_bytes(*value))
}

fn write_text_array(value: &Value, output: &mut String) -> Option<()> {
    match value {
        Value::Array(elements) => {
            output.push('{');
            for (index, element) in elements.iter().enumerate() {
                if index != 0 {
                    output.push(',');
                }
                write_text_array(element, output)?;
            }
            output.push('}');
        }
        Value::String(element) => output.push_str(element),
        Value::Null => output.push_str("NULL"),
        _ => return None,
    }
    Some(())
}
