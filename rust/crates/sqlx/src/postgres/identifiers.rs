//! Render PostgreSQL identifiers that the JavaScript driver exposes as text.

use molecule_api::database::Cell;
use sqlx::postgres::{PgTypeInfo, PgValueFormat, PgValueRef};

use super::{binary_array::read_i32, invalid_display_value, parse_opaque_array};

type DecodeText = fn(&[u8]) -> Option<String>;

pub(super) enum Display {
    Scalar(DecodeText),
    Array(u32, DecodeText),
}

impl Display {
    pub(super) fn for_type(info: &PgTypeInfo) -> Option<Self> {
        Some(match info.oid()?.0 {
            22 => Self::Scalar(int2_vector),
            27 => Self::Scalar(tuple_id),
            28 | 29 => Self::Scalar(unsigned_32),
            30 => Self::Scalar(oid_vector),
            3220 => Self::Scalar(log_sequence_number),
            5069 => Self::Scalar(unsigned_64),
            1006 => Self::Array(22, int2_vector),
            1010 => Self::Array(27, tuple_id),
            1011 => Self::Array(28, unsigned_32),
            1012 => Self::Array(29, unsigned_32),
            1013 => Self::Array(30, oid_vector),
            3221 => Self::Array(3220, log_sequence_number),
            271 => Self::Array(5069, unsigned_64),
            _ => return None,
        })
    }

    pub(super) fn decode(self, raw: PgValueRef<'_>, index: usize) -> Result<Cell, sqlx::Error> {
        let decode = match self {
            Self::Scalar(decode) => decode,
            Self::Array(oid, decode) => return parse_opaque_array(raw, index, oid, decode),
        };
        let value = match raw.format() {
            PgValueFormat::Text => raw.as_str().ok().map(str::to_owned),
            PgValueFormat::Binary => raw.as_bytes().ok().and_then(decode),
        };
        value
            .map(Cell::Text)
            .ok_or_else(|| invalid_display_value(index))
    }
}

fn unsigned_32(bytes: &[u8]) -> Option<String> {
    Some(u32::from_be_bytes(bytes.try_into().ok()?).to_string())
}

fn unsigned_64(bytes: &[u8]) -> Option<String> {
    Some(u64::from_be_bytes(bytes.try_into().ok()?).to_string())
}

fn tuple_id(bytes: &[u8]) -> Option<String> {
    let (block, offset) = bytes.split_first_chunk::<4>()?;
    let block = u32::from_be_bytes(*block);
    let offset = u16::from_be_bytes(offset.try_into().ok()?);
    Some(format!("({block},{offset})"))
}

fn log_sequence_number(bytes: &[u8]) -> Option<String> {
    let (high, low) = bytes.split_first_chunk::<4>()?;
    let high = u32::from_be_bytes(*high);
    let low = u32::from_be_bytes(low.try_into().ok()?);
    Some(format!("{high:X}/{low:X}"))
}

fn oid_vector(bytes: &[u8]) -> Option<String> {
    vector(bytes, 26, |bytes| u32::from_be_bytes(bytes).to_string())
}

fn int2_vector(bytes: &[u8]) -> Option<String> {
    vector(bytes, 21, |bytes| i16::from_be_bytes(bytes).to_string())
}

fn vector<const WIDTH: usize>(
    mut bytes: &[u8],
    oid: i32,
    render: impl Fn([u8; WIDTH]) -> String,
) -> Option<String> {
    // A vector always has one dimension and a lower bound of zero, even when empty.
    if read_i32(&mut bytes)? != 1 || read_i32(&mut bytes)? != 0 || read_i32(&mut bytes)? != oid {
        return None;
    }
    let count = usize::try_from(read_i32(&mut bytes)?).ok()?;
    if read_i32(&mut bytes)? != 0 || bytes.len() != count.checked_mul(4 + WIDTH)? {
        return None;
    }
    let mut text = String::new();
    for offset in 0..count {
        if usize::try_from(read_i32(&mut bytes)?).ok()? != WIDTH {
            return None;
        }
        let (value, remainder) = bytes.split_first_chunk::<WIDTH>()?;
        if offset != 0 {
            text.push(' ');
        }
        text.push_str(&render(*value));
        bytes = remainder;
    }
    Some(text)
}
