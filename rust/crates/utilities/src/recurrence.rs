//! UTC recurrence rules with bounded occurrence expansion.

use std::collections::BTreeSet;
use std::fmt;
use std::num::NonZeroU32;

use chrono::{DateTime, Datelike, Days, Months, NaiveDate, Utc, Weekday as ChronoWeekday};
use serde::{Deserialize, Serialize};

const MAX_RETURNED: usize = 1000;
const MAX_BLOCKS: u64 = 100_000;

/// Supported iCalendar frequency names.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Frequency {
    Daily,
    Weekly,
    Monthly,
    Yearly,
}

/// Two-letter weekday codes in ISO week order.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Weekday {
    Mo,
    Tu,
    We,
    Th,
    Fr,
    Sa,
    Su,
}

impl From<ChronoWeekday> for Weekday {
    fn from(day: ChronoWeekday) -> Self {
        match day {
            ChronoWeekday::Mon => Self::Mo,
            ChronoWeekday::Tue => Self::Tu,
            ChronoWeekday::Wed => Self::We,
            ChronoWeekday::Thu => Self::Th,
            ChronoWeekday::Fri => Self::Fr,
            ChronoWeekday::Sat => Self::Sa,
            ChronoWeekday::Sun => Self::Su,
        }
    }
}

/// An event's seed, repeat interval, selectors, and optional termination.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    pub frequency: Frequency,
    pub start_date: DateTime<Utc>,
    pub interval: Option<NonZeroU32>,
    #[serde(default)]
    pub by_day: Vec<Weekday>,
    #[serde(default)]
    pub by_month_day: Vec<i8>,
    #[serde(default)]
    pub by_month: Vec<u8>,
    pub count: Option<NonZeroU32>,
    pub until: Option<DateTime<Utc>>,
}

/// An inclusive lower bound and exclusive upper bound for expansion.
#[derive(Debug, Deserialize, Serialize)]
pub struct Window {
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
}

/// Cap on the occurrences returned from the requested window.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OccurrenceOptions {
    pub max_occurrences: Option<usize>,
}

/// Malformed selectors or dates outside the supported calendar.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RuleError {
    InvalidWeekdays,
    InvalidMonthDays,
    InvalidMonths,
    DateOverflow,
}

impl fmt::Display for RuleError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidWeekdays => "recurrence weekday selectors must be distinct",
            Self::InvalidMonthDays => "recurrence month-day selectors must be distinct and between -31 and 31, excluding zero",
            Self::InvalidMonths => "recurrence month selectors must be distinct and between 1 and 12",
            Self::DateOverflow => "recurrence is outside the representable UTC calendar",
        })
    }
}

impl std::error::Error for RuleError {}

/// Reject duplicate or invalid day and month selectors.
pub fn validate(rule: &Rule) -> Result<(), RuleError> {
    if !distinct(&rule.by_day) {
        return Err(RuleError::InvalidWeekdays);
    }
    if !distinct(&rule.by_month_day)
        || rule
            .by_month_day
            .iter()
            .any(|&day| day == 0 || !(-31..=31).contains(&day))
    {
        return Err(RuleError::InvalidMonthDays);
    }
    if !distinct(&rule.by_month) || rule.by_month.iter().any(|month| !(1..=12).contains(month)) {
        return Err(RuleError::InvalidMonths);
    }
    Ok(())
}

/// Find the first occurrence at or after the lower bound.
pub fn next_occurrence(
    rule: &Rule,
    after: Option<DateTime<Utc>>,
    options: &OccurrenceOptions,
) -> Result<Option<DateTime<Utc>>, RuleError> {
    validate(rule)?;
    if options.max_occurrences == Some(0) {
        return Ok(None);
    }
    let occurrences = collect(rule, after.unwrap_or(rule.start_date), None, 1)?;
    Ok(occurrences.into_iter().next())
}

/// Find occurrences within a half-open window in chronological order.
pub fn expand_occurrences(
    rule: &Rule,
    window: &Window,
    options: &OccurrenceOptions,
) -> Result<Vec<DateTime<Utc>>, RuleError> {
    validate(rule)?;
    if window.end <= window.start {
        return Ok(Vec::new());
    }
    let count = options.max_occurrences.unwrap_or(MAX_RETURNED).max(1);
    collect(rule, window.start, Some(window.end), count)
}

fn distinct<T: Ord>(values: &[T]) -> bool {
    values.iter().collect::<BTreeSet<_>>().len() == values.len()
}

fn collect(
    rule: &Rule,
    lower: DateTime<Utc>,
    upper: Option<DateTime<Utc>>,
    cap: usize,
) -> Result<Vec<DateTime<Utc>>, RuleError> {
    let seed = rule.start_date;
    let interval = u64::from(rule.interval.unwrap_or(NonZeroU32::MIN).get());
    let mut weekly = rule.by_day.clone();
    if weekly.is_empty() {
        weekly.push(seed.weekday().into());
    }
    weekly.sort_unstable();
    let mut months = rule.by_month.clone();
    if months.is_empty() {
        months.push(seed.month() as u8);
    }
    months.sort_unstable();
    let day = [seed.day() as i8];
    let days = if rule.by_month_day.is_empty() {
        &day[..]
    } else {
        &rule.by_month_day
    };
    let mut emitted = 0;
    let mut result = Vec::new();
    for block in 0..MAX_BLOCKS {
        let step = block * interval;
        let mut dates = Vec::new();
        match rule.frequency {
            Frequency::Daily => dates.push(add_days(seed, step)?),
            Frequency::Weekly => {
                let offset = u64::from(seed.weekday().num_days_from_monday());
                let anchor = seed
                    .checked_sub_days(Days::new(offset))
                    .ok_or(RuleError::DateOverflow)?;
                for day in &weekly {
                    dates.push(add_days(anchor, step * 7 + *day as u64)?);
                }
            }
            Frequency::Monthly => {
                let month = i64::from(seed.year()) * 12 + i64::from(seed.month0()) + step as i64;
                let year =
                    i32::try_from(month.div_euclid(12)).map_err(|_| RuleError::DateOverflow)?;
                month_dates(
                    seed,
                    year,
                    month.rem_euclid(12) as u32 + 1,
                    days,
                    &rule.by_day,
                    &mut dates,
                )?;
            }
            Frequency::Yearly => {
                let year = i32::try_from(i64::from(seed.year()) + step as i64)
                    .map_err(|_| RuleError::DateOverflow)?;
                for &month in &months {
                    month_dates(seed, year, u32::from(month), days, &rule.by_day, &mut dates)?;
                }
            }
        }
        for date in dates {
            if date < seed {
                continue;
            }
            if rule.until.is_some_and(|until| date > until) || upper.is_some_and(|end| date >= end)
            {
                return Ok(result);
            }
            emitted += 1;
            if date >= lower {
                result.push(date);
                if result.len() >= cap {
                    return Ok(result);
                }
            }
            if rule.count.is_some_and(|count| emitted >= count.get()) {
                return Ok(result);
            }
        }
    }
    Ok(result)
}

fn add_days(time: DateTime<Utc>, days: u64) -> Result<DateTime<Utc>, RuleError> {
    time.checked_add_days(Days::new(days))
        .ok_or(RuleError::DateOverflow)
}

fn month_dates(
    seed: DateTime<Utc>,
    year: i32,
    month: u32,
    days: &[i8],
    weekdays: &[Weekday],
    dates: &mut Vec<DateTime<Utc>>,
) -> Result<(), RuleError> {
    let last = NaiveDate::from_ymd_opt(year, month, 1)
        .and_then(|date| date.checked_add_months(Months::new(1)))
        .and_then(|date| date.pred_opt())
        .ok_or(RuleError::DateOverflow)?;
    let end = last.day() as i8;
    let start = dates.len();
    for &day in days {
        let resolved = if day < 0 { end + day + 1 } else { day };
        if !(1..=end).contains(&resolved) {
            continue;
        }
        let date =
            NaiveDate::from_ymd_opt(year, month, resolved as u32).ok_or(RuleError::DateOverflow)?;
        if weekdays.is_empty() || weekdays.contains(&date.weekday().into()) {
            dates.push(date.and_time(seed.time()).and_utc());
        }
    }
    dates[start..].sort_unstable();
    Ok(())
}
