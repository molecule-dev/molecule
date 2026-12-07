use jsonschema::{Draft, ValidationError, Validator, error::ValidationErrorKind};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{BuildError, Document, Location, Operation};

const MAX_ISSUES: usize = 32;

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct RequestPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<Value>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Section {
    Params,
    Query,
    Headers,
    Body,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ValidationIssue {
    #[serde(rename = "in")]
    pub section: Section,
    pub path: String,
    pub message: String,
    pub code: String,
}

/// A compiled OpenAPI request validator. Documents and references are resolved locally.
pub struct RequestValidator {
    params: Option<Validator>,
    query: Option<Validator>,
    headers: Option<Validator>,
    body: Option<Validator>,
    body_required: bool,
}

impl RequestValidator {
    pub fn new(document: &Document, operation: &Operation) -> Result<Self, BuildError> {
        Self::for_content_type(document, operation, None)
    }

    pub fn for_content_type(
        document: &Document,
        operation: &Operation,
        content_type: Option<&str>,
    ) -> Result<Self, BuildError> {
        let root = serde_json::to_value(document).map_err(|_| BuildError::Encoding)?;
        let params = compile_optional(&root, parameter_as_object(operation, Location::Path))?;
        let query = compile_optional(&root, parameter_as_object(operation, Location::Query))?;
        let headers = compile_optional(&root, parameter_as_object(operation, Location::Header))?;
        let body_required = operation
            .request_body
            .as_ref()
            .is_some_and(|body| body.required);
        let body = if let Some(body) = &operation.request_body {
            let media = match content_type {
                Some(content_type) => body.content.get(content_type),
                None => body
                    .content
                    .get(super::JSON)
                    .or_else(|| body.content.values().next()),
            }
            .ok_or(BuildError::InvalidSchema)?;
            Some(compile(&root, media.schema.as_value().clone())?)
        } else {
            None
        };
        Ok(Self {
            params,
            query,
            headers,
            body,
            body_required,
        })
    }

    pub fn validate(
        &self,
        mut request: RequestPayload,
    ) -> Result<RequestPayload, Vec<ValidationIssue>> {
        let mut issues = Vec::new();
        for (section, validator, input) in [
            (Section::Params, self.params.as_ref(), &mut request.params),
            (Section::Query, self.query.as_ref(), &mut request.query),
            (
                Section::Headers,
                self.headers.as_ref(),
                &mut request.headers,
            ),
        ] {
            let object = input.take().unwrap_or_default();
            let object = if section == Section::Headers {
                canonical_headers(object, &mut issues)
            } else {
                object
            };
            let value = Value::Object(object);
            collect(validator, &value, section, &mut issues);
            if let Value::Object(value) = value {
                *input = Some(value);
            }
        }
        if let Some(value) = &request.body {
            collect(self.body.as_ref(), value, Section::Body, &mut issues);
        } else if self.body_required && issues.len() < MAX_ISSUES {
            issues.push(ValidationIssue {
                section: Section::Body,
                path: String::new(),
                message: "required".to_owned(),
                code: "invalid_type".to_owned(),
            });
        }
        if issues.is_empty() {
            Ok(request)
        } else {
            Err(issues)
        }
    }
}

fn canonical_headers(
    object: Map<String, Value>,
    issues: &mut Vec<ValidationIssue>,
) -> Map<String, Value> {
    let mut canonical = Map::new();
    for (name, value) in object {
        let name = name.to_ascii_lowercase();
        if canonical.insert(name.clone(), value).is_some() && issues.len() < MAX_ISSUES {
            issues.push(ValidationIssue {
                section: Section::Headers,
                path: name,
                message: "duplicate HTTP header".to_owned(),
                code: "invalid_type".to_owned(),
            });
        }
    }
    canonical
}

fn compile_optional(root: &Value, schema: Option<Value>) -> Result<Option<Validator>, BuildError> {
    schema.map(|schema| compile(root, schema)).transpose()
}

fn compile(root: &Value, schema: Value) -> Result<Validator, BuildError> {
    let mut root = root.clone();
    root["allOf"] = json!([schema]);
    jsonschema::options()
        .with_draft(Draft::Draft202012)
        .should_validate_formats(true)
        .build(&root)
        .map_err(|_| BuildError::InvalidSchema)
}

fn parameter_as_object(operation: &Operation, location: Location) -> Option<Value> {
    let mut properties = Map::new();
    let mut required = Vec::new();
    for parameter in operation
        .parameters
        .iter()
        .filter(|parameter| parameter.location == location)
    {
        let name = if location == Location::Header {
            parameter.name.to_ascii_lowercase()
        } else {
            parameter.name.clone()
        };
        if parameter.required || location == Location::Path {
            required.push(name.clone());
        }
        properties.insert(name, parameter.schema.as_value().clone());
    }
    (!properties.is_empty())
        .then(|| json!({"type":"object","properties":properties,"required":required}))
}

fn collect(
    validator: Option<&Validator>,
    value: &Value,
    section: Section,
    issues: &mut Vec<ValidationIssue>,
) {
    if let Some(validator) = validator {
        issues.extend(
            validator
                .iter_errors(value)
                .take(MAX_ISSUES.saturating_sub(issues.len()))
                .map(|error| issue(section, &error)),
        );
    }
}

fn issue(section: Section, error: &ValidationError<'_>) -> ValidationIssue {
    let pointer = error.instance_path().to_string();
    let mut path = pointer
        .strip_prefix('/')
        .map(|path| {
            path.split('/')
                .map(|segment| segment.replace("~1", "/").replace("~0", "~"))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let (message, code) = match error.kind() {
        ValidationErrorKind::Required { property } => {
            if let Some(property) = property.as_str() {
                path.push(property.to_owned());
            }
            ("required", "invalid_type")
        }
        ValidationErrorKind::Type { .. } => ("invalid value type", "invalid_type"),
        ValidationErrorKind::AdditionalProperties { .. }
        | ValidationErrorKind::UnevaluatedProperties { .. } => {
            ("unexpected property", "unrecognized_keys")
        }
        ValidationErrorKind::AnyOf { .. }
        | ValidationErrorKind::OneOfMultipleValid { .. }
        | ValidationErrorKind::OneOfNotValid { .. } => {
            ("no unique schema alternative matched", "invalid_union")
        }
        ValidationErrorKind::Constant { .. } => ("invalid literal value", "invalid_literal"),
        ValidationErrorKind::Enum { .. } => (
            "value is outside the allowed enumeration",
            "invalid_enum_value",
        ),
        ValidationErrorKind::MinLength { .. }
        | ValidationErrorKind::MinItems { .. }
        | ValidationErrorKind::Minimum { .. }
        | ValidationErrorKind::ExclusiveMinimum { .. } => ("value is too small", "too_small"),
        ValidationErrorKind::MaxLength { .. }
        | ValidationErrorKind::MaxItems { .. }
        | ValidationErrorKind::Maximum { .. }
        | ValidationErrorKind::ExclusiveMaximum { .. } => ("value is too large", "too_big"),
        ValidationErrorKind::Pattern { .. } | ValidationErrorKind::Format { .. } => {
            ("invalid string format", "invalid_string")
        }
        _ => ("value does not satisfy the schema", "invalid_value"),
    };
    ValidationIssue {
        section,
        path: path.join("."),
        message: message.to_owned(),
        code: code.to_owned(),
    }
}
