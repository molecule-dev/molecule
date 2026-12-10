use fixed_decimal::{Decimal, Sign, SignedRoundingMode, UnsignedRoundingMode};
use icu_decimal::{
    DecimalFormatter,
    options::{DecimalFormatterOptions, GroupingStrategy},
};
use icu_experimental::{
    dimension::currency::{CurrencyCode as IcuCurrency, formatter::CurrencyFormatter},
    dimension::percent::formatter::PercentFormatter,
    dimension::units::formatter::UnitsFormatter,
    relativetime::{RelativeTimeFormatter, RelativeTimeFormatterOptions, options::Numeric},
};
use icu_list::{ListFormatter, options::ListFormatterOptions};
use icu_locale_core::Locale;
use writeable::Writeable;

use super::{
    CurrencyCode, FormatError, ListKind, NumberOptions, NumberStyle, NumberUnit, ProviderContract,
    RelativeUnit, Simple,
};

fn unit_millis(unit: RelativeUnit) -> i64 {
    match unit {
        RelativeUnit::Second => 1000,
        RelativeUnit::Minute => 60_000,
        RelativeUnit::Hour => 3_600_000,
        RelativeUnit::Day => 86_400_000,
        RelativeUnit::Week => 604_800_000,
        RelativeUnit::Month => 2_592_000_000,
        RelativeUnit::Quarter => 7_776_000_000,
        RelativeUnit::Year => 31_536_000_000,
    }
}

fn unit_formatter(
    unit: RelativeUnit,
    locale: Locale,
) -> Result<RelativeTimeFormatter, FormatError> {
    let options = RelativeTimeFormatterOptions {
        numeric: Numeric::Auto,
    };
    let prefs = locale.into();
    match unit {
        RelativeUnit::Second => RelativeTimeFormatter::try_new_long_second(prefs, options),
        RelativeUnit::Minute => RelativeTimeFormatter::try_new_long_minute(prefs, options),
        RelativeUnit::Hour => RelativeTimeFormatter::try_new_long_hour(prefs, options),
        RelativeUnit::Day => RelativeTimeFormatter::try_new_long_day(prefs, options),
        RelativeUnit::Week => RelativeTimeFormatter::try_new_long_week(prefs, options),
        RelativeUnit::Month => RelativeTimeFormatter::try_new_long_month(prefs, options),
        RelativeUnit::Quarter => RelativeTimeFormatter::try_new_long_quarter(prefs, options),
        RelativeUnit::Year => RelativeTimeFormatter::try_new_long_year(prefs, options),
    }
    .map_err(|_| FormatError::LocaleData)
}

fn automatic_unit(millis: i64) -> RelativeUnit {
    match millis.unsigned_abs() {
        0..=59_999 => RelativeUnit::Second,
        60_000..=3_599_999 => RelativeUnit::Minute,
        3_600_000..=86_399_999 => RelativeUnit::Hour,
        86_400_000..=2_591_999_999 => RelativeUnit::Day,
        2_592_000_000..=31_535_999_999 => RelativeUnit::Month,
        _ => RelativeUnit::Year,
    }
}

impl Simple {
    /// Format numbers using the current locale and the requested decimal precision.
    pub fn format_number(&self, value: f64, options: NumberOptions) -> Result<String, FormatError> {
        let locale = self.format_locale()?;
        let mut decimal: Decimal = value
            .to_string()
            .parse()
            .map_err(|_| FormatError::NonFiniteNumber)?;
        let (minimum, maximum) = digits(options)?;
        let grouping = match options.use_grouping {
            Some(false) => GroupingStrategy::Never,
            Some(true) => GroupingStrategy::Always,
            None => GroupingStrategy::Auto,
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
            NumberStyle::Currency(code) => format_currency(locale, &decimal, &formatter, code),
            NumberStyle::Unit(unit) => format_unit(locale, &decimal, &formatter, unit),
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
        // The core fallback rounds to seconds before choosing an automatic unit.
        let delta = match (self.contract, unit) {
            (ProviderContract::CoreFallback, None) => round(delta, 1000).saturating_mul(1000),
            _ => delta,
        };
        let unit = unit.unwrap_or_else(|| automatic_unit(delta));
        let amount = round(delta, unit_millis(unit));
        let format = unit_formatter(unit, self.format_locale()?)?;
        Ok(format
            .format(Decimal::from(amount))
            .write_to_string()
            .into_owned())
    }

    fn format_locale(&self) -> Result<Locale, FormatError> {
        self.locale().parse().map_err(|_| FormatError::LocaleData)
    }
}

fn digits(options: NumberOptions) -> Result<(u8, u8), FormatError> {
    let (default_minimum, default_maximum) = match options.style {
        NumberStyle::Decimal | NumberStyle::Unit(_) => (0, 3),
        NumberStyle::Percent => (0, 0),
        NumberStyle::Currency(code) => {
            let minor_units = currency_minor_units(code);
            (minor_units, minor_units)
        }
    };
    let minimum = options
        .minimum_fraction_digits
        .unwrap_or_else(|| default_minimum.min(options.maximum_fraction_digits.unwrap_or(u8::MAX)));
    let maximum = options
        .maximum_fraction_digits
        .unwrap_or(default_maximum.max(minimum));
    if minimum > maximum || maximum > 100 {
        return Err(FormatError::FractionDigits);
    }
    Ok((minimum, maximum))
}

fn currency_minor_units(code: CurrencyCode) -> u8 {
    match code.as_str() {
        "AFN" | "ALL" | "BIF" | "CLP" | "COP" | "DJF" | "GNF" | "HUF" | "IDR" | "IQD" | "IRR"
        | "ISK" | "JPY" | "KMF" | "KPW" | "KRW" | "LAK" | "LBP" | "MGA" | "MMK" | "PKR" | "PYG"
        | "RWF" | "SLL" | "SOS" | "SYP" | "UGX" | "VND" | "VUV" | "XAF" | "XOF" | "XPF" | "YER" => {
            0
        }
        "BHD" | "JOD" | "KWD" | "LYD" | "OMR" | "TND" => 3,
        "CLF" | "UYW" => 4,
        _ => 2,
    }
}

fn format_currency(
    locale: Locale,
    value: &Decimal,
    numbers: &DecimalFormatter,
    code: CurrencyCode,
) -> Result<String, FormatError> {
    let code = IcuCurrency(
        code.as_str()
            .parse()
            .map_err(|_| FormatError::InvalidCurrency)?,
    );
    let default_numbers = DecimalFormatter::try_new((&locale).into(), Default::default())
        .map_err(|_| FormatError::LocaleData)?;
    let currency = CurrencyFormatter::try_new(locale.into(), Default::default())
        .map_err(|_| FormatError::LocaleData)?;
    let mut magnitude = value.clone();
    magnitude.set_sign(Sign::None);
    let mut formatted = String::new();
    currency
        .format_fixed_decimal(&magnitude, code)
        .write_to(&mut formatted)
        .map_err(|_| FormatError::LocaleData)?;
    let grouped = default_numbers.format_to_string(&magnitude);
    let numeric = numbers.format_to_string(&magnitude);
    if grouped != numeric {
        formatted = formatted.replacen(&grouped, &numeric, 1);
    }
    if value.sign() == Sign::None {
        return Ok(formatted);
    }
    let signed = numbers.format_to_string(value);
    let (prefix, suffix) = signed.split_once(&numeric).ok_or(FormatError::LocaleData)?;
    Ok(format!("{prefix}{formatted}{suffix}"))
}

fn format_unit(
    locale: Locale,
    value: &Decimal,
    numbers: &DecimalFormatter,
    unit: NumberUnit,
) -> Result<String, FormatError> {
    let default_numbers = DecimalFormatter::try_new((&locale).into(), Default::default())
        .map_err(|_| FormatError::LocaleData)?;
    let units = UnitsFormatter::try_new(locale.into(), &unit.identifier(), Default::default())
        .map_err(|_| FormatError::LocaleData)?;
    let formatted = units
        .format_fixed_decimal(value)
        .write_to_string()
        .into_owned();
    let original_number = default_numbers.format_to_string(value);
    let requested_number = numbers.format_to_string(value);
    if original_number == requested_number {
        Ok(formatted)
    } else {
        Ok(formatted.replacen(&original_number, &requested_number, 1))
    }
}

fn round(value: i64, unit: i64) -> i64 {
    value.div_euclid(unit) + i64::from(value.rem_euclid(unit) >= unit / 2)
}
