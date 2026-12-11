use std::fmt;

use chrono::{
    DateTime, Datelike, FixedOffset, Local, NaiveDate, NaiveDateTime, TimeZone, Timelike, Utc,
};
use icu_datetime::{
    DateTimeFormatter,
    fieldsets::{
        T, YMD, YMDE, YMDET, YMDT,
        enums::{CompositeFieldSet, DateAndTimeFieldSet, TimeFieldSet, ZoneFieldSet},
        zone::{SpecificLong, SpecificShort},
    },
    input::{
        Date, DateTime as IcuDateTime, Time, TimeZone as IcuTimeZone, UtcOffset, ZonedDateTime,
    },
    options::{TimePrecision, YearStyle},
    parts,
};
use icu_locale_core::Locale;
use icu_time::zone::IanaParser;
use molecule_api::i18n::Interpolation;
use writeable::{Part, PartsWrite, Writeable};

use crate::{DateOptions, DateStyle, DateTimeOptions, DateValue, FormatError, Simple, TimeStyle};

const MAX_JS_DATE_MILLIS: u64 = 8_640_000_000_000_000;

fn timestamp(value: DateValue<'_>) -> Result<DateTime<Utc>, FormatError> {
    let date = match value {
        DateValue::EpochMillis(value) => DateTime::from_timestamp_millis(value),
        DateValue::Iso(value) => parse_date(value),
    };
    // Chrono can represent a leap second or out-of-ECMAScript-range epoch, which Date rejects.
    date.filter(|timestamp| {
        timestamp.nanosecond() < 1_000_000_000
            && timestamp.timestamp_millis().unsigned_abs() <= MAX_JS_DATE_MILLIS
    })
    .ok_or(FormatError::InvalidDate)
}

/// Prepare a date placeholder in the caller's locale and the process time zone.
pub fn date_interpolation<'a>(
    locale: &str,
    value: impl Into<DateValue<'a>>,
) -> Result<Interpolation, FormatError> {
    let date = timestamp(value.into())?.with_timezone(&Local).date_naive();
    format_calendar_date(locale, date, DateStyle::Numeric).map(Interpolation::Text)
}

impl Simple {
    /// Format a calendar date in the current locale and the process time zone.
    pub fn format_date<'a>(
        &self,
        value: impl Into<DateValue<'a>>,
        options: DateOptions,
    ) -> Result<String, FormatError> {
        self.format_date_time(
            value,
            DateTimeOptions {
                date_style: Some(options.style),
                relative: options.relative,
                ..DateTimeOptions::default()
            },
        )
    }

    /// Format a timestamp or date input relative to now in the current locale.
    pub fn format_relative_time_value<'a>(
        &self,
        value: impl Into<DateValue<'a>>,
        unit: Option<crate::RelativeUnit>,
    ) -> Result<String, FormatError> {
        let timestamp = timestamp(value.into())?;
        self.format_relative_time(timestamp.timestamp_millis(), unit)
    }

    /// Format a date, a local time, or both using the current locale.
    pub fn format_date_time<'a>(
        &self,
        value: impl Into<DateValue<'a>>,
        options: DateTimeOptions,
    ) -> Result<String, FormatError> {
        let timestamp = timestamp(value.into())?;
        if options.relative {
            return self.format_relative_time(timestamp.timestamp_millis(), None);
        }
        let local = timestamp.with_timezone(&Local);
        match options.time_style {
            Some(style) => format_clock(
                &self.locale(),
                local.fixed_offset(),
                options.date_style,
                style,
                local_zone(),
            ),
            None => format_calendar_date(
                &self.locale(),
                local.date_naive(),
                options.date_style.unwrap_or_default(),
            ),
        }
    }
}

fn format_clock(
    locale: &str,
    local: DateTime<FixedOffset>,
    date_style: Option<DateStyle>,
    time_style: TimeStyle,
    zone: IcuTimeZone,
) -> Result<String, FormatError> {
    let locale: Locale = locale.parse().map_err(|_| FormatError::LocaleData)?;
    let date = Date::try_new_iso(local.year(), local.month() as u8, local.day() as u8)
        .map_err(|_| FormatError::InvalidDate)?;
    let time = Time::try_new(
        local.hour() as u8,
        local.minute() as u8,
        local.second() as u8,
        0,
    )
    .map_err(|_| FormatError::InvalidDate)?;
    let datetime = IcuDateTime { date, time };
    let precision = match time_style {
        TimeStyle::Short => TimePrecision::Minute,
        _ => TimePrecision::Second,
    };
    let time_fields = TimeFieldSet::T(T::medium().with_time_precision(precision));
    let date_time_fields = date_style.map(|style| match style {
        DateStyle::Full => DateAndTimeFieldSet::YMDET(YMDET::long().with_time_precision(precision)),
        style => {
            let fields = match style {
                DateStyle::Numeric => YMDT::short().with_year_style(YearStyle::Full),
                DateStyle::Short => YMDT::short(),
                DateStyle::Medium => YMDT::medium(),
                DateStyle::Long | DateStyle::Full => YMDT::long(),
            };
            DateAndTimeFieldSet::YMDT(fields.with_time_precision(precision))
        }
    });
    let zone_fields = match time_style {
        TimeStyle::Full => Some(ZoneFieldSet::SpecificLong(SpecificLong)),
        TimeStyle::Long => Some(ZoneFieldSet::SpecificShort(SpecificShort)),
        _ => None,
    };
    let fields = match (date_time_fields, zone_fields) {
        (Some(fields), Some(zone)) => CompositeFieldSet::DateTimeZone(fields.with_zone(zone)),
        (Some(fields), None) => CompositeFieldSet::DateTime(fields),
        (None, Some(zone)) => CompositeFieldSet::TimeZone(time_fields.with_zone(zone)),
        (None, None) => CompositeFieldSet::Time(time_fields),
    };
    let zone = zone
        .with_offset(UtcOffset::try_from_seconds(local.offset().local_minus_utc()).ok())
        .at_date_time_iso(datetime);
    let value = ZonedDateTime { date, time, zone };
    let language = locale.id.language.as_str();
    let presentation = match (
        language,
        locale.id.region.as_ref().map(|region| region.as_str()),
    ) {
        ("es", None | Some("ES")) => DatePresentation::Spanish {
            full_date: date_style == Some(DateStyle::Full),
            full_time: time_style == TimeStyle::Full,
        },
        ("ja", _) if time_style == TimeStyle::Full => DatePresentation::JapaneseClock,
        _ => DatePresentation::Standard,
    };
    let formatter =
        DateTimeFormatter::try_new(locale.into(), fields).map_err(|_| FormatError::LocaleData)?;
    Ok(format_intl(formatter.format(&value), presentation))
}

fn local_zone() -> IcuTimeZone {
    let zone_name = std::env::var("TZ")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| iana_time_zone::get_timezone().ok());
    zone_name.as_deref().map_or(IcuTimeZone::UNKNOWN, |name| {
        IanaParser::new().parse(name.trim_start_matches(':'))
    })
}

/// Format an already resolved calendar day using a specified locale.
pub fn format_calendar_date(
    locale: &str,
    date: NaiveDate,
    style: DateStyle,
) -> Result<String, FormatError> {
    let locale: Locale = locale.parse().map_err(|_| FormatError::LocaleData)?;
    let date = Date::try_new_iso(date.year(), date.month() as u8, date.day() as u8)
        .map_err(|_| FormatError::InvalidDate)?;
    let presentation = match (style, locale.id.language.as_str()) {
        (DateStyle::Numeric, "de" | "ja" | "nl") => DatePresentation::UnpaddedDate,
        _ => DatePresentation::Standard,
    };
    let preferences = locale.into();
    let pattern = match style {
        DateStyle::Numeric => YMD::short().with_year_style(YearStyle::Full),
        DateStyle::Short => YMD::short(),
        DateStyle::Medium => YMD::medium(),
        DateStyle::Long => YMD::long(),
        DateStyle::Full => {
            let formatter = DateTimeFormatter::try_new(preferences, YMDE::long())
                .map_err(|_| FormatError::LocaleData)?;
            return Ok(format_intl(formatter.format(&date), presentation));
        }
    };
    let formatter =
        DateTimeFormatter::try_new(preferences, pattern).map_err(|_| FormatError::LocaleData)?;
    Ok(format_intl(formatter.format(&date), presentation))
}

#[derive(Clone, Copy)]
enum DatePresentation {
    Standard,
    UnpaddedDate,
    Spanish { full_date: bool, full_time: bool },
    JapaneseClock,
}

struct IntlDateWriter {
    text: String,
    presentation: DatePresentation,
}

impl fmt::Write for IntlDateWriter {
    fn write_str(&mut self, value: &str) -> fmt::Result {
        self.text.push_str(value);
        Ok(())
    }
}

impl PartsWrite for IntlDateWriter {
    type SubPartsWrite = Self;

    fn with_part(
        &mut self,
        part: Part,
        mut write: impl FnMut(&mut Self) -> fmt::Result,
    ) -> fmt::Result {
        match (self.presentation, part) {
            (DatePresentation::UnpaddedDate, parts::DAY | parts::MONTH) => {
                self.write_unpadded(write)?;
            }
            (DatePresentation::Spanish { full_date, .. }, parts::HOUR) => {
                if let Some(date) = self.text.strip_suffix(" a las ").filter(|_| full_date) {
                    self.text.truncate(date.len());
                    self.text.push_str(", ");
                }
                self.write_unpadded(write)?;
            }
            (
                DatePresentation::Spanish {
                    full_time: true, ..
                },
                parts::TIME_ZONE_NAME,
            ) => {
                self.text.push('(');
                write(self)?;
                self.text.push(')');
            }
            (DatePresentation::JapaneseClock, parts::MINUTE | parts::SECOND) => {
                if self.text.ends_with(':') {
                    self.text.pop();
                    self.text
                        .push(if part == parts::MINUTE { '時' } else { '分' });
                }
                write(self)?;
            }
            (DatePresentation::JapaneseClock, parts::TIME_ZONE_NAME) => {
                if self.text.ends_with(' ') {
                    self.text.pop();
                    self.text.push_str("秒 ");
                }
                write(self)?;
            }
            _ => write(self)?,
        }
        Ok(())
    }
}

impl IntlDateWriter {
    fn write_unpadded(&mut self, mut write: impl FnMut(&mut Self) -> fmt::Result) -> fmt::Result {
        let start = self.text.len();
        write(self)?;
        if self.text.len() > start + 1 && self.text[start..].starts_with('0') {
            self.text.remove(start);
        }
        Ok(())
    }
}

fn format_intl(value: impl Writeable, presentation: DatePresentation) -> String {
    let mut output = IntlDateWriter {
        text: String::new(),
        presentation,
    };
    // Intl uses different literal patterns for some style combinations. Keep ICU's
    // localized date, time, and zone fields and adapt only the affected field widths and literals.
    value
        .write_to_parts(&mut output)
        .expect("String writes are infallible");
    output.text.replace('\u{202f}', " ")
}

fn parse_date(input: &str) -> Option<DateTime<Utc>> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = normalize_iso_input(trimmed);
    let candidate = normalized.as_deref().unwrap_or(trimmed);
    if let Ok(timestamp) = DateTime::parse_from_rfc3339(candidate) {
        return Some(timestamp.to_utc());
    }
    if let Ok(timestamp) = DateTime::parse_from_rfc2822(trimmed) {
        return Some(timestamp.to_utc());
    }
    // ECMAScript date-only strings default an omitted month or day to January or day one.
    let expanded = match candidate.len() {
        4 => Some(format!("{candidate}-01-01")),
        7 if candidate.as_bytes()[4] == b'-' => Some(format!("{candidate}-01")),
        _ => None,
    };
    if let Ok(date) =
        NaiveDate::parse_from_str(expanded.as_deref().unwrap_or(candidate), "%Y-%m-%d")
    {
        return date.and_hms_opt(0, 0, 0).map(|value| value.and_utc());
    }
    let local = candidate.parse::<NaiveDateTime>().ok()?;
    Local
        .from_local_datetime(&local)
        .earliest()
        .map(|value| value.to_utc())
}

fn normalize_iso_input(input: &str) -> Option<String> {
    let mut normalized = if let Some((date, time)) = input.split_once(' ')
        && date.len() == 10
        && date.as_bytes().get(4) == Some(&b'-')
        && date.as_bytes().get(7) == Some(&b'-')
    {
        format!("{date}T{time}")
    } else {
        input.to_owned()
    };
    if let Some(completed) = complete_iso_minutes(&normalized) {
        normalized = completed;
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 5 {
        let sign_idx = bytes.len() - 5;
        if matches!(bytes[sign_idx], b'+' | b'-')
            && bytes[sign_idx + 1..].iter().all(u8::is_ascii_digit)
        {
            normalized.insert(bytes.len() - 2, ':');
        }
    }
    (normalized != input).then_some(normalized)
}

fn complete_iso_minutes(input: &str) -> Option<String> {
    let (date, time) = input.split_once(['T', 't'])?;
    let (minutes, suffix) = time.split_at_checked(5)?;
    // An ISO time may end after the minutes. Chrono's datetime parsers require seconds.
    (minutes.as_bytes()[2] == b':'
        && (suffix.is_empty() || suffix.starts_with(['Z', 'z', '+', '-'])))
    .then(|| format!("{date}T{minutes}:00{suffix}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clock_styles_localize_precision_and_named_time_zones() {
        let utc = DateTime::parse_from_rfc3339("2026-04-25T10:37:42Z").unwrap();
        let paris = DateTime::parse_from_rfc3339("2026-04-25T12:37:42+02:00").unwrap();
        let utc_zone = IanaParser::new().parse("UTC");
        let paris_zone = IanaParser::new().parse("Europe/Paris");
        for (locale, local, date_style, time_style, zone, expected) in [
            ("en-US", utc, None, TimeStyle::Short, utc_zone, "10:37 AM"),
            (
                "en-US",
                utc,
                None,
                TimeStyle::Medium,
                utc_zone,
                "10:37:42 AM",
            ),
            (
                "en-US",
                utc,
                None,
                TimeStyle::Long,
                utc_zone,
                "10:37:42 AM UTC",
            ),
            (
                "fr-FR",
                utc,
                None,
                TimeStyle::Full,
                utc_zone,
                "10:37:42 temps universel coordonné",
            ),
            (
                "en-US",
                utc,
                Some(DateStyle::Short),
                TimeStyle::Short,
                utc_zone,
                "4/25/26, 10:37 AM",
            ),
            (
                "fr-FR",
                utc,
                Some(DateStyle::Medium),
                TimeStyle::Medium,
                utc_zone,
                "25 avr. 2026, 10:37:42",
            ),
            (
                "en-US",
                paris,
                Some(DateStyle::Full),
                TimeStyle::Full,
                paris_zone,
                "Saturday, April 25, 2026 at 12:37:42 PM Central European Summer Time",
            ),
        ] {
            let formatted = format_clock(locale, local, date_style, time_style, zone).unwrap();
            assert_eq!(formatted, expected);
        }
    }
}
