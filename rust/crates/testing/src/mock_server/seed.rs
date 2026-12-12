//! Deterministic data for mock-server fixtures and screenshot tests.

use chrono::{DateTime, Days, Utc};
use uuid::Uuid;

/// The fixed clock used by the published fixture generator.
pub const FIXTURE_NOW: DateTime<Utc> = DateTime::from_timestamp(1_775_044_800, 0).unwrap();

/// Derive the same seed as the published mock server, including non-ASCII paths.
pub fn from_path(app_type: &str, path: &str) -> u32 {
    app_type
        .encode_utf16()
        .chain(std::iter::once(u16::from(b':')))
        .chain(path.encode_utf16())
        .fold(0u32, |hash, unit| {
            hash.wrapping_mul(31).wrapping_add(u32::from(unit))
        })
}

/// A Mulberry32 generator for stable fixture data.
pub struct FixtureRandom(u32);

impl FixtureRandom {
    pub fn new(seed: u32) -> Self {
        Self(seed)
    }

    /// Sample uniformly from the 32-bit grid in `[0, 1)`.
    pub fn unit(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x6d2b_79f5);
        let mut value = (self.0 ^ (self.0 >> 15)).wrapping_mul(1 | self.0);
        value = value.wrapping_add((value ^ (value >> 7)).wrapping_mul(61 | value)) ^ value;
        f64::from(value ^ (value >> 14)) / 4_294_967_296.0
    }

    pub fn pick<'a, T>(&mut self, values: &'a [T]) -> Option<&'a T> {
        let index = (self.unit() * values.len() as f64) as usize;
        values.get(index)
    }

    /// Sample an integer from an inclusive range, returning `None` for an inverted range.
    pub fn integer(&mut self, min: i32, max: i32) -> Option<i32> {
        if min > max {
            return None;
        }
        let min = f64::from(min);
        let width = f64::from(max) - min + 1.0;
        Some(((self.unit() * width).floor() + min) as i32)
    }

    /// Sample and round a dollar amount to cents, returning `None` for invalid bounds.
    pub fn dollars(&mut self, min: f64, max: f64) -> Option<f64> {
        if !min.is_finite() || !max.is_finite() || min > max {
            return None;
        }
        let cents = (self.unit() * (max - min) + min) * 100.0;
        cents.is_finite().then(|| round(cents) / 100.0)
    }

    /// Sample a date before or at the fixture clock.
    pub fn recent_date(&mut self, days_back: u32) -> Option<DateTime<Utc>> {
        let offset = (self.unit() * f64::from(days_back)) as u64;
        FIXTURE_NOW.checked_sub_days(Days::new(offset))
    }

    /// Sample a date after or at the fixture clock.
    pub fn future_date(&mut self, days_ahead: u32) -> Option<DateTime<Utc>> {
        let offset = (self.unit() * f64::from(days_ahead)) as u64;
        FIXTURE_NOW.checked_add_days(Days::new(offset))
    }

    /// Generate a repeatable, UUID-shaped fixture identifier.
    pub fn uuid(&mut self) -> Uuid {
        let mut bytes = [0; 16];
        for (index, byte) in bytes.iter_mut().enumerate() {
            let high = if index == 6 {
                4
            } else {
                (self.unit() * 16.0) as u8
            };
            let low = (self.unit() * 16.0) as u8;
            *byte = (high << 4) | low;
        }
        Uuid::from_bytes(bytes)
    }
}

pub(super) fn round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor < 0.5 {
        floor
    } else {
        floor + 1.0
    }
}
