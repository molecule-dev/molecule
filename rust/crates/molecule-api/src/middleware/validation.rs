//! Typed body, path, and query validation with Molecule response envelopes.

use std::collections::BTreeMap;
use std::marker::PhantomData;
use std::sync::Arc;

use axum::Json;
use axum::extract::{FromRequest, FromRequestParts, Path, Request};
use axum::http::{Extensions, StatusCode, request::Parts};
use axum::response::{IntoResponse, Response};
use num_bigint::BigUint;
use num_traits::ToPrimitive;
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

    /// Describe the input type received by a Molecule schema.
    pub fn expected(field: &str, kind: &str, value: Option<&Value>) -> Self {
        let actual = match value {
            None => "undefined",
            Some(Value::Null) => "null",
            Some(Value::Bool(_)) => "boolean",
            Some(Value::Number(_)) => "number",
            Some(Value::String(_)) => "string",
            Some(Value::Array(_)) => "array",
            Some(Value::Object(_)) => "object",
        };
        Self::new(
            field,
            format!("Invalid input: expected {kind}, received {actual}"),
            "invalid_type",
        )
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

/// Validate all request parts in Molecule's body, path, then query order.
pub struct ValidatedRequest<B: Schema, P: Schema, Q: Schema> {
    pub body: B::Output,
    pub params: P::Output,
    pub query: Q::Output,
}

impl<S, B, P, Q> FromRequest<S> for ValidatedRequest<B, P, Q>
where
    S: Send + Sync,
    B: Schema,
    B::Output: Send,
    P: Schema,
    P::Output: Send,
    Q: Schema,
{
    type Rejection = Response;

    async fn from_request(request: Request, state: &S) -> Result<Self, Self::Rejection> {
        let (mut parts, body) = request.into_parts();
        let request = Request::from_parts(parts.clone(), body);
        let ValidatedBody(body) = ValidatedBody::<B>::from_request(request, state).await?;
        let ValidatedParams(params) =
            ValidatedParams::<P>::from_request_parts(&mut parts, state).await?;
        let ValidatedQuery(query) =
            ValidatedQuery::<Q>::from_request_parts(&mut parts, state).await?;
        Ok(Self {
            body,
            params,
            query,
        })
    }
}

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
        let input = query_values(parts.uri.query().unwrap_or_default());
        T::parse(Value::Object(input))
            .map(Self)
            .map_err(|issues| FailureResponse::from_extensions(&parts.extensions).answer(issues))
    }
}

/// Parse URL-encoded query parameters, preserving repeated names in wire order.
pub fn query_values(query: &str) -> Map<String, Value> {
    let mut input = Map::new();
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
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
    input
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
        let input = expect_object(&input)?;
        let mut issues = Vec::new();
        let pagination = parse_pagination(input, &mut issues);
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
        let input = expect_object(&input)?;
        let mut issues = Vec::new();
        let pagination = parse_pagination(input, &mut issues);
        let q = optional_text(input, "q", &mut issues);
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
        uuid_field("id", expect_object(&input)?.get("id")).map_err(|issue| vec![issue])
    }
}

/// Read the canonical UUID format and report the original request field.
pub fn uuid_field(field: &str, value: Option<&Value>) -> Result<Uuid, ValidationIssue> {
    let id = value
        .and_then(Value::as_str)
        .ok_or_else(|| ValidationIssue::expected(field, "string", value))?;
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
    Err(ValidationIssue::new(
        field,
        "Invalid UUID",
        "invalid_format",
    ))
}

fn parse_pagination(
    input: &Map<String, Value>,
    issues: &mut Vec<ValidationIssue>,
) -> PaginationQuery {
    let page = positive_integer(input, "page", 1, None, issues);
    let per_page = positive_integer(input, "perPage", 20, Some(100), issues);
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

fn optional_text(
    input: &Map<String, Value>,
    key: &str,
    issues: &mut Vec<ValidationIssue>,
) -> Option<String> {
    match input.get(key) {
        Some(Value::String(value)) => Some(value.clone()),
        None => None,
        Some(value) => {
            issues.push(ValidationIssue::expected(key, "string", Some(value)));
            None
        }
    }
}

fn positive_integer(
    input: &Map<String, Value>,
    key: &str,
    default: u64,
    max: Option<u64>,
    issues: &mut Vec<ValidationIssue>,
) -> u64 {
    let Some(value) = input.get(key) else {
        return default;
    };
    let number = coerce_number(value);
    let first_issue = issues.len();
    let invalid = match number {
        n if n.is_nan() => Some("Invalid input: expected number, received NaN"),
        f64::INFINITY => Some("Invalid input: expected number, received Infinity"),
        f64::NEG_INFINITY => Some("Invalid input: expected number, received -Infinity"),
        n if n.fract() != 0.0 => Some("Invalid input: expected int, received number"),
        _ => None,
    };
    if let Some(message) = invalid {
        issues.push(ValidationIssue::new(key, message, "invalid_type"));
        return default;
    }
    const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
    if number > MAX_SAFE {
        issues.push(ValidationIssue::new(
            key,
            "Too big: expected int to be <=9007199254740991",
            "too_big",
        ));
    } else if number < -MAX_SAFE {
        issues.push(ValidationIssue::new(
            key,
            "Too small: expected int to be >=-9007199254740991",
            "too_small",
        ));
    }
    if number <= 0.0 {
        issues.push(ValidationIssue::new(
            key,
            "Too small: expected number to be >0",
            "too_small",
        ));
    }
    if let Some(max) = max.filter(|max| number > *max as f64) {
        issues.push(ValidationIssue::new(
            key,
            format!("Too big: expected number to be <={max}"),
            "too_big",
        ));
    }
    if issues.len() == first_issue {
        number as u64
    } else {
        default
    }
}

fn expect_object(input: &Value) -> Result<&Map<String, Value>, Vec<ValidationIssue>> {
    input
        .as_object()
        .ok_or_else(|| vec![ValidationIssue::expected("", "object", Some(input))])
}

/// Coerce a JSON input using the numeric semantics of the TypeScript schemas.
pub fn coerce_number(mut value: &Value) -> f64 {
    if let Value::Bool(value) = value {
        return f64::from(u8::from(*value));
    }
    while let Value::Array(items) = value {
        match items.as_slice() {
            [] => return 0.0,
            [first] => value = first,
            _ => return f64::NAN,
        }
    }
    match value {
        Value::Null => 0.0,
        Value::Number(raw) => raw.as_f64().unwrap_or(f64::NAN),
        Value::String(raw) => coerce_numeric_text(raw),
        _ => f64::NAN,
    }
}

/// Trim the whitespace that JavaScript string coercion recognizes.
pub fn trim_coercion_whitespace(raw: &str) -> &str {
    raw.trim_matches(is_javascript_whitespace)
}

/// The whitespace and line terminators matched by JavaScript trim and `\s`.
pub fn is_javascript_whitespace(ch: char) -> bool {
    matches!(ch,
        '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

/// Parse a string with JavaScript's `Number` conversion rules.
pub fn coerce_numeric_text(raw: &str) -> f64 {
    let raw = trim_coercion_whitespace(raw);
    let radix = match raw.as_bytes() {
        [b'0', b'x' | b'X', ..] => Some(16),
        [b'0', b'o' | b'O', ..] => Some(8),
        [b'0', b'b' | b'B', ..] => Some(2),
        _ => None,
    };
    if let Some(radix) = radix {
        return coerce_radix_text(&raw[2..], radix);
    }
    match raw {
        "" => 0.0,
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        number
            if number
                .bytes()
                .all(|byte| byte.is_ascii_digit() || b"eE+-.".contains(&byte)) =>
        {
            number.parse().unwrap_or(f64::NAN)
        }
        _ => f64::NAN,
    }
}

fn coerce_radix_text(raw: &str, radix: u32) -> f64 {
    if raw.is_empty() {
        return f64::NAN;
    }
    let digits = raw.trim_start_matches('0');
    if digits.is_empty() {
        return 0.0;
    }
    if !digits
        .bytes()
        .all(|digit| char::from(digit).is_digit(radix))
    {
        return f64::NAN;
    }
    if let Ok(number) = u64::from_str_radix(digits, radix) {
        return number as f64;
    }
    // Values wider than the f64 exponent limit overflow without allocating a large integer.
    let max_digits = (f64::MAX_EXP as usize).div_ceil(radix.trailing_zeros() as usize);
    if digits.len() > max_digits {
        return f64::INFINITY;
    }
    // Round the complete integer once, including digits below f64's significand width.
    BigUint::parse_bytes(digits.as_bytes(), radix)
        .and_then(|number| number.to_f64())
        .unwrap_or(f64::NAN)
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
