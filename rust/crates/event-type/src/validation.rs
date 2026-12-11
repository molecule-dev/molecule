use molecule_api::middleware::validation::{Schema, ValidationIssue};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use crate::{CreateEventType, EventTypePatch, WeeklyRule, valid_slug};

pub struct EventCreate;
pub struct EventUpdate;
pub struct AvailabilityRules;

impl Schema for EventCreate {
    type Output = CreateEventType;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        event(input, true)
    }
}

impl Schema for EventUpdate {
    type Output = EventTypePatch;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        event(input, false)
    }
}

impl Schema for AvailabilityRules {
    type Output = Vec<WeeklyRule>;

    fn parse(mut input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let Some(rules) = input.as_array_mut() else {
            return Err(vec![ValidationIssue::expected("", "array", Some(&input))]);
        };
        let mut issues = Vec::new();
        for (index, value) in rules.iter_mut().enumerate() {
            let item = index.to_string();
            let Some(rule) = value.as_object_mut() else {
                issues.push(ValidationIssue::expected(&item, "object", Some(value)));
                continue;
            };
            let first = issues.len();
            for (field, min, max) in [
                ("day_of_week", 0, 6),
                ("start_minute", 0, 1439),
                ("end_minute", 0, 1440),
            ] {
                integer(
                    rule.get_mut(field),
                    field,
                    min,
                    max,
                    true,
                    false,
                    &mut issues,
                );
            }
            text(
                rule.get("timezone"),
                "timezone",
                1,
                80,
                true,
                false,
                &mut issues,
            );
            for issue in &mut issues[first..] {
                issue.field = format!("{item}.{}", issue.field);
            }
        }
        parse(input, issues)
    }
}

fn event<T: DeserializeOwned>(mut input: Value, create: bool) -> Result<T, Vec<ValidationIssue>> {
    let Some(fields) = input.as_object_mut() else {
        return Err(vec![ValidationIssue::expected("", "object", Some(&input))]);
    };
    let mut issues = Vec::new();
    text(
        fields.get("name"),
        "name",
        1,
        120,
        create,
        false,
        &mut issues,
    );
    if let Some(slug) = text(
        fields.get("slug"),
        "slug",
        1,
        80,
        create,
        false,
        &mut issues,
    ) && !valid_slug(slug)
    {
        issues.push(ValidationIssue::new(
            "slug",
            "slug must be lowercase kebab-case",
            "invalid_format",
        ));
    }
    text(
        fields.get("description"),
        "description",
        0,
        2000,
        false,
        true,
        &mut issues,
    );
    optional_integer(fields, "duration_minutes", 5, 480, false, &mut issues);
    if let Some(location) = fields.get("location_kind")
        && !matches!(
            location.as_str(),
            Some("video" | "phone" | "in_person" | "custom")
        )
    {
        issues.push(ValidationIssue::new(
            "location_kind",
            "Invalid option: expected one of \"video\"|\"phone\"|\"in_person\"|\"custom\"",
            "invalid_value",
        ));
    }
    for (field, min, max, nullable) in [
        ("buffer_before_minutes", 0, 240, false),
        ("buffer_after_minutes", 0, 240, false),
        ("min_notice_minutes", 0, 10_080, false),
        ("max_per_day", 1, 100, true),
    ] {
        optional_integer(fields, field, min, max, nullable, &mut issues);
    }
    boolean(fields, "requires_confirmation", &mut issues);
    text(
        fields.get("color"),
        "color",
        0,
        40,
        false,
        true,
        &mut issues,
    );
    boolean(fields, "is_active", &mut issues);
    optional_integer(fields, "position", i32::MIN, i32::MAX, false, &mut issues);
    parse(input, issues)
}

fn parse<T: DeserializeOwned>(
    input: Value,
    issues: Vec<ValidationIssue>,
) -> Result<T, Vec<ValidationIssue>> {
    if !issues.is_empty() {
        return Err(issues);
    }
    serde_json::from_value(input).map_err(|_| {
        vec![ValidationIssue::new(
            "",
            "Invalid request field",
            "invalid_type",
        )]
    })
}

fn text<'a>(
    value: Option<&'a Value>,
    field: &str,
    min: usize,
    max: usize,
    required: bool,
    nullable: bool,
    issues: &mut Vec<ValidationIssue>,
) -> Option<&'a str> {
    if nullable && value.is_some_and(Value::is_null) {
        return None;
    }
    let Some(text) = value.and_then(Value::as_str) else {
        if required || value.is_some() {
            issues.push(ValidationIssue::expected(field, "string", value));
        }
        return None;
    };
    let length = text.encode_utf16().count();
    if length < min {
        issues.push(ValidationIssue::new(
            field,
            format!("Too small: expected string to have >={min} characters"),
            "too_small",
        ));
    } else if length > max {
        issues.push(ValidationIssue::new(
            field,
            format!("Too big: expected string to have <={max} characters"),
            "too_big",
        ));
    }
    Some(text)
}

fn optional_integer(
    fields: &mut Map<String, Value>,
    field: &str,
    min: i32,
    max: i32,
    nullable: bool,
    issues: &mut Vec<ValidationIssue>,
) {
    integer(
        fields.get_mut(field),
        field,
        min,
        max,
        false,
        nullable,
        issues,
    );
}

fn integer(
    value: Option<&mut Value>,
    field: &str,
    min: i32,
    max: i32,
    required: bool,
    nullable: bool,
    issues: &mut Vec<ValidationIssue>,
) {
    let Some(value) = value else {
        if required {
            issues.push(ValidationIssue::expected(field, "number", None));
        }
        return;
    };
    if nullable && value.is_null() {
        return;
    }
    let Some(number) = value.as_f64() else {
        issues.push(ValidationIssue::expected(field, "number", Some(value)));
        return;
    };
    let issue = if number.fract() != 0.0 {
        ValidationIssue::new(
            field,
            "Invalid input: expected int, received number",
            "invalid_type",
        )
    } else if number < f64::from(min) {
        ValidationIssue::new(
            field,
            format!("Too small: expected number to be >={min}"),
            "too_small",
        )
    } else if number > f64::from(max) {
        ValidationIssue::new(
            field,
            format!("Too big: expected number to be <={max}"),
            "too_big",
        )
    } else {
        *value = Value::from(number as i32);
        return;
    };
    issues.push(issue);
}

fn boolean(fields: &Map<String, Value>, field: &str, issues: &mut Vec<ValidationIssue>) {
    if let Some(value) = fields.get(field).filter(|value| !value.is_boolean()) {
        issues.push(ValidationIssue::expected(field, "boolean", Some(value)));
    }
}
