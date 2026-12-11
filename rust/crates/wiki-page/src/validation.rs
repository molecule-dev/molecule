use molecule_api::middleware::validation::{ValidationIssue, query_values, uuid_field};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::Filter;

/// Converts an arbitrary string into a URL-safe lowercase wiki slug (max 120 chars).
pub fn slugify(input: &str) -> String {
    molecule_api_utilities::slug::slugify(
        input,
        &molecule_api_utilities::slug::Options {
            max_length: 120,
            ..Default::default()
        },
    )
}

/// Checks whether `slug` matches `/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/` and is 1..=120 chars.
pub fn is_valid_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    if bytes.is_empty() || bytes.len() > 120 {
        return false;
    }
    let alphanumeric = |byte: &u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    bytes.first().is_some_and(alphanumeric)
        && bytes.last().is_some_and(alphanumeric)
        && bytes.iter().all(|byte| alphanumeric(byte) || *byte == b'-')
}

pub fn list(query: &str) -> Result<(Option<Uuid>, Filter), Vec<ValidationIssue>> {
    let values = query_values(query);
    let mut issues = Vec::new();
    let space = parse_id(&values, "space_id", false, false, &mut issues);
    let parent = parse_id(&values, "parent_id", false, true, &mut issues);
    let is_published = values
        .get("is_published")
        .map(|input| input.as_str().is_none_or(|value| !value.is_empty()));
    text(&values, "q", 1, 200, false, &mut issues);
    if !issues.is_empty() {
        return Err(issues);
    }
    Ok((
        space,
        Filter {
            parent_id: parent.map(Some),
            is_published,
        },
    ))
}

pub fn body<T: DeserializeOwned>(
    mut input: Value,
    create: bool,
) -> Result<T, Vec<ValidationIssue>> {
    let Some(fields) = input.as_object_mut() else {
        return Err(vec![ValidationIssue::expected("", "object", Some(&input))]);
    };
    let mut issues = Vec::new();
    if create {
        parse_id(fields, "space_id", true, false, &mut issues);
    }
    parse_id(fields, "parent_id", false, true, &mut issues);
    if let Some(slug) = text(fields, "slug", 1, 120, false, &mut issues) {
        if !slug.is_empty() && !is_valid_slug(slug) {
            issues.push(ValidationIssue::new(
                "slug",
                "Invalid string: must match pattern /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/",
                "invalid_format",
            ));
        }
    }
    text(fields, "title", 1, 255, create, &mut issues);
    text(fields, "body", 0, 500_000, false, &mut issues);
    position(fields, &mut issues);
    if let Some(value) = fields
        .get("is_published")
        .filter(|value| !value.is_boolean())
    {
        issues.push(ValidationIssue::expected(
            "is_published",
            "boolean",
            Some(value),
        ));
    }
    if !issues.is_empty() {
        return Err(issues);
    }
    serde_path_to_error::deserialize(input).map_err(|error| {
        vec![ValidationIssue::new(
            error.path().to_string(),
            "Invalid request field",
            "invalid_type",
        )]
    })
}

fn parse_id(
    fields: &Map<String, Value>,
    field: &str,
    required: bool,
    nullable: bool,
    issues: &mut Vec<ValidationIssue>,
) -> Option<Uuid> {
    let value = fields.get(field);
    if (!required && value.is_none()) || (nullable && value.is_some_and(Value::is_null)) {
        return None;
    }
    uuid_field(field, value)
        .map_err(|issue| issues.push(issue))
        .ok()
}

fn text<'a>(
    fields: &'a Map<String, Value>,
    field: &str,
    min: usize,
    max: usize,
    required: bool,
    issues: &mut Vec<ValidationIssue>,
) -> Option<&'a str> {
    let value = fields.get(field);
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
    }
    if length > max {
        issues.push(ValidationIssue::new(
            field,
            format!("Too big: expected string to have <={max} characters"),
            "too_big",
        ));
    }
    Some(text)
}

fn position(fields: &mut Map<String, Value>, issues: &mut Vec<ValidationIssue>) {
    let Some(value) = fields.get_mut("position") else {
        return;
    };
    let Some(number) = value.as_f64() else {
        issues.push(ValidationIssue::expected("position", "number", Some(value)));
        return;
    };
    let issue = if number.fract() != 0.0 {
        ValidationIssue::new(
            "position",
            "Invalid input: expected int, received number",
            "invalid_type",
        )
    } else if number < f64::from(i32::MIN) {
        ValidationIssue::new(
            "position",
            "Too small: expected number to be >=-2147483648",
            "too_small",
        )
    } else if number > f64::from(i32::MAX) {
        ValidationIssue::new(
            "position",
            "Too big: expected number to be <=2147483647",
            "too_big",
        )
    } else {
        *value = Value::from(number as i32);
        return;
    };
    issues.push(issue);
}
