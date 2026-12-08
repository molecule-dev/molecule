use std::fmt;

use fixed_decimal::{Decimal, SignedRoundingMode, UnsignedRoundingMode};
use icu_decimal::{
    DecimalFormatter,
    options::{DecimalFormatterOptions, GroupingStrategy},
};
use icu_experimental::{
    dimension::percent::formatter::PercentFormatter,
    relativetime::{RelativeTimeFormatter, RelativeTimeFormatterOptions, options::Numeric},
};
use icu_list::{ListFormatter, options::ListFormatterOptions};
use icu_locale_core::Locale;
use writeable::Writeable;

use super::Simple;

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

impl RelativeUnit {
    fn millis(self) -> i64 {
        match self {
            Self::Second => 1000,
            Self::Minute => 60_000,
            Self::Hour => 3_600_000,
            Self::Day => 86_400_000,
            Self::Week => 604_800_000,
            Self::Month => 2_592_000_000,
            Self::Quarter => 7_776_000_000,
            Self::Year => 31_536_000_000,
        }
    }

    fn formatter(self, locale: Locale) -> Result<RelativeTimeFormatter, FormatError> {
        let options = RelativeTimeFormatterOptions {
            numeric: Numeric::Auto,
        };
        let prefs = locale.into();
        match self {
            Self::Second => RelativeTimeFormatter::try_new_long_second(prefs, options),
            Self::Minute => RelativeTimeFormatter::try_new_long_minute(prefs, options),
            Self::Hour => RelativeTimeFormatter::try_new_long_hour(prefs, options),
            Self::Day => RelativeTimeFormatter::try_new_long_day(prefs, options),
            Self::Week => RelativeTimeFormatter::try_new_long_week(prefs, options),
            Self::Month => RelativeTimeFormatter::try_new_long_month(prefs, options),
            Self::Quarter => RelativeTimeFormatter::try_new_long_quarter(prefs, options),
            Self::Year => RelativeTimeFormatter::try_new_long_year(prefs, options),
        }
        .map_err(|_| FormatError::LocaleData)
    }

    fn automatic(millis: i64) -> Self {
        match millis.unsigned_abs() {
            0..=59_999 => Self::Second,
            60_000..=3_599_999 => Self::Minute,
            3_600_000..=86_399_999 => Self::Hour,
            86_400_000..=2_591_999_999 => Self::Day,
            2_592_000_000..=31_535_999_999 => Self::Month,
            _ => Self::Year,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FormatError {
    LocaleData,
    NonFiniteNumber,
    FractionDigits,
    InvalidDate,
}

impl fmt::Display for FormatError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::LocaleData => "Locale formatting data is unavailable.",
            Self::NonFiniteNumber => "Number formatting requires a finite value.",
            Self::FractionDigits => "Number formatting received invalid fraction digits.",
            Self::InvalidDate => "Date formatting received an invalid timestamp.",
        })
    }
}

impl std::error::Error for FormatError {}

impl Simple {
    /// Format numbers using the current locale and the requested decimal precision.
    pub fn format_number(&self, value: f64, options: NumberOptions) -> Result<String, FormatError> {
        let locale = self.format_locale()?;
        let mut decimal: Decimal = value
            .to_string()
            .parse()
            .map_err(|_| FormatError::NonFiniteNumber)?;
        let (minimum, maximum) = options.digits()?;
        let grouping = if options.use_grouping == Some(false) {
            GroupingStrategy::Never
        } else {
            GroupingStrategy::Auto
        };
        let formatter =
            DecimalFormatter::try_new((&locale).into(), DecimalFormatterOptions::from(grouping))
                .map_err(|_| FormatError::LocaleData)?;
        if options.style == NumberStyle::Percent {
            decimal.multiply_pow10(2);
        }
        decimal.round_with_mode(
            -i16::from(maximum),
            SignedRoundingMode::Unsigned(UnsignedRoundingMode::HalfExpand),
        );
        decimal.trim_start();
        decimal.trim_end();
        decimal.pad_end(-i16::from(minimum));
        match options.style {
            NumberStyle::Decimal => Ok(formatter.format_to_string(&decimal)),
            NumberStyle::Percent => {
                let format = PercentFormatter::try_new_with_decimal_formatter(
                    locale.into(),
                    formatter,
                    Default::default(),
                )
                .map_err(|_| FormatError::LocaleData)?;
                Ok(format.format(&decimal).write_to_string().into_owned())
            }
        }
    }

    /// Format list conjunctions, disjunctions or units using the active locale.
    pub fn format_list<S: AsRef<str>>(&self, values: &[S], kind: ListKind) -> String {
        let items = values.iter().map(AsRef::as_ref);
        let result = self.format_locale().and_then(|locale| {
            let prefs = locale.into();
            let options = ListFormatterOptions::default();
            match kind {
                ListKind::Conjunction => ListFormatter::try_new_and(prefs, options),
                ListKind::Disjunction => ListFormatter::try_new_or(prefs, options),
                ListKind::Unit => ListFormatter::try_new_unit(prefs, options),
            }
            .map_err(|_| FormatError::LocaleData)
        });
        match result {
            Ok(formatter) => formatter.format_to_string(items),
            Err(_) => items.collect::<Vec<_>>().join(", "),
        }
    }

    /// Format a timestamp relative to the current time in the active locale.
    pub fn format_relative_time(
        &self,
        timestamp_ms: i64,
        unit: Option<RelativeUnit>,
    ) -> Result<String, FormatError> {
        self.format_relative_time_at(timestamp_ms, chrono::Utc::now().timestamp_millis(), unit)
    }

    /// Format a time difference from an explicit reference timestamp.
    pub fn format_relative_time_at(
        &self,
        timestamp_ms: i64,
        reference_ms: i64,
        unit: Option<RelativeUnit>,
    ) -> Result<String, FormatError> {
        let delta = timestamp_ms.saturating_sub(reference_ms);
        let unit = unit.unwrap_or_else(|| RelativeUnit::automatic(delta));
        let amount = round(delta, unit.millis());
        let format = unit.formatter(self.format_locale()?)?;
        Ok(format
            .format(Decimal::from(amount))
            .write_to_string()
            .into_owned())
    }

    fn format_locale(&self) -> Result<Locale, FormatError> {
        self.locale().parse().map_err(|_| FormatError::LocaleData)
    }
}

impl NumberOptions {
    fn digits(self) -> Result<(u8, u8), FormatError> {
        let minimum = self.minimum_fraction_digits.unwrap_or(0);
        let maximum = self.maximum_fraction_digits.unwrap_or_else(|| {
            let default = if self.style == NumberStyle::Decimal {
                3
            } else {
                0
            };
            minimum.max(default)
        });
        if minimum > maximum || maximum > 100 {
            return Err(FormatError::FractionDigits);
        }
        Ok((minimum, maximum))
    }
}

fn round(value: i64, unit: i64) -> i64 {
    value.div_euclid(unit) + i64::from(value.rem_euclid(unit) >= unit / 2)
}
