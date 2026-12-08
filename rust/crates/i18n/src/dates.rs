use chrono::{DateTime, Datelike, Local, NaiveDate, NaiveDateTime, TimeZone, Utc};
use icu_datetime::{
    DateTimeFormatter,
    fieldsets::{YMD, YMDE},
    input::Date,
    options::YearStyle,
};
use icu_locale_core::Locale;
use writeable::Writeable;

use crate::{FormatError, Simple};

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

impl DateValue<'_> {
    fn timestamp(self) -> Result<DateTime<Utc>, FormatError> {
        let date = match self {
            Self::EpochMillis(value) => DateTime::from_timestamp_millis(value),
            Self::Iso(value) => parse_date(value),
        };
        date.ok_or(FormatError::InvalidDate)
    }
}

impl Simple {
    /// Format a calendar date in the current locale and the process time zone.
    pub fn format_date<'a>(
        &self,
        value: impl Into<DateValue<'a>>,
        options: DateOptions,
    ) -> Result<String, FormatError> {
        let timestamp = value.into().timestamp()?;
        if options.relative {
            return self.format_relative_time(timestamp.timestamp_millis(), None);
        }
        format_calendar_date(
            &self.locale(),
            timestamp.with_timezone(&Local).date_naive(),
            options.style,
        )
    }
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
    if let Ok(date) = NaiveDate::parse_from_str(input, "%Y-%m-%d") {
        return date.and_hms_opt(0, 0, 0).map(|value| value.and_utc());
    }
    let local = input.parse::<NaiveDateTime>().ok()?;
    Local
        .from_local_datetime(&local)
        .earliest()
        .map(|value| value.to_utc())
}
