use chrono::NaiveDate;
use molecule_api::middleware::validation::{Schema, ValidationIssue};
use serde_json::{Map, Value};
use uuid::{Uuid, Variant};

use crate::{CreateTask, Details, Position, Priority, TaskPatch};

pub(crate) struct CreateSchema;
pub(crate) struct PatchSchema;
pub(crate) struct ReorderSchema;

type Issues = Vec<ValidationIssue>;

impl Schema for CreateSchema {
    type Output = CreateTask;

    fn parse(input: Value) -> Result<Self::Output, Issues> {
        let mut fields = Fields::new(&input)?;
        let (title, description, details) = fields.task(true);
        fields.finish(CreateTask {
            title: title.unwrap_or_default(),
            description,
            details,
        })
    }
}

impl Schema for PatchSchema {
    type Output = TaskPatch;

    fn parse(input: Value) -> Result<Self::Output, Issues> {
        let mut fields = Fields::new(&input)?;
        let (title, description, details) = fields.task(false);
        let is_completed = fields.values.get("is_completed").and_then(|value| {
            value.as_bool().or_else(|| {
                fields.issues.push(ValidationIssue::expected(
                    "is_completed",
                    "boolean",
                    Some(value),
                ));
                None
            })
        });
        fields.finish(TaskPatch {
            title,
            description: description.map(Some),
            details,
            is_completed,
        })
    }
}

impl Schema for ReorderSchema {
    type Output = Vec<Position>;

    fn parse(input: Value) -> Result<Self::Output, Issues> {
        let mut fields = Fields::new(&input)?;
        let values = fields.values.get("tasks");
        let positions = values
            .and_then(Value::as_array)
            .ok_or_else(|| vec![ValidationIssue::expected("tasks", "array", values)])?;
        if positions.is_empty() {
            fields.issue(
                "tasks",
                "Too small: expected array to have >=1 items",
                "too_small",
            );
        }
        let mut output = Vec::with_capacity(positions.len());
        for (index, value) in positions.iter().enumerate() {
            let prefix = format!("tasks.{index}");
            let Some(entry) = value.as_object() else {
                fields
                    .issues
                    .push(ValidationIssue::expected(&prefix, "object", Some(value)));
                continue;
            };
            let id = fields.uuid(&format!("{prefix}.id"), entry.get("id"));
            let position = fields.number(&format!("{prefix}.position"), entry.get("position"));
            if let (Some(id), Some(position)) = (id, position) {
                output.push(Position { id, position });
            }
        }
        fields.finish(output)
    }
}

struct Fields<'a> {
    values: &'a Map<String, Value>,
    issues: Issues,
}

impl<'a> Fields<'a> {
    fn new(input: &'a Value) -> Result<Self, Issues> {
        let values = input
            .as_object()
            .ok_or_else(|| vec![ValidationIssue::expected("", "object", Some(input))])?;
        Ok(Self {
            values,
            issues: Vec::new(),
        })
    }

    fn finish<T>(self, value: T) -> Result<T, Issues> {
        if self.issues.is_empty() {
            Ok(value)
        } else {
            Err(self.issues)
        }
    }

    fn issue(&mut self, field: &str, message: impl Into<String>, code: &str) {
        self.issues.push(ValidationIssue::new(field, message, code));
    }

    fn text(&mut self, field: &str, required: bool) -> Option<&'a str> {
        let value = self.values.get(field);
        if value.is_none() && !required {
            return None;
        }
        let text = value.and_then(Value::as_str);
        if text.is_none() {
            self.issues
                .push(ValidationIssue::expected(field, "string", value));
        }
        text
    }

    fn bounded_text(
        &mut self,
        field: &str,
        required: bool,
        min: usize,
        max: usize,
    ) -> Option<String> {
        let text = self.text(field, required)?;
        let len = text.chars().count();
        if len < min {
            self.issue(
                field,
                format!("Too small: expected string to have >={min} characters"),
                "too_small",
            );
        } else if len > max {
            self.issue(
                field,
                format!("Too big: expected string to have <={max} characters"),
                "too_big",
            );
        }
        Some(text.to_owned())
    }

    fn nullable<T>(
        &mut self,
        field: &str,
        parse: impl FnOnce(&mut Self, &'a Value) -> Option<T>,
    ) -> Option<Option<T>> {
        let value = self.values.get(field)?;
        let parsed = if value.is_null() {
            None
        } else {
            parse(self, value)
        };
        Some(parsed)
    }

    fn uuid(&mut self, field: &str, value: Option<&Value>) -> Option<Uuid> {
        let Some(text) = value.and_then(Value::as_str) else {
            self.issues
                .push(ValidationIssue::expected(field, "string", value));
            return None;
        };
        let id = parse_uuid(text);
        if id.is_none() {
            self.issue(field, "Invalid UUID", "invalid_format");
        }
        id
    }

    fn number(&mut self, field: &str, value: Option<&Value>) -> Option<f64> {
        let n = value.and_then(Value::as_f64);
        if n.is_none() {
            self.issues
                .push(ValidationIssue::expected(field, "number", value));
        }
        n
    }

    fn priority(&mut self) -> Option<Priority> {
        let value = self.values.get("priority")?;
        let n = self.number("priority", Some(value))?;
        if n.fract() != 0.0 {
            self.issue(
                "priority",
                "Invalid input: expected int, received number",
                "invalid_type",
            );
            return None;
        }
        if n < -9_007_199_254_740_991.0 {
            self.issue(
                "priority",
                "Too small: expected int to be >=-9007199254740991",
                "too_small",
            );
        } else if n > 9_007_199_254_740_991.0 {
            self.issue(
                "priority",
                "Too big: expected int to be <=9007199254740991",
                "too_big",
            );
        }
        if n < 1.0 {
            self.issue(
                "priority",
                "Too small: expected number to be >=1",
                "too_small",
            );
        } else if n > 4.0 {
            self.issue("priority", "Too big: expected number to be <=4", "too_big");
        } else {
            return Priority::try_from(n as u8).ok();
        }
        None
    }

    fn task(&mut self, title_required: bool) -> (Option<String>, Option<String>, Details) {
        let title = self.bounded_text("title", title_required, 1, 1000);
        let description = self.bounded_text("description", false, 0, 10_000);
        let details = Details {
            parent_id: self.nullable("parent_id", |fields, value| {
                fields.uuid("parent_id", Some(value))
            }),
            priority: self.priority(),
            due_date: self.nullable("due_date", |fields, _| {
                let text = fields.text("due_date", false)?;
                let date = NaiveDate::parse_from_str(text, "%Y-%m-%d").ok();
                if date.is_none() {
                    fields.issue("due_date", "Invalid date", "invalid_format");
                }
                date
            }),
            due_time: self.nullable("due_time", |fields, _| {
                fields.text("due_time", false).map(str::to_owned)
            }),
            recurrence_rule: self.nullable("recurrence_rule", |fields, _| {
                fields.text("recurrence_rule", false).map(str::to_owned)
            }),
            position: self
                .values
                .get("position")
                .and_then(|value| self.number("position", Some(value))),
        };
        (title, description, details)
    }
}

pub(crate) fn parse_uuid(value: &str) -> Option<Uuid> {
    (value.len() == 36)
        .then(|| Uuid::parse_str(value).ok())
        .flatten()
        .filter(|id| {
            id.is_nil()
                || id.is_max()
                || (id.get_variant() == Variant::RFC4122 && (1..=8).contains(&id.get_version_num()))
        })
}
