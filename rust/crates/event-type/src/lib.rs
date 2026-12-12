//! Owner-scoped event catalogs and public availability for active event types.

mod routes;
mod store;
mod validation;

use chrono::{DateTime, Datelike, NaiveDate, TimeDelta, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use uuid::Uuid;

pub use routes::EventTypes;
pub use store::{Dialect, EventTypeStore, StoreError};

/// Allowed location kinds for an event type.
pub const LOCATION_KINDS: [LocationKind; 4] = [
    LocationKind::Video,
    LocationKind::Phone,
    LocationKind::InPerson,
    LocationKind::Custom,
];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocationKind {
    #[default]
    Video,
    Phone,
    InPerson,
    Custom,
}

impl LocationKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Video => "video",
            Self::Phone => "phone",
            Self::InPerson => "in_person",
            Self::Custom => "custom",
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct EventType {
    pub id: Uuid,
    pub owner_id: Uuid,
    pub name: String,
    pub slug: String,
    pub description: Option<String>,
    pub duration_minutes: u16,
    pub location_kind: LocationKind,
    pub location_value: Value,
    pub buffer_before_minutes: u16,
    pub buffer_after_minutes: u16,
    pub min_notice_minutes: u16,
    pub max_per_day: Option<u16>,
    pub requires_confirmation: bool,
    pub color: Option<String>,
    pub is_active: bool,
    pub position: i32,
    #[serde(serialize_with = "serialize_iso_millis")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "serialize_iso_millis")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
pub struct CreateEventType {
    pub name: String,
    pub slug: String,
    #[serde(flatten)]
    pub settings: Settings,
}

#[derive(Debug, Default, Deserialize)]
pub struct EventTypePatch {
    #[serde(default, deserialize_with = "non_null")]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "non_null")]
    pub slug: Option<String>,
    #[serde(flatten)]
    pub settings: Settings,
}

#[derive(Debug, Default, Deserialize)]
pub struct Settings {
    #[serde(default, deserialize_with = "present")]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "non_null")]
    pub duration_minutes: Option<u16>,
    #[serde(default, deserialize_with = "non_null")]
    pub location_kind: Option<LocationKind>,
    #[serde(default, deserialize_with = "non_null")]
    pub location_value: Option<Value>,
    #[serde(default, deserialize_with = "non_null")]
    pub buffer_before_minutes: Option<u16>,
    #[serde(default, deserialize_with = "non_null")]
    pub buffer_after_minutes: Option<u16>,
    #[serde(default, deserialize_with = "non_null")]
    pub min_notice_minutes: Option<u16>,
    #[serde(default, deserialize_with = "present")]
    pub max_per_day: Option<Option<u16>>,
    #[serde(default, deserialize_with = "non_null")]
    pub requires_confirmation: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    pub color: Option<Option<String>>,
    #[serde(default, deserialize_with = "non_null")]
    pub is_active: Option<bool>,
    #[serde(default, deserialize_with = "non_null")]
    pub position: Option<i32>,
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::deserialize(deserializer).map(Some)
}

fn non_null<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WeeklyRule {
    pub day_of_week: u8,
    pub start_minute: u16,
    pub end_minute: u16,
    pub timezone: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AvailabilityRule {
    pub id: Uuid,
    pub user_id: Uuid,
    #[serde(flatten)]
    pub rule: WeeklyRule,
    #[serde(serialize_with = "serialize_iso_millis")]
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Serialize)]
pub struct AvailabilitySlot {
    #[serde(serialize_with = "serialize_iso_millis")]
    pub start: DateTime<Utc>,
    #[serde(serialize_with = "serialize_iso_millis")]
    pub end: DateTime<Utc>,
    pub available: bool,
}

/// Generate slots from UTC day-of-week and minute-of-day, preserving the TypeScript schedule.
pub fn generate_slots(
    date: NaiveDate,
    duration_minutes: u16,
    before_minutes: u16,
    after_minutes: u16,
    rules: impl IntoIterator<Item = WeeklyRule>,
) -> Vec<AvailabilitySlot> {
    if duration_minutes == 0 {
        return Vec::new();
    }
    let date_time = date
        .and_hms_opt(0, 0, 0)
        .expect("midnight is valid")
        .and_utc();
    let weekday = date.weekday().num_days_from_sunday();
    let stride = u32::from(duration_minutes) + u32::from(before_minutes) + u32::from(after_minutes);
    let mut slots = Vec::new();
    for rule in rules {
        if u32::from(rule.day_of_week) != weekday || rule.end_minute > 1440 {
            continue;
        }
        let mut minute = u32::from(rule.start_minute);
        while minute + stride <= u32::from(rule.end_minute) {
            let start = date_time + TimeDelta::minutes(i64::from(minute));
            slots.push(AvailabilitySlot {
                start,
                end: start + TimeDelta::minutes(i64::from(duration_minutes)),
                available: true,
            });
            minute += stride;
        }
    }
    slots
}

#[derive(Clone, Debug, Serialize)]
pub struct Issue {
    pub field: String,
    pub code: &'static str,
    pub message: String,
}

#[derive(Default)]
struct Validation(Vec<Issue>);

impl Validation {
    fn add(&mut self, field: &str, code: &'static str, message: impl Into<String>) {
        self.0.push(Issue {
            field: field.to_owned(),
            code,
            message: message.into(),
        });
    }

    fn text(&mut self, field: &str, value: &str, minimum: usize, maximum: usize) {
        let length = value.encode_utf16().count();
        if length < minimum {
            self.add(
                field,
                "too_small",
                format!("Too small: expected string to have >={minimum} characters"),
            );
        } else if length > maximum {
            self.add(
                field,
                "too_big",
                format!("Too big: expected string to have <={maximum} characters"),
            );
        }
    }

    fn integer(&mut self, field: &str, value: u16, minimum: u16, maximum: u16) {
        if value < minimum {
            self.add(
                field,
                "too_small",
                format!("Too small: expected number to be >={minimum}"),
            );
        } else if value > maximum {
            self.add(
                field,
                "too_big",
                format!("Too big: expected number to be <={maximum}"),
            );
        }
    }

    fn finish(self) -> Result<(), StoreError> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(StoreError::Validation(self.0))
        }
    }
}

fn validate_event(
    name: Option<&str>,
    slug: Option<&str>,
    settings: &Settings,
) -> Result<(), StoreError> {
    let mut issues = Validation::default();
    if let Some(name) = name {
        issues.text("name", name, 1, 120);
    }
    if let Some(slug) = slug {
        issues.text("slug", slug, 1, 80);
        if !valid_slug(slug) {
            issues.add(
                "slug",
                "invalid_format",
                "slug must be lowercase kebab-case",
            );
        }
    }
    for (name, value, max) in [
        (
            "description",
            settings.description.as_ref().and_then(Option::as_deref),
            2000,
        ),
        (
            "color",
            settings.color.as_ref().and_then(Option::as_deref),
            40,
        ),
    ] {
        if let Some(value) = value {
            issues.text(name, value, 0, max);
        }
    }
    for (name, value, low, high) in [
        ("duration_minutes", settings.duration_minutes, 5, 480),
        (
            "buffer_before_minutes",
            settings.buffer_before_minutes,
            0,
            240,
        ),
        (
            "buffer_after_minutes",
            settings.buffer_after_minutes,
            0,
            240,
        ),
        ("min_notice_minutes", settings.min_notice_minutes, 0, 10_080),
        ("max_per_day", settings.max_per_day.flatten(), 1, 100),
    ] {
        if let Some(value) = value {
            issues.integer(name, value, low, high);
        }
    }
    issues.finish()
}

/// Return whether `slug` is a valid lowercase kebab-case identifier (no leading/trailing hyphens).
pub fn is_valid_slug(slug: &str) -> bool {
    valid_slug(slug)
}

fn valid_slug(slug: &str) -> bool {
    !slug.is_empty()
        && !slug.starts_with('-')
        && !slug.ends_with('-')
        && slug
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn validate_rules(rules: &[WeeklyRule]) -> Result<(), StoreError> {
    let mut issues = Validation::default();
    for (index, rule) in rules.iter().enumerate() {
        let prefix = format!("{index}.");
        issues.integer(
            &format!("{prefix}day_of_week"),
            u16::from(rule.day_of_week),
            0,
            6,
        );
        issues.integer(&format!("{prefix}start_minute"), rule.start_minute, 0, 1439);
        issues.integer(&format!("{prefix}end_minute"), rule.end_minute, 0, 1440);
        if rule.end_minute <= rule.start_minute {
            issues.add(
                &format!("{prefix}end_minute"),
                "custom",
                "Availability must end after it starts",
            );
        }
        issues.text(&format!("{prefix}timezone"), &rule.timezone, 1, 80);
    }
    issues.finish()
}

fn serialize_iso_millis<S: serde::Serializer>(
    timestamp: &DateTime<Utc>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&timestamp.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}
