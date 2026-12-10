//! Decode the network-value array shapes exposed by the published driver.

use std::fmt::Write as _;

use molecule_api::database::Cell;
use serde_json::Value;
use sqlx::postgres::{PgValueFormat, PgValueRef};

use super::{
    binary_array::{self, MAX_DIMENSIONS},
    invalid_network, parse_mac_binary, parse_network_binary,
};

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

fn read_binary_array(input: &[u8], kind: Kind) -> Option<Cell> {
    let array = binary_array::decode(input, kind.oid(), |bytes| {
        kind.element(bytes).map(Value::String)
    })?;
    if !matches!(kind, Kind::Mac8) {
        return Some(Cell::Json(array.elements));
    }
    let mut text = String::new();
    if array
        .dimensions
        .iter()
        .any(|dimension| dimension.lower_bound != 1)
    {
        for dimension in array.dimensions {
            let start = dimension.lower_bound;
            let end = i64::from(start) + i64::try_from(dimension.length).ok()? - 1;
            write!(text, "[{start}:{end}]").ok()?;
        }
        text.push('=');
    }
    write_text_array(&array.elements, &mut text)?;
    Some(Cell::Text(text))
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
