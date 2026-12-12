use molecule_api::middleware::validation::{Schema, ValidationIssue};
use serde_json::{Map, Value};

use crate::NewActivity;

fn object(input: &Value) -> Result<&Map<String, Value>, Vec<ValidationIssue>> {
    input
        .as_object()
        .ok_or_else(|| vec![ValidationIssue::expected("", "object", Some(input))])
}

fn field<'a>(
    fields: &'a Map<String, Value>,
    name: &str,
    issues: &mut Vec<ValidationIssue>,
) -> Option<&'a str> {
    let raw = fields.get(name);
    let Some(value) = raw.and_then(Value::as_str) else {
        issues.push(ValidationIssue::expected(name, "string", raw));
        return None;
    };
    match value.encode_utf16().count() {
        0 => issues.push(ValidationIssue::new(
            name,
            "Too small: expected string to have >=1 characters",
            "too_small",
        )),
        1..=255 => return Some(value),
        _ => issues.push(ValidationIssue::new(
            name,
            "Too big: expected string to have <=255 characters",
            "too_big",
        )),
    }
    None
}

/// Validate an activity without accepting an actor from the request body.
pub struct CreateActivitySchema;

impl Schema for CreateActivitySchema {
    type Output = NewActivity;

    fn parse(input: Value) -> Result<NewActivity, Vec<ValidationIssue>> {
        let fields = object(&input)?;
        let mut issues = Vec::new();
        let action = field(fields, "action", &mut issues);
        let resource_type = field(fields, "resourceType", &mut issues);
        let resource_id = field(fields, "resourceId", &mut issues);
        let metadata = fields.get("metadata").and_then(|value| {
            let metadata = value.as_object();
            if metadata.is_none() {
                issues.push(ValidationIssue::expected("metadata", "record", Some(value)));
            }
            metadata.cloned()
        });
        match (action, resource_type, resource_id) {
            (Some(action), Some(resource_type), Some(resource_id)) if issues.is_empty() => {
                Ok(NewActivity {
                    action: action.to_owned(),
                    resource_type: resource_type.to_owned(),
                    resource_id: resource_id.to_owned(),
                    metadata,
                })
            }
            _ => Err(issues),
        }
    }
}

/// Validate the cursor string before the store applies its database-specific type.
pub struct MarkSeenSchema;

impl Schema for MarkSeenSchema {
    type Output = String;

    fn parse(input: Value) -> Result<String, Vec<ValidationIssue>> {
        let mut issues = Vec::new();
        field(object(&input)?, "upToId", &mut issues)
            .map(str::to_owned)
            .ok_or(issues)
    }
}

pub(crate) fn issues(issues: Vec<ValidationIssue>) -> Value {
    let message = issues
        .into_iter()
        .map(|issue| format!("{}: {}", issue.field, issue.message))
        .collect::<Vec<_>>()
        .join(", ");
    serde_json::json!({"error":message,"errorKey":"activityFeed.error.validationFailed"})
}
