use std::{borrow::Cow, fmt, str::FromStr};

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
    Unit(NumberUnit),
}

/// A sanctioned Intl unit identifier, including a unit per another unit.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct NumberUnit {
    numerator: &'static str,
    denominator: Option<&'static str>,
}

impl NumberUnit {
    pub fn identifier(self) -> Cow<'static, str> {
        self.denominator.map_or_else(
            || self.numerator.into(),
            |denominator| format!("{}-per-{denominator}", self.numerator).into(),
        )
    }
}

impl FromStr for NumberUnit {
    type Err = FormatError;

    fn from_str(value: &str) -> Result<Self, FormatError> {
        let (numerator, denominator) = value
            .split_once("-per-")
            .map_or((value, None), |(numerator, denominator)| {
                (numerator, Some(denominator))
            });
        Ok(Self {
            numerator: sanctioned_unit(numerator)?,
            denominator: denominator.map(sanctioned_unit).transpose()?,
        })
    }
}

fn sanctioned_unit(unit: &str) -> Result<&'static str, FormatError> {
    // ECMA-402 sanctioned simple unit identifiers used by Intl.NumberFormat.
    const UNITS: &[&str] = &[
        "acre",
        "bit",
        "byte",
        "celsius",
        "centimeter",
        "day",
        "degree",
        "fahrenheit",
        "fluid-ounce",
        "foot",
        "gallon",
        "gigabit",
        "gigabyte",
        "gram",
        "hectare",
        "hour",
        "inch",
        "kilobit",
        "kilobyte",
        "kilogram",
        "kilometer",
        "liter",
        "megabit",
        "megabyte",
        "meter",
        "microsecond",
        "mile",
        "mile-scandinavian",
        "milliliter",
        "millimeter",
        "millisecond",
        "minute",
        "month",
        "nanosecond",
        "ounce",
        "percent",
        "petabyte",
        "pound",
        "second",
        "stone",
        "terabit",
        "terabyte",
        "week",
        "yard",
        "year",
    ];
    UNITS
        .iter()
        .copied()
        .find(|candidate| *candidate == unit)
        .ok_or(FormatError::InvalidUnit)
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
    InvalidUnit,
}

impl fmt::Display for FormatError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::LocaleData => "Locale formatting data is unavailable.",
            Self::NonFiniteNumber => "Number formatting requires a finite value.",
            Self::FractionDigits => "Number formatting received invalid fraction digits.",
            Self::InvalidDate => "Date formatting received an invalid timestamp.",
            Self::InvalidCurrency => "Currency formatting requires a three-letter currency code.",
            Self::InvalidUnit => "Unit formatting requires a sanctioned unit identifier.",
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
