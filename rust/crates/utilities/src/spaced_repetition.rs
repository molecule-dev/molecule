//! SM-2 review scheduling with exact 24-hour intervals.

use std::fmt;

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};

/// Ease assigned to a new card.
pub const DEFAULT_EASE_FACTOR: f64 = 2.5;
/// Lowest ease permitted by SM-2.
pub const MIN_EASE_FACTOR: f64 = 1.3;

/// Recall quality from 0 to 5.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(try_from = "u8", into = "u8")]
pub enum Grade {
    Blackout = 0,
    Familiar = 1,
    Recognized = 2,
    Difficult = 3,
    Hesitant = 4,
    Perfect = 5,
}

impl TryFrom<u8> for Grade {
    type Error = ReviewError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        Ok(match value {
            0 => Self::Blackout,
            1 => Self::Familiar,
            2 => Self::Recognized,
            3 => Self::Difficult,
            4 => Self::Hesitant,
            5 => Self::Perfect,
            _ => return Err(ReviewError::InvalidGrade),
        })
    }
}

impl From<Grade> for u8 {
    fn from(value: Grade) -> Self {
        value as Self
    }
}

/// Persisted review state using the Molecule field names.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct State {
    pub ease_factor: f64,
    pub interval_days: u32,
    pub repetitions: u32,
    pub lapses: u32,
    #[serde(with = "date")]
    pub next_review: DateTime<Utc>,
}

/// Invalid input or a review that exceeds the representable schedule.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReviewError {
    InvalidGrade,
    InvalidEase,
    Overflow,
}

impl fmt::Display for ReviewError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidGrade => "recall grade must be between zero and five",
            Self::InvalidEase => "review ease must be finite",
            Self::Overflow => "review schedule exceeds its representable range",
        })
    }
}

impl std::error::Error for ReviewError {}

/// Make a fresh card due immediately at the supplied time or the current time.
pub fn initial_state(now: Option<DateTime<Utc>>) -> State {
    State {
        ease_factor: DEFAULT_EASE_FACTOR,
        interval_days: 0,
        repetitions: 0,
        lapses: 0,
        next_review: now.unwrap_or_else(Utc::now),
    }
}

/// Apply Wozniak's SM-2 ease, repetitions, interval, and lapse rules.
pub fn review(
    state: &State,
    grade: Grade,
    now: Option<DateTime<Utc>>,
) -> Result<State, ReviewError> {
    if !state.ease_factor.is_finite() {
        return Err(ReviewError::InvalidEase);
    }
    let quality = u8::from(grade);
    let difference = f64::from(5 - quality);
    let ease_factor =
        (state.ease_factor + (0.1 - difference * (0.08 + difference * 0.02))).max(MIN_EASE_FACTOR);
    let (interval_days, repetitions, lapses) = if quality < 3 {
        (
            1,
            0,
            state.lapses.checked_add(1).ok_or(ReviewError::Overflow)?,
        )
    } else {
        let repetitions = state
            .repetitions
            .checked_add(1)
            .ok_or(ReviewError::Overflow)?;
        let days = match repetitions {
            1 => 1,
            2 => 6,
            _ => {
                let rounded = (f64::from(state.interval_days) * ease_factor).round();
                if rounded > f64::from(u32::MAX) {
                    return Err(ReviewError::Overflow);
                }
                rounded as u32
            }
        };
        (days, repetitions, state.lapses)
    };
    let interval = Duration::try_days(i64::from(interval_days)).ok_or(ReviewError::Overflow)?;
    let now = now.unwrap_or_else(Utc::now);
    let next_review = now
        .checked_add_signed(interval)
        .ok_or(ReviewError::Overflow)?;
    Ok(State {
        ease_factor,
        interval_days,
        repetitions,
        lapses,
        next_review,
    })
}

mod date {
    use super::*;
    use serde::{Deserializer, Serializer};

    pub(super) fn serialize<S: Serializer>(
        value: &DateTime<Utc>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&value.to_rfc3339_opts(SecondsFormat::Millis, true))
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<DateTime<Utc>, D::Error> {
        let text = String::deserialize(deserializer)?;
        DateTime::parse_from_rfc3339(&text)
            .map(|value| value.with_timezone(&Utc))
            .map_err(serde::de::Error::custom)
    }
}
