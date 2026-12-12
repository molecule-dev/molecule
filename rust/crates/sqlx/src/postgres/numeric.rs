use std::fmt::Write;

use serde_json::Value;
use sqlx::Decode;
use sqlx::postgres::{PgValueFormat, PgValueRef, Postgres};
use sqlx::types::BigDecimal;

pub(super) fn decode(raw: PgValueRef<'_>, column: usize) -> Result<String, sqlx::Error> {
    if raw.format() == PgValueFormat::Text {
        return raw.as_str().map(str::to_owned).map_err(|_| invalid(column));
    }

    let bytes = raw.as_bytes().map_err(|_| invalid(column))?;
    let parts = binary_parts(bytes).ok_or_else(|| invalid(column))?;

    match parts.sign {
        // PostgreSQL records the display scale separately from its base-10000 digits.
        // The driver's BigDecimal conversion preserves the digits but drops that scale.
        0x0000 | 0x4000 => <BigDecimal as Decode<Postgres>>::decode(raw)
            .map(|value| value.with_scale(i64::from(parts.scale)).to_plain_string())
            .map_err(|_| invalid(column)),
        0xc000 if parts.digits.is_empty() => Ok("NaN".to_owned()),
        0xd000 if parts.digits.is_empty() => Ok("Infinity".to_owned()),
        0xf000 if parts.digits.is_empty() => Ok("-Infinity".to_owned()),
        _ => Err(invalid(column)),
    }
}

pub(super) fn decode_array_element(bytes: &[u8]) -> Option<Value> {
    let parts = binary_parts(bytes)?;
    match (parts.sign, parts.digits.is_empty()) {
        (0xc000 | 0xd000 | 0xf000, true) => return Some(Value::Null),
        (0x0000 | 0x4000, true) => return Some(0.into()),
        (0x0000 | 0x4000, false) => {}
        _ => return None,
    }

    // The published numeric array parser uses JavaScript numbers. Recreate the
    // exact decimal mantissa so binary floating-point rounding happens once.
    let mut decimal = String::with_capacity(parts.digits.len() * 2 + 16);
    if parts.sign == 0x4000 {
        decimal.push('-');
    }
    for digit in parts.digits.chunks_exact(2) {
        let value = u16::from_be_bytes(digit.try_into().ok()?);
        if value >= 10_000 {
            return None;
        }
        write!(decimal, "{value:04}").ok()?;
    }
    let groups = i32::try_from(parts.digits.len() / 2).ok()?;
    let exponent = 4 * (i32::from(parts.weight) + 1 - groups);
    write!(decimal, "e{exponent}").ok()?;
    let number: f64 = decimal.parse().ok()?;
    if number.fract() == 0.0 {
        let integer = number.to_string();
        if let Ok(value) = integer.parse::<i64>() {
            return Some(value.into());
        }
        if let Ok(value) = integer.parse::<u64>() {
            return Some(value.into());
        }
    }
    Some(Value::from(number))
}

/// PostgreSQL's text representation of a numeric bound, including display scale.
pub(super) fn binary_text(bytes: &[u8]) -> Option<String> {
    let parts = binary_parts(bytes)?;
    match parts.sign {
        0xc000 if parts.digits.is_empty() => return Some("NaN".into()),
        0xd000 if parts.digits.is_empty() => return Some("Infinity".into()),
        0xf000 if parts.digits.is_empty() => return Some("-Infinity".into()),
        0 | 0x4000 => (),
        _ => return None,
    }
    let digits: Vec<u16> = parts
        .digits
        .chunks_exact(2)
        .map(|group| {
            let value = u16::from_be_bytes(group.try_into().ok()?);
            (value < 10_000).then_some(value)
        })
        .collect::<Option<_>>()?;
    let weight = i32::from(parts.weight);
    let digit = |position| {
        usize::try_from(weight - position)
            .ok()
            .and_then(|index| digits.get(index))
            .copied()
            .unwrap_or(0)
    };
    let mut text = String::new();
    if parts.sign == 0x4000 && digits.iter().any(|digit| *digit != 0) {
        text.push('-');
    }
    let highest = weight.max(0);
    write!(text, "{}", digit(highest)).ok()?;
    for position in (0..highest).rev() {
        write!(text, "{:04}", digit(position)).ok()?;
    }
    let scale = usize::from(parts.scale);
    if scale != 0 {
        text.push('.');
        let start = text.len();
        for position in 1..=i32::try_from(scale.div_ceil(4)).ok()? {
            write!(text, "{:04}", digit(-position)).ok()?;
        }
        text.truncate(start + scale);
    }
    Some(text)
}

struct BinaryParts<'a> {
    weight: i16,
    sign: u16,
    scale: u16,
    digits: &'a [u8],
}

fn binary_parts(bytes: &[u8]) -> Option<BinaryParts<'_>> {
    let (header, digits) = bytes.split_first_chunk::<8>()?;
    let [
        count_hi,
        count_lo,
        weight_hi,
        weight_lo,
        sign_hi,
        sign_lo,
        scale_hi,
        scale_lo,
    ] = *header;
    let count = usize::from(u16::from_be_bytes([count_hi, count_lo]));
    let scale = u16::from_be_bytes([scale_hi, scale_lo]);
    if digits.len() != count * 2 || scale > 0x3fff {
        return None;
    }
    Some(BinaryParts {
        weight: i16::from_be_bytes([weight_hi, weight_lo]),
        sign: u16::from_be_bytes([sign_hi, sign_lo]),
        scale,
        digits,
    })
}

fn invalid(column: usize) -> sqlx::Error {
    sqlx::Error::ColumnDecode {
        index: column.to_string(),
        source: "invalid PostgreSQL numeric value".into(),
    }
}
