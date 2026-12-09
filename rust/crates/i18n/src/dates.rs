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
};
use icu_locale_core::Locale;
use icu_time::zone::IanaParser;
use writeable::Writeable;

use crate::{DateOptions, DateStyle, DateTimeOptions, DateValue, FormatError, Simple, TimeStyle};

fn timestamp(value: DateValue<'_>) -> Result<DateTime<Utc>, FormatError> {
    let date = match value {
        DateValue::EpochMillis(value) => DateTime::from_timestamp_millis(value),
        DateValue::Iso(value) => parse_date(value),
    };
    date.ok_or(FormatError::InvalidDate)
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
    let formatter =
        DateTimeFormatter::try_new(locale.into(), fields).map_err(|_| FormatError::LocaleData)?;
    Ok(formatter.format(&value).write_to_string().into_owned())
}

fn local_zone() -> IcuTimeZone {
    let zone_name = std::env::var("TZ")
        .ok()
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
    let preferences = locale.into();
    let pattern = match style {
        DateStyle::Numeric => YMD::short().with_year_style(YearStyle::Full),
        DateStyle::Short => YMD::short(),
        DateStyle::Medium => YMD::medium(),
        DateStyle::Long => YMD::long(),
        DateStyle::Full => {
            let formatter = DateTimeFormatter::try_new(preferences, YMDE::long())
                .map_err(|_| FormatError::LocaleData)?;
            return Ok(formatter.format(&date).write_to_string().into_owned());
        }
    };
    let formatter =
        DateTimeFormatter::try_new(preferences, pattern).map_err(|_| FormatError::LocaleData)?;
    Ok(formatter.format(&date).write_to_string().into_owned())
}

fn parse_date(input: &str) -> Option<DateTime<Utc>> {
    if let Ok(timestamp) = DateTime::parse_from_rfc3339(input) {
        return Some(timestamp.to_utc());
    }
    // ECMAScript date-only strings default an omitted month or day to January or day one.
    let expanded = match input.len() {
        4 => Some(format!("{input}-01-01")),
        7 if input.as_bytes()[4] == b'-' => Some(format!("{input}-01")),
        _ => None,
    };
    if let Ok(date) = NaiveDate::parse_from_str(expanded.as_deref().unwrap_or(input), "%Y-%m-%d") {
        return date.and_hms_opt(0, 0, 0).map(|value| value.and_utc());
    }
    let local = input.parse::<NaiveDateTime>().ok()?;
    Local
        .from_local_datetime(&local)
        .earliest()
        .map(|value| value.to_utc())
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
            assert_eq!(formatted.replace(['\u{a0}', '\u{202f}'], " "), expected);
        }
    }
}
