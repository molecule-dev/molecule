use sqlx::Decode;
use sqlx::postgres::{PgValueFormat, PgValueRef, Postgres};
use sqlx::types::BigDecimal;

pub(super) fn decode(raw: PgValueRef<'_>, column: usize) -> Result<String, sqlx::Error> {
    if raw.format() == PgValueFormat::Text {
        return raw.as_str().map(str::to_owned).map_err(|_| invalid(column));
    }

    let bytes = raw.as_bytes().map_err(|_| invalid(column))?;
    let [
        count_hi,
        count_lo,
        _,
        _,
        sign_hi,
        sign_lo,
        scale_hi,
        scale_lo,
        rest @ ..,
    ] = bytes
    else {
        return Err(invalid(column));
    };
    let count = usize::from(u16::from_be_bytes([*count_hi, *count_lo]));
    let scale = u16::from_be_bytes([*scale_hi, *scale_lo]);
    if rest.len() != count * 2 || scale > 0x3fff {
        return Err(invalid(column));
    }

    match u16::from_be_bytes([*sign_hi, *sign_lo]) {
        // PostgreSQL records the display scale separately from its base-10000 digits.
        // The driver's BigDecimal conversion preserves the digits but drops that scale.
        0x0000 | 0x4000 => <BigDecimal as Decode<Postgres>>::decode(raw)
            .map(|value| value.with_scale(i64::from(scale)).to_plain_string())
            .map_err(|_| invalid(column)),
        0xc000 if count == 0 => Ok("NaN".to_owned()),
        0xd000 if count == 0 => Ok("Infinity".to_owned()),
        0xf000 if count == 0 => Ok("-Infinity".to_owned()),
        _ => Err(invalid(column)),
    }
}

fn invalid(column: usize) -> sqlx::Error {
    sqlx::Error::ColumnDecode {
        index: column.to_string(),
        source: "invalid PostgreSQL numeric value".into(),
    }
}
