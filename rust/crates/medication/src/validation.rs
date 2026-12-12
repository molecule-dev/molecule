use molecule_api::middleware::validation::{Schema, SerdeSchema, ValidationIssue};
use serde_json::{Map, Value};

use crate::{CreateMedication, LogDose, UpdateMedication, parse_calendar_date, parse_timestamp};

pub(crate) struct CreateSchema;
pub(crate) struct UpdateSchema;
pub(crate) struct LogSchema;

pub const MEDICATION_FREQUENCIES: &[&str] = &[
    "once",
    "daily",
    "twice_daily",
    "three_times_daily",
    "four_times_daily",
    "as_needed",
    "weekly",
    "custom",
];
pub const LOG_STATUSES: &[&str] = &["taken", "skipped", "late", "missed"];

impl Schema for CreateSchema {
    type Output = CreateMedication;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let mut fields = Fields::new(&input)?;
        fields.medication(true);
        fields.finish()?;
        SerdeSchema::<Self::Output>::parse(input)
    }
}

impl Schema for UpdateSchema {
    type Output = UpdateMedication;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let mut fields = Fields::new(&input)?;
        fields.medication(false);
        if let Some(value) = fields
            .input
            .get("is_active")
            .filter(|value| !value.is_boolean())
        {
            fields.issues.push(ValidationIssue::expected(
                "is_active",
                "boolean",
                Some(value),
            ));
        }
        fields.finish()?;
        SerdeSchema::<Self::Output>::parse(input)
    }
}

impl Schema for LogSchema {
    type Output = LogDose;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let mut fields = Fields::new(&input)?;
        if let Some(value) = fields.text("taken_at", false, false, 0, usize::MAX) {
            if parse_timestamp(value).is_none() {
                fields.issue("taken_at", "Invalid timestamp", "invalid_format");
            }
        }
        fields.option("status", LOG_STATUSES);
        fields.text("notes", false, true, 0, 2000);
        fields.finish()?;
        SerdeSchema::<Self::Output>::parse(input)
    }
}

struct Fields<'a> {
    input: &'a Map<String, Value>,
    issues: Vec<ValidationIssue>,
}

impl<'a> Fields<'a> {
    fn new(input: &'a Value) -> Result<Self, Vec<ValidationIssue>> {
        let input = input
            .as_object()
            .ok_or_else(|| vec![ValidationIssue::expected("", "object", Some(input))])?;
        Ok(Self {
            input,
            issues: Vec::new(),
        })
    }

    fn medication(&mut self, required: bool) {
        self.text("name", required, false, 1, 255);
        self.text("generic_name", false, true, 0, 255);
        self.text("dosage", required, false, 1, 80);
        self.text("unit", false, true, 0, 40);
        self.option("frequency", MEDICATION_FREQUENCIES);
        self.times();
        for key in ["start_date", "end_date"] {
            if let Some(value) = self.text(key, false, true, 0, usize::MAX) {
                if parse_calendar_date(value).is_none() {
                    self.issue(key, "Invalid date", "invalid_format");
                }
            }
        }
        self.text("notes", false, true, 0, 2000);
    }

    fn finish(self) -> Result<(), Vec<ValidationIssue>> {
        if self.issues.is_empty() {
            Ok(())
        } else {
            Err(self.issues)
        }
    }

    fn issue(&mut self, field: &str, message: impl Into<String>, code: &str) {
        self.issues.push(ValidationIssue::new(field, message, code));
    }

    fn text(
        &mut self,
        key: &str,
        required: bool,
        nullable: bool,
        min: usize,
        max: usize,
    ) -> Option<&'a str> {
        let value = self.input.get(key);
        if (value.is_none() && !required) || (nullable && value.is_some_and(Value::is_null)) {
            return None;
        }
        let Some(text) = value.and_then(Value::as_str) else {
            self.issues
                .push(ValidationIssue::expected(key, "string", value));
            return None;
        };
        let length = text.chars().count();
        if length < min {
            self.issue(
                key,
                format!("Too small: expected string to have >={min} characters"),
                "too_small",
            );
        } else if length > max {
            self.issue(
                key,
                format!("Too big: expected string to have <={max} characters"),
                "too_big",
            );
        }
        Some(text)
    }

    fn option(&mut self, key: &str, allowed: &[&str]) {
        if let Some(value) = self.input.get(key) {
            if !value.as_str().is_some_and(|text| allowed.contains(&text)) {
                let options = allowed
                    .iter()
                    .map(|value| format!("\"{value}\""))
                    .collect::<Vec<_>>()
                    .join("|");
                self.issue(
                    key,
                    format!("Invalid option: expected one of {options}"),
                    "invalid_value",
                );
            }
        }
    }

    fn times(&mut self) {
        let Some(value) = self.input.get("times_of_day") else {
            return;
        };
        let Some(times) = value.as_array() else {
            self.issues.push(ValidationIssue::expected(
                "times_of_day",
                "array",
                Some(value),
            ));
            return;
        };
        for (index, time) in times.iter().enumerate() {
            let field = format!("times_of_day.{index}");
            if let Some(time) = time.as_str() {
                let valid = matches!(time.as_bytes(), [h1, h2, b':', m1, m2]
                    if [h1, h2, m1, m2].into_iter().all(u8::is_ascii_digit));
                if !valid {
                    self.issue(
                        &field,
                        "Invalid string: must match pattern /^\\d{2}:\\d{2}$/",
                        "invalid_format",
                    );
                }
            } else {
                self.issues
                    .push(ValidationIssue::expected(&field, "string", Some(time)));
            }
        }
    }
}
