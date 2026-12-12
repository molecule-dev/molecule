use std::sync::LazyLock;

use chrono::NaiveDate;
use molecule_api::middleware::validation::{Schema, SerdeSchema, ValidationIssue};
use regex::Regex;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use crate::{ActionPatch, CreateAction, CreateMeeting, MeetingPatch};

pub(super) struct MeetingCreate;
pub(super) struct MeetingUpdate;
pub(super) struct ActionCreate;
pub(super) struct ActionUpdate;

type Issues = Vec<ValidationIssue>;

impl Schema for MeetingCreate {
    type Output = CreateMeeting;

    fn parse(input: Value) -> Result<Self::Output, Issues> {
        parse(input, |fields, issues| {
            validate_meeting(fields, issues, true)
        })
    }
}

impl Schema for MeetingUpdate {
    type Output = MeetingPatch;

    fn parse(input: Value) -> Result<Self::Output, Issues> {
        parse(input, |fields, issues| {
            validate_meeting(fields, issues, false)
        })
    }
}

impl Schema for ActionCreate {
    type Output = CreateAction;

    fn parse(input: Value) -> Result<Self::Output, Issues> {
        parse(input, |fields, issues| {
            validate_action(fields, issues, true)
        })
    }
}

impl Schema for ActionUpdate {
    type Output = ActionPatch;

    fn parse(input: Value) -> Result<Self::Output, Issues> {
        parse(input, |fields, issues| {
            validate_action(fields, issues, false)
        })
    }
}

fn parse<T: DeserializeOwned>(
    input: Value,
    validate: impl FnOnce(&Map<String, Value>, &mut Issues),
) -> Result<T, Issues> {
    let fields = input
        .as_object()
        .ok_or_else(|| vec![ValidationIssue::expected("", "object", Some(&input))])?;
    let mut issues = Vec::new();
    validate(fields, &mut issues);
    if issues.is_empty() {
        SerdeSchema::<T>::parse(input)
    } else {
        Err(issues)
    }
}

#[derive(Clone, Copy)]
enum Presence {
    Required,
    Optional,
    Nullable,
}

fn validate_meeting(fields: &Map<String, Value>, issues: &mut Issues, create: bool) {
    use Presence::{Nullable, Optional, Required};

    text(
        fields.get("title"),
        "title",
        if create { Required } else { Optional },
        Some((1, 255)),
        issues,
    );
    text(
        fields.get("description"),
        "description",
        Nullable,
        Some((0, 2000)),
        issues,
    );
    if !create
        && let Some(status) = fields.get("status")
        && !matches!(
            status.as_str(),
            Some("scheduled" | "in_progress" | "completed" | "cancelled")
        )
    {
        issues.push(ValidationIssue::new(
            "status",
            "Invalid option: expected one of \"scheduled\"|\"in_progress\"|\"completed\"|\"cancelled\"",
            "invalid_value",
        ));
    }
    text(
        fields.get("scheduled_at"),
        "scheduled_at",
        Nullable,
        None,
        issues,
    );
    if !create {
        for field in ["started_at", "ended_at"] {
            text(fields.get(field), field, Nullable, None, issues);
        }
        if text(
            fields.get("recording_url"),
            "recording_url",
            Nullable,
            None,
            issues,
        )
        .is_some_and(|value| url::Url::parse(value).is_err())
        {
            issues.push(ValidationIssue::new(
                "recording_url",
                "Invalid URL",
                "invalid_format",
            ));
        }
        for field in ["transcript", "summary"] {
            text(fields.get(field), field, Nullable, None, issues);
        }
    }
    if let Some(value) = fields.get("attendees") {
        let Some(attendees) = value.as_array() else {
            issues.push(ValidationIssue::expected("attendees", "array", Some(value)));
            return;
        };
        for (index, attendee) in attendees.iter().enumerate() {
            let path = format!("attendees.{index}");
            let Some(attendee_fields) = attendee.as_object() else {
                issues.push(ValidationIssue::expected(&path, "object", Some(attendee)));
                continue;
            };
            text(
                attendee_fields.get("name"),
                &format!("{path}.name"),
                Required,
                Some((1, usize::MAX)),
                issues,
            );
            let email_path = format!("{path}.email");
            if text(
                attendee_fields.get("email"),
                &email_path,
                Optional,
                None,
                issues,
            )
            .is_some_and(|value| !valid_email(value))
            {
                issues.push(ValidationIssue::new(
                    email_path,
                    "Invalid email address",
                    "invalid_format",
                ));
            }
        }
    }
}

fn validate_action(fields: &Map<String, Value>, issues: &mut Issues, create: bool) {
    use Presence::{Nullable, Optional, Required};

    text(
        fields.get("description"),
        "description",
        if create { Required } else { Optional },
        Some((1, 2000)),
        issues,
    );
    text(fields.get("assignee"), "assignee", Nullable, None, issues);
    if text(fields.get("due_date"), "due_date", Nullable, None, issues)
        .is_some_and(|value| value.parse::<NaiveDate>().is_err())
    {
        issues.push(ValidationIssue::new(
            "due_date",
            "Invalid date",
            "invalid_format",
        ));
    }
    text(
        fields.get("source_excerpt"),
        "source_excerpt",
        Nullable,
        None,
        issues,
    );
    if !create
        && let Some(completed) = fields.get("is_completed")
        && !completed.is_boolean()
    {
        issues.push(ValidationIssue::expected(
            "is_completed",
            "boolean",
            Some(completed),
        ));
    }
}

fn text<'a>(
    raw: Option<&'a Value>,
    field: &str,
    presence: Presence,
    bounds: Option<(usize, usize)>,
    issues: &mut Issues,
) -> Option<&'a str> {
    match (raw, presence) {
        (None, Presence::Nullable | Presence::Optional)
        | (Some(Value::Null), Presence::Nullable) => return None,
        _ => {}
    }
    let Some(value) = raw.and_then(Value::as_str) else {
        issues.push(ValidationIssue::expected(field, "string", raw));
        return None;
    };
    if let Some((min, max)) = bounds {
        let length = value.chars().count();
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
    }
    Some(value)
}

pub(super) fn valid_email(value: &str) -> bool {
    static ZOD_EMAIL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$")
            .expect("valid Zod email pattern")
    });
    ZOD_EMAIL.is_match(value)
}
