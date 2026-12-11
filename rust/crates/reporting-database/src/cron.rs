use std::collections::BTreeSet;

use chrono::{DateTime, Datelike, Timelike, Utc};
use molecule_api::reporting::ReportError;

pub struct Cron {
    minute: u64,
    hour: u64,
    day: u64,
    month: u64,
    weekday: u64,
    day_wildcard: bool,
    weekday_wildcard: bool,
}

impl Cron {
    pub fn parse(value: &str) -> Result<Self, ReportError> {
        let chunks = value.split_whitespace().collect::<Vec<_>>();
        let [minute, hour, day, month, weekday] = chunks.as_slice() else {
            return Err(ReportError::InvalidSchedule);
        };
        Ok(Self {
            minute: field(minute, 0, 59)?,
            hour: field(hour, 0, 23)?,
            day: field(day, 1, 31)?,
            month: field(month, 1, 12)?,
            weekday: field(weekday, 0, 7)?,
            day_wildcard: *day == "*",
            weekday_wildcard: *weekday == "*",
        })
    }

    pub fn matches(&self, instant: DateTime<Utc>) -> bool {
        let dom = contains(self.day, instant.day());
        let day = instant.weekday().num_days_from_sunday();
        let dow = contains(self.weekday, day) || day == 0 && contains(self.weekday, 7);
        let matches_day = match (self.day_wildcard, self.weekday_wildcard) {
            (false, false) => dom || dow,
            (false, true) => dom,
            (true, false) => dow,
            (true, true) => true,
        };
        matches_day
            && contains(self.minute, instant.minute())
            && contains(self.hour, instant.hour())
            && contains(self.month, instant.month())
    }
}

pub fn parse_cron_field(
    raw: &str,
    minimum: u32,
    maximum: u32,
) -> Result<BTreeSet<u32>, ReportError> {
    if minimum > maximum {
        return Err(ReportError::InvalidSchedule);
    }
    let mut values = BTreeSet::new();
    for choice in raw.split(',') {
        let (range, step) = choice
            .split_once('/')
            .map_or((choice, None), |(range, step)| (range, Some(step)));
        let amount = step.map_or(Ok(1), parse)?;
        let amount = usize::try_from(amount).map_err(|_| ReportError::InvalidSchedule)?;
        if amount == 0 {
            return Err(ReportError::InvalidSchedule);
        }
        let (start, end) = if range == "*" {
            (minimum, maximum)
        } else if let Some((low, high)) = range.split_once('-') {
            (parse(low)?, parse(high)?)
        } else {
            let start = parse(range)?;
            (start, if step.is_some() { maximum } else { start })
        };
        if start < minimum || end > maximum || start > end {
            return Err(ReportError::InvalidSchedule);
        }
        for value in (start..=end).step_by(amount) {
            values.insert(value);
        }
    }
    Ok(values)
}

pub fn cron_matches(expr: &str, instant: DateTime<Utc>) -> Result<bool, ReportError> {
    Ok(Cron::parse(expr)?.matches(instant))
}

fn field(raw: &str, minimum: u32, maximum: u32) -> Result<u64, ReportError> {
    let mut bits = 0u64;
    for value in parse_cron_field(raw, minimum, maximum)? {
        bits |= 1u64 << value;
    }
    Ok(bits)
}

fn parse(text: &str) -> Result<u32, ReportError> {
    text.parse().map_err(|_| ReportError::InvalidSchedule)
}

fn contains(bits: u64, value: u32) -> bool {
    bits & (1u64 << value) != 0
}
