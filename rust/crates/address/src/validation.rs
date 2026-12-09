use molecule_api::middleware::validation::{Schema, SerdeSchema, ValidationIssue};
use serde_json::{Map, Value};

use crate::store::Patch;

type Validated<T> = Result<T, Vec<ValidationIssue>>;

fn object(input: &Value) -> Validated<&Map<String, Value>> {
    input
        .as_object()
        .ok_or_else(|| vec![ValidationIssue::expected("", "object", Some(input))])
}

pub(super) fn address(input: Value, create: bool) -> Validated<Patch> {
    let values = object(&input)?;
    let mut issues = Vec::new();
    let fields = [
        ("label", false, 100),
        ("recipientName", true, 255),
        ("line1", true, 255),
        ("line2", false, 255),
        ("city", true, 255),
        ("region", false, 255),
        ("postalCode", true, 32),
        ("countryIso", true, 2),
        ("phone", false, 64),
    ];
    for (field, required, max) in fields {
        let raw = values.get(field);
        if raw.is_none() && !(create && required) {
            continue;
        }
        let Some(value) = raw.and_then(Value::as_str) else {
            issues.push(ValidationIssue::expected(field, "string", raw));
            continue;
        };
        let length = value.encode_utf16().count();
        if field == "countryIso" {
            country_issues(value, length, &mut issues);
        } else if length == 0 {
            issues.push(ValidationIssue::new(
                field,
                "Too small: expected string to have >=1 characters",
                "too_small",
            ));
        } else if length > max {
            issues.push(ValidationIssue::new(
                field,
                format!("Too big: expected string to have <={max} characters"),
                "too_big",
            ));
        }
    }
    for field in ["isDefaultShipping", "isDefaultBilling"] {
        if let Some(value) = values.get(field)
            && !value.is_boolean()
        {
            issues.push(ValidationIssue::expected(field, "boolean", Some(value)));
        }
    }
    if !issues.is_empty() {
        return Err(issues);
    }
    let mut address = SerdeSchema::<Patch>::parse(input)?;
    if let Some(country) = &mut address.country_iso {
        country.make_ascii_uppercase();
    }
    Ok(address)
}

fn country_issues(value: &str, length: usize, issues: &mut Vec<ValidationIssue>) {
    let field = "countryIso";
    if length < 2 {
        issues.push(ValidationIssue::new(
            field,
            "Too small: expected string to have exactly 2 characters",
            "too_small",
        ));
    } else if length > 2 {
        issues.push(ValidationIssue::new(
            field,
            "Too big: expected string to have exactly 2 characters",
            "too_big",
        ));
    }
    if value.len() != 2 || !value.bytes().all(|byte| byte.is_ascii_alphabetic()) {
        issues.push(ValidationIssue::new(
            field,
            "Invalid string: must match pattern /^[A-Za-z]{2}$/",
            "invalid_format",
        ));
    }
}

pub(super) fn default_address(input: Value) -> Validated<Patch> {
    let object = object(&input)?;
    match object.get("kind").and_then(Value::as_str) {
        Some("shipping") => Ok(Patch {
            is_default_shipping: Some(true),
            ..Patch::default()
        }),
        Some("billing") => Ok(Patch {
            is_default_billing: Some(true),
            ..Patch::default()
        }),
        _ => Err(vec![ValidationIssue::new(
            "kind",
            "Invalid option: expected one of \"shipping\"|\"billing\"",
            "invalid_value",
        )]),
    }
}
