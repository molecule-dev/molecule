//! Typed spreadsheet expressions and incremental A1 worksheets.

mod evaluator;
mod functions;
mod parser;
mod sheet;

use std::{cmp::Ordering, fmt};

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::middleware::validation::{coerce_numeric_text, trim_coercion_whitespace};

const EXCEL_EPOCH_MS: i64 = -2_209_161_600_000;
const MILLIS_PER_DAY: f64 = 86_400_000.0;

pub use evaluator::{EvaluateOptions, evaluate};
pub use functions::BUILTIN_FUNCTION_NAMES;
pub use parser::{Ast, Binary, ParseError, PublicToken, TokenKind, Unary, parse_formula, tokenize};
pub use sheet::{Config, GraphOrder, Sheet, collect_references, precedents, topological_sort};

/// Return `true` when `value` is a formula error.
pub const fn is_error(value: &Value) -> bool {
    matches!(value, Value::Error(_))
}

/// Return the first formula error found in `values`, if any.
pub fn first_error<'a>(values: impl IntoIterator<Item = &'a Value>) -> Option<Error> {
    values.into_iter().find_map(|value| match value {
        Value::Error(error) => Some(*error),
        _ => None,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    DivisionByZero,
    Value,
    Reference,
    Name,
    Number,
    Missing,
    Circular,
}

impl Error {
    pub const fn code(self) -> &'static str {
        match self {
            Self::DivisionByZero => "#DIV/0!",
            Self::Value => "#VALUE!",
            Self::Reference => "#REF!",
            Self::Name => "#NAME?",
            Self::Number => "#NUM!",
            Self::Missing => "#N/A",
            Self::Circular => "#CIRC!",
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}
impl std::error::Error for Error {}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Value {
    #[default]
    Empty,
    Number(f64),
    Text(String),
    Boolean(bool),
    Date(DateTime<Utc>),
    Error(Error),
}

impl Value {
    pub fn number(&self) -> Result<f64, Error> {
        match self {
            Self::Empty => Ok(0.0),
            Self::Number(n) if n.is_finite() => Ok(*n),
            Self::Number(_) => Err(Error::Number),
            Self::Text(text) => {
                let number = coerce_numeric_text(text);
                number.is_finite().then_some(number).ok_or(Error::Value)
            }
            Self::Boolean(flag) => Ok(f64::from(u8::from(*flag))),
            Self::Date(date) => Ok(date_to_serial(*date)),
            Self::Error(error) => Err(*error),
        }
    }

    pub fn text(&self) -> Result<String, Error> {
        match self {
            Self::Empty => Ok(String::new()),
            Self::Number(n) if n.is_finite() => {
                Ok(ryu_js::Buffer::new().format_finite(*n).to_owned())
            }
            Self::Number(_) => Err(Error::Number),
            Self::Text(text) => Ok(text.clone()),
            Self::Boolean(flag) => Ok(if *flag { "TRUE" } else { "FALSE" }.into()),
            Self::Date(date) => Ok(date.to_rfc3339_opts(SecondsFormat::Millis, true)),
            Self::Error(error) => Err(*error),
        }
    }

    pub fn boolean(&self) -> Result<bool, Error> {
        match self {
            Self::Empty => Ok(false),
            Self::Boolean(value) => Ok(*value),
            Self::Number(n) if n.is_finite() => Ok(*n != 0.0),
            Self::Text(value) => match trim_coercion_whitespace(&value.to_uppercase()) {
                "TRUE" => Ok(true),
                "FALSE" => Ok(false),
                _ => Err(Error::Value),
            },
            Self::Error(error) => Err(*error),
            _ => Err(Error::Value),
        }
    }
}

pub fn compare(left: &Value, right: &Value) -> Result<Ordering, Error> {
    if let Value::Error(error) = left {
        return Err(*error);
    }
    if let Value::Error(error) = right {
        return Err(*error);
    }
    match (left, right) {
        (Value::Text(left), Value::Text(right)) => {
            let left = left.to_uppercase();
            let right = right.to_uppercase();
            Ok(left.encode_utf16().cmp(right.encode_utf16()))
        }
        (Value::Text(_), _) => Ok(Ordering::Greater),
        (Value::Date(_), _) => left
            .number()?
            .partial_cmp(&right.number()?)
            .ok_or(Error::Value),
        (_, Value::Text(_)) => Ok(Ordering::Less),
        _ => left
            .number()?
            .partial_cmp(&right.number()?)
            .ok_or(Error::Value),
    }
}

pub fn date_to_serial(date: DateTime<Utc>) -> f64 {
    (date.timestamp_millis() - EXCEL_EPOCH_MS) as f64 / MILLIS_PER_DAY
}

pub fn serial_to_date(serial: f64) -> Result<DateTime<Utc>, Error> {
    let millis = EXCEL_EPOCH_MS as f64 + serial * MILLIS_PER_DAY;
    if !millis.is_finite() || millis.abs() > 8.64e15 {
        return Err(Error::Number);
    }
    DateTime::from_timestamp_millis(millis as i64).ok_or(Error::Number)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Cell {
    pub col: u32,
    pub row: u32,
}

impl Cell {
    pub fn parse(reference: &str) -> Option<Self> {
        let input = reference.strip_prefix('$').unwrap_or(reference);
        let end = input.bytes().take_while(u8::is_ascii_alphabetic).count();
        if end == 0 {
            return None;
        }
        let col = Self::column_index(&input[..end])?;
        let row = input[end..].strip_prefix('$').unwrap_or(&input[end..]);
        if row.is_empty() || !row.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        Some(Self {
            col,
            row: u32::try_from(row.parse::<u64>().ok()?.checked_sub(1)?).ok()?,
        })
    }

    /// Convert ASCII column letters to a zero-based column index.
    pub fn column_index(letters: &str) -> Option<u32> {
        let number = letters.bytes().try_fold(0u64, |index, byte| {
            byte.is_ascii_alphabetic().then_some(())?;
            index
                .checked_mul(26)?
                .checked_add(u64::from(byte.to_ascii_uppercase() - b'A' + 1))
        })?;
        u32::try_from(number.checked_sub(1)?).ok()
    }

    /// Format a zero-based column index using uppercase A1 column letters.
    pub fn column_letters(index: u32) -> String {
        let mut number = u64::from(index) + 1;
        let mut letters = Vec::new();
        while number > 0 {
            number -= 1;
            letters.push(char::from(b'A' + (number % 26) as u8));
            number /= 26;
        }
        letters.into_iter().rev().collect()
    }

    /// Format a stable zero-based coordinate key.
    pub fn key(self) -> String {
        format!("{},{}", self.col, self.row)
    }
}

impl fmt::Display for Cell {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "{}{}",
            Self::column_letters(self.col),
            u64::from(self.row) + 1
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Range {
    pub start: Cell,
    pub end: Cell,
}

impl Range {
    /// Parse and normalize an inclusive A1 range.
    pub fn parse(reference: &str) -> Option<Self> {
        let (start, end) = reference.split_once(':')?;
        Some(Self::new(Cell::parse(start)?, Cell::parse(end)?))
    }

    pub fn new(a: Cell, b: Cell) -> Self {
        Self {
            start: Cell {
                col: a.col.min(b.col),
                row: a.row.min(b.row),
            },
            end: Cell {
                col: a.col.max(b.col),
                row: a.row.max(b.row),
            },
        }
    }

    pub fn cells(self) -> Result<impl Iterator<Item = Cell>, Error> {
        if self.start.row > self.end.row || self.start.col > self.end.col {
            return Err(Error::Reference);
        }
        let size = (u64::from(self.end.col) - u64::from(self.start.col) + 1)
            .saturating_mul(u64::from(self.end.row) - u64::from(self.start.row) + 1);
        if size > 32_768 {
            return Err(Error::Reference);
        }
        Ok((self.start.row..=self.end.row)
            .flat_map(move |row| (self.start.col..=self.end.col).map(move |col| Cell { col, row })))
    }
}
