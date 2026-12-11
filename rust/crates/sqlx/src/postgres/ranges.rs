//! Render PostgreSQL binary ranges in the published driver's text wire shape.

use std::fmt::Write as _;

use molecule_api::database::Cell;
use serde_json::Value;
use sqlx::postgres::{PgTypeInfo, PgTypeKind, PgValueFormat, PgValueRef};

use super::{binary_array, format_clock, invalid_display_value, numeric};

#[derive(Clone, Copy)]
enum Bound {
    Integer,
    BigInteger,
    Numeric,
    Date,
    Timestamp,
    UtcTimestamp,
}

#[derive(Clone, Copy)]
struct Scalar {
    bound: Bound,
    multiple: bool,
}

pub(super) struct Display {
    scalar: Scalar,
    array_element_oid: Option<u32>,
}

impl Display {
    pub(super) fn for_type(info: &PgTypeInfo) -> Option<Self> {
        match info.kind() {
            PgTypeKind::Array(element) => Some(Self {
                scalar: Scalar::for_type(element)?,
                array_element_oid: Some(element.oid()?.0),
            }),
            _ => Some(Self {
                scalar: Scalar::for_type(info)?,
                array_element_oid: None,
            }),
        }
    }

    pub(super) fn decode(self, raw: PgValueRef<'_>, index: usize) -> Result<Cell, sqlx::Error> {
        if raw.format() == PgValueFormat::Text {
            return raw
                .as_str()
                .map(|text| Cell::Text(text.to_owned()))
                .map_err(|_| invalid_display_value(index));
        }
        let bytes = raw.as_bytes().map_err(|_| invalid_display_value(index))?;
        let text = match self.array_element_oid {
            Some(oid) => binary_array::decode(bytes, oid, |element| {
                self.scalar.render(element).map(Value::String)
            })
            .and_then(|array| array.to_postgres_text()),
            None => self.scalar.render(bytes),
        };
        text.map(Cell::Text)
            .ok_or_else(|| invalid_display_value(index))
    }
}

impl Scalar {
    fn for_type(info: &PgTypeInfo) -> Option<Self> {
        let (bound, multiple) = match info.oid()?.0 {
            3904 => (Bound::Integer, false),
            3926 => (Bound::BigInteger, false),
            3906 => (Bound::Numeric, false),
            3912 => (Bound::Date, false),
            3908 => (Bound::Timestamp, false),
            3910 => (Bound::UtcTimestamp, false),
            4451 => (Bound::Integer, true),
            4536 => (Bound::BigInteger, true),
            4532 => (Bound::Numeric, true),
            4535 => (Bound::Date, true),
            4533 => (Bound::Timestamp, true),
            4534 => (Bound::UtcTimestamp, true),
            _ => return None,
        };
        Some(Self { bound, multiple })
    }

    fn render(self, mut input: &[u8]) -> Option<String> {
        let mut output = String::new();
        if self.multiple {
            let count = usize::try_from(binary_array::read_i32(&mut input)?).ok()?;
            if count > input.len() / 5 {
                return None;
            }
            output.push('{');
            for index in 0..count {
                if index > 0 {
                    output.push(',');
                }
                self.bound.write_range(frame(&mut input)?, &mut output)?;
            }
            output.push('}');
            input.is_empty().then_some(output)
        } else {
            self.bound.write_range(input, &mut output)?;
            Some(output)
        }
    }
}

impl Bound {
    fn write_range(self, input: &[u8], output: &mut String) -> Option<()> {
        const EMPTY: u8 = 1;
        const LOWER_INCLUSIVE: u8 = 2;
        const UPPER_INCLUSIVE: u8 = 4;
        const LOWER_UNBOUNDED: u8 = 8;
        const UPPER_UNBOUNDED: u8 = 16;
        let (&flags, mut bounds) = input.split_first()?;
        if flags == EMPTY && bounds.is_empty() {
            output.push_str("empty");
            return Some(());
        }
        if flags & !0x1e != 0 {
            return None;
        }
        output.push(if flags & LOWER_INCLUSIVE == 0 {
            '('
        } else {
            '['
        });
        if flags & LOWER_UNBOUNDED == 0 {
            write_bound(&self.render_bound(frame(&mut bounds)?)?, output);
        }
        output.push(',');
        if flags & UPPER_UNBOUNDED == 0 {
            write_bound(&self.render_bound(frame(&mut bounds)?)?, output);
        }
        output.push(if flags & UPPER_INCLUSIVE == 0 {
            ')'
        } else {
            ']'
        });
        bounds.is_empty().then_some(())
    }

    fn render_bound(self, bytes: &[u8]) -> Option<String> {
        match self {
            Self::Integer => Some(i32::from_be_bytes(bytes.try_into().ok()?).to_string()),
            Self::BigInteger => Some(i64::from_be_bytes(bytes.try_into().ok()?).to_string()),
            Self::Numeric => numeric::binary_text(bytes),
            Self::Date => {
                let days = i32::from_be_bytes(bytes.try_into().ok()?);
                match days {
                    i32::MIN => Some("-infinity".into()),
                    i32::MAX => Some("infinity".into()),
                    days => calendar(i64::from(days), None),
                }
            }
            Self::Timestamp | Self::UtcTimestamp => {
                let micros = i64::from_be_bytes(bytes.try_into().ok()?);
                match micros {
                    i64::MIN => Some("-infinity".into()),
                    i64::MAX => Some("infinity".into()),
                    micros => {
                        const DAY: i64 = 86_400_000_000;
                        let mut clock = format_clock(micros.rem_euclid(DAY), 0).ok()?;
                        if matches!(self, Self::UtcTimestamp) {
                            clock.push_str("+00");
                        }
                        calendar(micros.div_euclid(DAY), Some(&clock))
                    }
                }
            }
        }
    }
}

fn frame<'a>(input: &mut &'a [u8]) -> Option<&'a [u8]> {
    let size = usize::try_from(binary_array::read_i32(input)?).ok()?;
    let (value, rest) = input.split_at_checked(size)?;
    *input = rest;
    Some(value)
}

fn write_bound(value: &str, output: &mut String) {
    let quoted = value.is_empty()
        || value.chars().any(|c| {
            c.is_ascii_whitespace() || matches!(c, '[' | ']' | '(' | ')' | '"' | '\\' | ',')
        });
    if quoted {
        output.push('"');
    }
    for character in value.chars() {
        if matches!(character, '"' | '\\') {
            output.push('\\');
        }
        output.push(character);
    }
    if quoted {
        output.push('"');
    }
}

fn calendar(postgres_days: i64, clock: Option<&str>) -> Option<String> {
    // Convert days since 2000 to a proleptic Gregorian date. Native PostgreSQL
    // DATE extends beyond Chrono's representable years.
    let day = postgres_days + 10_957 + 719_468;
    let era = day.div_euclid(146_097);
    let day_in_era = day.rem_euclid(146_097);
    let year_in_era =
        (day_in_era - day_in_era / 1_460 + day_in_era / 36_524 - day_in_era / 146_096) / 365;
    let day_in_year = day_in_era - (365 * year_in_era + year_in_era / 4 - year_in_era / 100);
    let march_month = (5 * day_in_year + 2) / 153;
    let day = day_in_year - (153 * march_month + 2) / 5 + 1;
    let month = (march_month + 2) % 12 + 1;
    let year = year_in_era + era * 400 + i64::from(month <= 2);
    let display_year = if year <= 0 { 1 - year } else { year };
    let mut date = format!("{display_year:04}-{month:02}-{day:02}");
    if let Some(clock) = clock {
        write!(date, " {clock}").ok()?;
    }
    if year <= 0 {
        date.push_str(" BC");
    }
    Some(date)
}
