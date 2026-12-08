use jsonschema::{Draft, ValidationError, Validator, error::ValidationErrorKind};
use serde::de::DeserializeOwned;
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

pub type SectionSource = fn(Section, Value) -> Result<Value, ValidationIssue>;

/// Typed parsers attached to an operation and omitted from the published document.
#[derive(Clone, Copy, Debug, Default)]
pub struct RequestSource {
    pub params: Option<SectionSource>,
    pub query: Option<SectionSource>,
    pub headers: Option<SectionSource>,
    pub body: Option<SectionSource>,
}

/// Apply a Rust request type's deserialization, defaults, and serialization contract.
pub fn serde_source<T: DeserializeOwned + Serialize>(
    section: Section,
    value: Value,
) -> Result<Value, ValidationIssue> {
    let invalid = |path| ValidationIssue {
        section,
        path,
        message: "Invalid request field".into(),
        code: "invalid_type".into(),
    };
    let parsed = serde_path_to_error::deserialize::<_, T>(value).map_err(|error| {
        invalid(
            error
                .path()
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join("."),
        )
    })?;
    serde_json::to_value(parsed).map_err(|_| invalid(String::new()))
}

/// A compiled OpenAPI request validator. Documents and references are resolved locally.
pub struct RequestValidator {
    params: Option<Validator>,
    query: Option<Validator>,
    headers: Option<Validator>,
    body: Option<Validator>,
    body_required: bool,
    source: RequestSource,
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
        let params = compile_optional(
            &root,
            operation
                .source_schemas
                .params
                .as_ref()
                .map(|schema| schema.as_value().clone())
                .or_else(|| parameter_as_object(operation, Location::Path)),
        )?;
        let query = compile_optional(
            &root,
            operation
                .source_schemas
                .query
                .as_ref()
                .map(|schema| schema.as_value().clone())
                .or_else(|| parameter_as_object(operation, Location::Query)),
        )?;
        let headers = match &operation.source_schemas.headers {
            Some(headers) => Some(canonical_header_schema(headers.as_value().clone())?),
            None => parameter_as_object(operation, Location::Header),
        };
        let headers = compile_optional(&root, headers)?;
        let body_required = operation
            .request_body
            .as_ref()
            .is_some_and(|body| body.required);
        let body = if let Some(body) = &operation.request_body {
            let media = match content_type {
                Some(content_type) => {
                    let media = content_type.split(';').next().unwrap_or_default().trim();
                    body.content.iter().find_map(|(content_type, definition)| {
                        content_type
                            .eq_ignore_ascii_case(media)
                            .then_some(definition)
                    })
                }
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
            source: operation.source,
        })
    }

    pub fn validate(
        &self,
        mut request: RequestPayload,
    ) -> Result<RequestPayload, Vec<ValidationIssue>> {
        let mut issues = Vec::new();
        for (section, validator, source, input) in [
            (
                Section::Params,
                self.params.as_ref(),
                self.source.params,
                &mut request.params,
            ),
            (
                Section::Query,
                self.query.as_ref(),
                self.source.query,
                &mut request.query,
            ),
            (
                Section::Headers,
                self.headers.as_ref(),
                self.source.headers,
                &mut request.headers,
            ),
        ] {
            let object = input.take().unwrap_or_default();
            let object = if section == Section::Headers {
                canonical_headers(object, &mut issues)
            } else {
                object
            };
            match apply_source(source, Value::Object(object), section, &mut issues) {
                Some(value @ Value::Object(_)) => {
                    collect(validator, &value, section, &mut issues);
                    if let Value::Object(value) = value {
                        *input = Some(value);
                    }
                }
                Some(_) if issues.len() < MAX_ISSUES => issues.push(ValidationIssue {
                    section,
                    path: String::new(),
                    message: "Invalid request section".into(),
                    code: "invalid_type".into(),
                }),
                _ => {}
            }
        }
        if let Some(source) = self.source.body {
            let value = request.body.take().unwrap_or(Value::Null);
            request.body = apply_source(Some(source), value, Section::Body, &mut issues);
        }
        if let Some(value) = &request.body {
            collect(self.body.as_ref(), value, Section::Body, &mut issues);
        } else if self.source.body.is_none() && self.body_required && issues.len() < MAX_ISSUES {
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

fn canonical_header_schema(mut schema: Value) -> Result<Value, BuildError> {
    if let Some(properties) = schema.get_mut("properties").and_then(Value::as_object_mut) {
        for (key, value) in std::mem::take(properties) {
            if properties.insert(key.to_ascii_lowercase(), value).is_some() {
                return Err(BuildError::InvalidSchema);
            }
        }
    }
    if let Some(required) = schema.get_mut("required").and_then(Value::as_array_mut) {
        for name in required {
            if let Some(text) = name.as_str() {
                *name = Value::String(text.to_ascii_lowercase());
            }
        }
    }
    Ok(schema)
}

fn apply_source(
    source: Option<SectionSource>,
    value: Value,
    section: Section,
    issues: &mut Vec<ValidationIssue>,
) -> Option<Value> {
    let Some(source) = source else {
        return Some(value);
    };
    match source(section, value) {
        Ok(value) => Some(value),
        Err(issue) => {
            if issues.len() < MAX_ISSUES {
                issues.push(issue);
            }
            None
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
