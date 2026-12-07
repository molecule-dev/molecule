//! Typed body, path, and query validation with Molecule response envelopes.

use std::collections::BTreeMap;
use std::marker::PhantomData;
use std::sync::Arc;

use axum::Json;
use axum::extract::{FromRequest, FromRequestParts, Path, Request};
use axum::http::{Extensions, StatusCode, request::Parts};
use axum::response::{IntoResponse, Response};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::body::JsonBody;
use crate::bond::Registry;
use crate::i18n::{TranslateOptions, translate};

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ValidationIssue {
    pub field: String,
    pub message: String,
    pub code: String,
}

impl ValidationIssue {
    pub fn new(field: impl Into<String>, message: impl Into<String>, code: &str) -> Self {
        Self {
            field: field.into(),
            message: message.into(),
            code: code.to_owned(),
        }
    }
}

pub trait Schema {
    type Output;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>>;
}

/// Deserialization produces a concrete domain type whose declared fields are safe to persist.
pub struct SerdeSchema<T>(PhantomData<fn() -> T>);

impl<T: DeserializeOwned> Schema for SerdeSchema<T> {
    type Output = T;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        serde_path_to_error::deserialize(input).map_err(|error| {
            let field = error
                .path()
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(".");
            vec![ValidationIssue::new(
                field,
                "Invalid request field",
                "invalid_type",
            )]
        })
    }
}

pub type FailureBody = dyn Fn(Vec<ValidationIssue>) -> Value + Send + Sync;

/// Install as an Axum extension on the route or router sharing a response contract.
#[derive(Clone)]
pub struct ValidationOptions {
    pub status: StatusCode,
    pub body: Option<Arc<FailureBody>>,
}

impl Default for ValidationOptions {
    fn default() -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            body: None,
        }
    }
}

#[derive(Clone)]
struct FailureResponse {
    options: ValidationOptions,
    message: String,
}

impl FailureResponse {
    fn from_extensions(extensions: &Extensions) -> Self {
        let options: ValidationOptions = extensions.get().cloned().unwrap_or_default();
        let fallback = "Validation failed";
        let message = extensions.get::<Arc<Registry>>().map_or_else(
            || fallback.to_owned(),
            |registry| {
                translate(
                    registry,
                    "validation.failed",
                    None,
                    TranslateOptions {
                        default_value: Some(fallback),
                        ..TranslateOptions::default()
                    },
                )
            },
        );
        Self { options, message }
    }

    fn answer(self, issues: Vec<ValidationIssue>) -> Response {
        let body = match self.options.body {
            Some(format) => format(issues),
            None => json!({"error": self.message, "errors": issues}),
        };
        (self.options.status, Json(body)).into_response()
    }
}

pub struct ValidatedBody<T: Schema>(pub T::Output);
pub struct ValidatedParams<T: Schema>(pub T::Output);
pub struct ValidatedQuery<T: Schema>(pub T::Output);

impl<S: Send + Sync, T: Schema> FromRequest<S> for ValidatedBody<T> {
    type Rejection = Response;

    async fn from_request(request: Request, state: &S) -> Result<Self, Self::Rejection> {
        let failure = FailureResponse::from_extensions(request.extensions());
        let body = JsonBody::<Value>::from_request(request, state)
            .await
            .map_err(IntoResponse::into_response)?;
        T::parse(body.value)
            .map(Self)
            .map_err(|issues| failure.answer(issues))
    }
}

impl<S: Send + Sync, T: Schema> FromRequestParts<S> for ValidatedParams<T> {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let failure = FailureResponse::from_extensions(&parts.extensions);
        let Path(params) = Path::<BTreeMap<String, String>>::from_request_parts(parts, state)
            .await
            .map_err(|_| {
                failure.clone().answer(vec![ValidationIssue::new(
                    "",
                    "Invalid route parameters",
                    "invalid_type",
                )])
            })?;
        let input = params
            .into_iter()
            .map(|(key, value)| (key, Value::String(value)))
            .collect();
        T::parse(Value::Object(input))
            .map(Self)
            .map_err(|issues| failure.answer(issues))
    }
}

impl<S: Send + Sync, T: Schema> FromRequestParts<S> for ValidatedQuery<T> {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let mut input = Map::new();
        for (key, value) in
            url::form_urlencoded::parse(parts.uri.query().unwrap_or_default().as_bytes())
        {
            let value = Value::String(value.into_owned());
            input
                .entry(key.into_owned())
                .and_modify(|previous| {
                    if let Value::Array(values) = previous {
                        values.push(value.clone());
                    } else {
                        *previous = Value::Array(vec![previous.take(), value.clone()]);
                    }
                })
                .or_insert(value);
        }
        T::parse(Value::Object(input))
            .map(Self)
            .map_err(|issues| FailureResponse::from_extensions(&parts.extensions).answer(issues))
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Order {
    Asc,
    #[default]
    Desc,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaginationQuery {
    pub page: u64,
    pub per_page: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sort: Option<String>,
    pub order: Order,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct SearchQuery {
    #[serde(flatten)]
    pub pagination: PaginationQuery,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub q: Option<String>,
}

pub struct PaginationSchema;
pub struct SearchSchema;
pub struct IdParamSchema;

impl Schema for PaginationSchema {
    type Output = PaginationQuery;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let mut issues = Vec::new();
        let pagination = parse_pagination(&input, &mut issues);
        if issues.is_empty() {
            Ok(pagination)
        } else {
            Err(issues)
        }
    }
}

impl Schema for SearchSchema {
    type Output = SearchQuery;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let mut issues = Vec::new();
        let pagination = parse_pagination(&input, &mut issues);
        let q = optional_text(&input, "q", &mut issues);
        if issues.is_empty() {
            Ok(SearchQuery { pagination, q })
        } else {
            Err(issues)
        }
    }
}

impl Schema for IdParamSchema {
    type Output = Uuid;

    fn parse(input: Value) -> Result<Self::Output, Vec<ValidationIssue>> {
        let id = input.get("id").and_then(Value::as_str).ok_or_else(|| {
            vec![ValidationIssue::new(
                "id",
                "Expected a UUID string",
                "invalid_type",
            )]
        })?;
        if id.len() == 36 {
            if let Ok(uuid) = Uuid::parse_str(id) {
                if uuid.is_nil()
                    || uuid.is_max()
                    || (uuid.get_variant() == uuid::Variant::RFC4122
                        && (1..=8).contains(&uuid.get_version_num()))
                {
                    return Ok(uuid);
                }
            }
        }
        Err(vec![ValidationIssue::new(
            "id",
            "Invalid UUID",
            "invalid_format",
        )])
    }
}

fn parse_pagination(input: &Value, issues: &mut Vec<ValidationIssue>) -> PaginationQuery {
    let page = positive_integer(input, "page", 1, 9_007_199_254_740_991, issues);
    let per_page = positive_integer(input, "perPage", 20, 100, issues);
    let sort = optional_text(input, "sort", issues);
    let order = match input.get("order") {
        Some(value) if value == "asc" => Order::Asc,
        None => Order::Desc,
        Some(value) if value == "desc" => Order::Desc,
        Some(_) => {
            issues.push(ValidationIssue::new(
                "order",
                "Invalid option: expected one of \"asc\"|\"desc\"",
                "invalid_value",
            ));
            Order::Desc
        }
    };
    PaginationQuery {
        page,
        per_page,
        sort,
        order,
    }
}

fn optional_text(input: &Value, key: &str, issues: &mut Vec<ValidationIssue>) -> Option<String> {
    match input.get(key) {
        Some(Value::String(value)) => Some(value.clone()),
        None => None,
        Some(_) => {
            issues.push(ValidationIssue::new(
                key,
                "Expected a string",
                "invalid_type",
            ));
            None
        }
    }
}

fn positive_integer(
    input: &Value,
    key: &str,
    default: u64,
    max: u64,
    issues: &mut Vec<ValidationIssue>,
) -> u64 {
    let Some(value) = input.get(key) else {
        return default;
    };
    let number = match value {
        Value::Number(raw) => raw.as_f64(),
        Value::String(raw) if raw.trim().is_empty() => Some(0.0),
        Value::String(raw) => raw.trim().parse::<f64>().ok(),
        _ => None,
    };
    let (message, code) = match number {
        Some(number)
            if number.is_finite()
                && number.fract() == 0.0
                && number > 0.0
                && number <= max as f64 =>
        {
            return number as u64;
        }
        Some(number) if number.is_finite() && number.fract() == 0.0 && number <= 0.0 => (
            "Too small: expected number to be >0".to_owned(),
            "too_small",
        ),
        Some(number) if number.is_finite() && number.fract() == 0.0 => {
            (format!("Too big: expected number to be <={max}"), "too_big")
        }
        _ => ("Expected an integer".to_owned(), "invalid_type"),
    };
    issues.push(ValidationIssue::new(key, message, code));
    default
}

#[derive(Debug, Serialize)]
pub struct DataResponse<T> {
    pub data: T,
}

pub fn success<T>(data: T) -> DataResponse<T> {
    DataResponse { data }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pagination {
    pub page: u64,
    pub per_page: u64,
    pub total: u64,
    pub total_pages: u64,
    pub has_more: bool,
}

#[derive(Debug, Serialize)]
pub struct PaginatedResponse<T> {
    pub data: Vec<T>,
    pub pagination: Pagination,
}

pub fn paginated<T>(data: Vec<T>, total: u64, query: &PaginationQuery) -> PaginatedResponse<T> {
    let per_page = query.per_page.max(1);
    PaginatedResponse {
        data,
        pagination: Pagination {
            page: query.page,
            per_page,
            total,
            total_pages: total.div_ceil(per_page),
            has_more: query.page.saturating_mul(per_page) < total,
        },
    }
}

#[derive(Debug, Serialize)]
pub struct FieldError {
    pub field: String,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct ErrorResponse {
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub errors: Option<Vec<FieldError>>,
}

pub fn error(message: impl Into<String>, errors: Option<Vec<FieldError>>) -> ErrorResponse {
    ErrorResponse {
        error: message.into(),
        errors,
    }
}
