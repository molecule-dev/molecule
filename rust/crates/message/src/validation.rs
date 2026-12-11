use std::borrow::Cow;

use axum::http::StatusCode;
use molecule_api::{
    middleware::validation::{ValidationIssue, trim_coercion_whitespace},
    resource::Error,
};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{Attachment, model::safe_attachment_url};

pub(super) fn participant(value: &Value) -> Result<Uuid, Error> {
    let mut issues = Issues::default();
    let id = issues.string(object(value)?.get("participantId"), "participantId", 1, 255);
    issues.finish()?;
    stored_id(id.expect("validated participant ID"))
        .ok_or_else(|| invalid("Participant ID is invalid"))
}

pub(super) fn edit(value: &Value) -> Result<String, Error> {
    let mut issues = Issues::default();
    let body = message_body(object(value)?, &mut issues);
    issues.finish()?;
    Ok(body.expect("validated message body").to_owned())
}

pub(super) fn send(value: &Value) -> Result<(String, Vec<Attachment>), Error> {
    let fields = object(value)?;
    let mut issues = Issues::default();
    let body = message_body(fields, &mut issues);
    let attachments = match fields.get("attachments") {
        None => Vec::new(),
        Some(Value::Array(values)) => {
            if values.len() > 20 {
                issues.push("attachments", "Too big: expected array to have <=20 items");
            }
            values
                .iter()
                .enumerate()
                .filter_map(|(index, value)| attachment(value, index, &mut issues))
                .collect()
        }
        value => {
            issues.expected("attachments", "array", value);
            Vec::new()
        }
    };
    issues.finish()?;
    Ok((
        body.expect("validated message body").to_owned(),
        attachments,
    ))
}

pub(super) fn stored_id(value: &str) -> Option<Uuid> {
    Uuid::parse_str(value).ok().or_else(|| {
        let value = value
            .strip_prefix("urn:uuid:")
            .or_else(|| value.strip_prefix("uuid:"))
            .unwrap_or(value)
            .trim_start_matches('{')
            .trim_end_matches('}')
            .replace('-', "");
        if value.len() == 32 {
            Uuid::try_parse_ascii(value.as_bytes()).ok()
        } else {
            None
        }
    })
}

pub(super) fn invalid(message: impl Into<Cow<'static, str>>) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "message.error.validationFailed",
        message,
    )
}

fn message_body<'a>(fields: &'a Map<String, Value>, issues: &mut Issues) -> Option<&'a str> {
    let body = issues.string(fields.get("body"), "body", 1, 10_000)?;
    if !body.is_empty() && trim_coercion_whitespace(body).is_empty() {
        issues.push("body", "Message body must be non-empty");
    }
    Some(body)
}

fn attachment(value: &Value, index: usize, issues: &mut Issues) -> Option<Attachment> {
    let field = format!("attachments.{index}");
    let Some(fields) = value.as_object() else {
        issues.expected(&field, "object", Some(value));
        return None;
    };
    let url_field = format!("{field}.url");
    if fields
        .get("url")
        .and_then(Value::as_str)
        .is_some_and(|value| !safe_attachment_url(value))
    {
        issues.push(&url_field, "Invalid URL");
    }
    let url = issues.string(fields.get("url"), &url_field, 0, 2048);
    let mime = issues.string(fields.get("mime"), &format!("{field}.mime"), 1, 255);
    Some(Attachment {
        url: url?.to_owned(),
        mime: mime?.to_owned(),
    })
}

fn object(value: &Value) -> Result<&Map<String, Value>, Error> {
    value.as_object().ok_or_else(|| {
        invalid(format!(
            ": {}",
            ValidationIssue::expected("", "object", Some(value)).message
        ))
    })
}

#[derive(Default)]
struct Issues(Vec<String>);

impl Issues {
    fn push(&mut self, field: &str, message: impl std::fmt::Display) {
        self.0.push(format!("{field}: {message}"));
    }

    fn expected(&mut self, field: &str, kind: &str, value: Option<&Value>) {
        self.push(field, ValidationIssue::expected(field, kind, value).message);
    }

    fn string<'a>(
        &mut self,
        value: Option<&'a Value>,
        field: &str,
        min: usize,
        max: usize,
    ) -> Option<&'a str> {
        let Some(text) = value.and_then(Value::as_str) else {
            self.expected(field, "string", value);
            return None;
        };
        let length = text.encode_utf16().count();
        if length < min {
            self.push(
                field,
                format_args!("Too small: expected string to have >={min} characters"),
            );
        } else if length > max {
            self.push(
                field,
                format_args!("Too big: expected string to have <={max} characters"),
            );
        }
        Some(text)
    }

    fn finish(self) -> Result<(), Error> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(invalid(self.0.join(", ")))
        }
    }
}
