use std::{fmt, str::FromStr};

use chrono::{DateTime, TimeZone};
use serde::{Deserialize, Serialize};

use super::Translations;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Ltr,
    Rtl,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocaleConfig {
    pub code: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<Direction>,
    #[serde(default)]
    pub translations: Translations,
}

#[derive(Debug, Eq, PartialEq)]
pub struct UnknownLocale(pub String);

impl fmt::Display for UnknownLocale {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "Locale \"{}\" not found", self.0)
    }
}

impl std::error::Error for UnknownLocale {}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum ListKind {
    #[default]
    Conjunction,
    Disjunction,
    Unit,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum NumberStyle {
    #[default]
    Decimal,
    Percent,
    Currency(CurrencyCode),
}

/// A case-normalized three-letter currency code.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CurrencyCode([u8; 3]);

impl CurrencyCode {
    pub fn as_str(&self) -> &str {
        std::str::from_utf8(&self.0).expect("validated currency code")
    }
}

impl FromStr for CurrencyCode {
    type Err = FormatError;

    fn from_str(value: &str) -> Result<Self, FormatError> {
        let mut code: [u8; 3] = value
            .as_bytes()
            .try_into()
            .map_err(|_| FormatError::InvalidCurrency)?;
        if !code.iter().all(u8::is_ascii_alphabetic) {
            return Err(FormatError::InvalidCurrency);
        }
        code.make_ascii_uppercase();
        Ok(Self(code))
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct NumberOptions {
    pub style: NumberStyle,
    pub minimum_fraction_digits: Option<u8>,
    pub maximum_fraction_digits: Option<u8>,
    pub use_grouping: Option<bool>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RelativeUnit {
    Second,
    Minute,
    Hour,
    Day,
    Week,
    Month,
    Quarter,
    Year,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FormatError {
    LocaleData,
    NonFiniteNumber,
    FractionDigits,
    InvalidDate,
    InvalidCurrency,
}

impl fmt::Display for FormatError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::LocaleData => "Locale formatting data is unavailable.",
            Self::NonFiniteNumber => "Number formatting requires a finite value.",
            Self::FractionDigits => "Number formatting received invalid fraction digits.",
            Self::InvalidDate => "Date formatting received an invalid timestamp.",
            Self::InvalidCurrency => "Currency formatting requires a three-letter currency code.",
        })
    }
}

impl std::error::Error for FormatError {}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum DateStyle {
    #[default]
    Numeric,
    Short,
    Medium,
    Long,
    Full,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct DateOptions {
    pub style: DateStyle,
    pub relative: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TimeStyle {
    Short,
    Medium,
    Long,
    Full,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct DateTimeOptions {
    pub date_style: Option<DateStyle>,
    pub time_style: Option<TimeStyle>,
    pub relative: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DateValue<'a> {
    EpochMillis(i64),
    Iso(&'a str),
}

impl From<i64> for DateValue<'_> {
    fn from(value: i64) -> Self {
        Self::EpochMillis(value)
    }
}

impl<'a> From<&'a str> for DateValue<'a> {
    fn from(value: &'a str) -> Self {
        Self::Iso(value)
    }
}

impl<Tz: TimeZone> From<DateTime<Tz>> for DateValue<'_> {
    fn from(value: DateTime<Tz>) -> Self {
        Self::EpochMillis(value.timestamp_millis())
    }
}
