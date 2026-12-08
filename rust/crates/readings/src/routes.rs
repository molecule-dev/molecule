//! Axum routes for authenticated sensor ingestion and queries.

use axum::extract::{RawQuery, Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use chrono::{DateTime, Utc};
use molecule_api::database::DatabaseError;
use molecule_api::middleware::{
    body::JsonBody,
    validation::{coerce_number, query_values},
};
use molecule_api::resource::Error;
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::{Granularity, ReadingInput, ReadingQuery, ReadingStore, parse_timestamp};

/// Routes mounted under the Molecule API prefix.
pub struct Readings {
    auth: Auth,
    store: ReadingStore,
}

impl Readings {
    pub fn new(store: ReadingStore, auth: Auth) -> Self {
        Self { auth, store }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/readings", get(list).post(ingest))
            .route("/readings/bulk", post(ingest_bulk))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_readings,
            ))
            .with_state(self.store.clone())
    }
}

async fn authenticate_readings(state: State<Auth>, request: Request, next: Next) -> Response {
    match authenticate_resource(state, request, next).await {
        Ok(response) => response,
        Err(error) => {
            let response = error.into_response();
            if response.status() == StatusCode::UNAUTHORIZED {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({"error":"Unauthorized."})),
                )
                    .into_response();
            }
            response
        }
    }
}

#[derive(Deserialize)]
struct Bulk {
    readings: Vec<ReadingInput>,
}

struct Issues(Vec<Value>);

impl Issues {
    fn add(&mut self, field: impl AsRef<str>, code: &'static str, message: impl AsRef<str>) {
        self.0
            .push(json!({"field":field.as_ref(), "code":code, "message":message.as_ref()}));
    }

    fn finish(self) -> Result<(), Self> {
        if self.0.is_empty() { Ok(()) } else { Err(self) }
    }
}

impl IntoResponse for Issues {
    fn into_response(self) -> Response {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"Validation failed", "errors":self.0})),
        )
            .into_response()
    }
}

fn text_len(issues: &mut Issues, field: &str, value: &str, min: usize, max: usize) {
    let len = value.encode_utf16().count();
    if len < min {
        issues.add(
            field,
            "too_small",
            format!("Too small: expected string to have >={min} characters"),
        );
    } else if len > max {
        issues.add(
            field,
            "too_big",
            format!("Too big: expected string to have <={max} characters"),
        );
    }
}

fn validate_reading(reading: &ReadingInput, issues: &mut Issues, prefix: &str) {
    text_len(
        issues,
        &format!("{prefix}sensor_id"),
        &reading.sensor_id,
        1,
        120,
    );
    text_len(issues, &format!("{prefix}metric"), &reading.metric, 1, 80);
    if let Some(unit) = &reading.unit {
        text_len(issues, &format!("{prefix}unit"), unit, 0, 40);
    }
    if !reading.value.is_finite() {
        issues.add(
            format!("{prefix}value"),
            "invalid_type",
            "Invalid input: expected number",
        );
    }
    if reading
        .recorded_at
        .as_deref()
        .is_some_and(|value| parse_timestamp(value).is_none())
    {
        issues.add(
            format!("{prefix}recorded_at"),
            "invalid_format",
            "Invalid timestamp",
        );
    }
}

fn validate_date(
    issues: &mut Issues,
    field: &'static str,
    value: Option<&str>,
) -> Option<DateTime<Utc>> {
    let value = value.filter(|value| !value.is_empty())?;
    if let Some(parsed) = parse_timestamp(value) {
        return Some(parsed);
    }
    issues.add(field, "invalid_format", "Invalid timestamp");
    None
}

fn query_string<'a>(
    query: &'a Map<String, Value>,
    issues: &mut Issues,
    field: &'static str,
) -> Option<&'a str> {
    match query.get(field) {
        None => None,
        Some(Value::String(value)) => Some(value),
        Some(_) => {
            issues.add(
                field,
                "invalid_type",
                "Invalid input: expected string, received array",
            );
            None
        }
    }
}

fn query_limit(value: &Value, issues: &mut Issues) -> Option<u32> {
    const MAX_SAFE_INT: f64 = 9_007_199_254_740_991.0;
    let limit = coerce_number(value);
    let invalid = match limit {
        n if n.is_nan() => Some("Invalid input: expected number, received NaN"),
        f64::INFINITY => Some("Invalid input: expected number, received Infinity"),
        f64::NEG_INFINITY => Some("Invalid input: expected number, received -Infinity"),
        n if n.fract() != 0.0 => Some("Invalid input: expected int, received number"),
        _ => None,
    };
    if let Some(message) = invalid {
        issues.add("limit", "invalid_type", message);
        return None;
    }
    if limit > MAX_SAFE_INT {
        issues.add(
            "limit",
            "too_big",
            "Too big: expected int to be <=9007199254740991",
        );
    } else if limit < -MAX_SAFE_INT {
        issues.add(
            "limit",
            "too_small",
            "Too small: expected int to be >=-9007199254740991",
        );
    }
    if limit < 1.0 {
        issues.add("limit", "too_small", "Too small: expected number to be >=1");
    } else if limit > 10_000.0 {
        issues.add("limit", "too_big", "Too big: expected number to be <=10000");
    } else {
        return Some(limit as u32);
    }
    None
}

fn parse_query(query: &str) -> Result<(Granularity, ReadingQuery), Issues> {
    let query = query_values(query);
    let mut issues = Issues(Vec::new());
    let sensor_id = query_string(&query, &mut issues, "sensor_id").map(str::to_owned);
    let metric = query_string(&query, &mut issues, "metric").map(str::to_owned);
    let from = query_string(&query, &mut issues, "from");
    let to = query_string(&query, &mut issues, "to");
    let granularity = match query.get("granularity") {
        None => Granularity::Raw,
        Some(value) if value == "raw" => Granularity::Raw,
        Some(value) if value == "5min" => Granularity::FiveMinutes,
        Some(value) if value == "hour" => Granularity::Hour,
        Some(value) if value == "day" => Granularity::Day,
        _ => {
            issues.add(
                "granularity",
                "invalid_value",
                "Invalid option: expected one of \"raw\"|\"5min\"|\"hour\"|\"day\"",
            );
            Granularity::Raw
        }
    };
    let limit = query
        .get("limit")
        .and_then(|value| query_limit(value, &mut issues));
    let from = validate_date(&mut issues, "from", from);
    let to = validate_date(&mut issues, "to", to);
    issues.finish()?;
    Ok((
        granularity,
        ReadingQuery {
            sensor_id,
            metric,
            from,
            to,
            limit,
        },
    ))
}

fn storage_failed(_: DatabaseError) -> Response {
    Error::failed("resource.error.unknownError", "Something went wrong.").into_response()
}

async fn ingest(
    State(store): State<ReadingStore>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    body: JsonBody<ReadingInput>,
) -> Result<Response, Response> {
    let mut issues = Issues(Vec::new());
    validate_reading(&body.value, &mut issues, "");
    issues.finish().map_err(IntoResponse::into_response)?;
    let row = store
        .ingest(owner, &body.value)
        .await
        .map_err(storage_failed)?;
    Ok((StatusCode::CREATED, Json(row)).into_response())
}

async fn ingest_bulk(
    State(store): State<ReadingStore>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    body: JsonBody<Bulk>,
) -> Result<Response, Response> {
    let mut issues = Issues(Vec::new());
    match body.value.readings.len() {
        0 => issues.add(
            "readings",
            "too_small",
            "Too small: expected array to have >=1 items",
        ),
        1..=10_000 => {
            for (index, reading) in body.value.readings.iter().enumerate() {
                validate_reading(reading, &mut issues, &format!("readings.{index}."));
            }
        }
        _ => issues.add(
            "readings",
            "too_big",
            "Too big: expected array to have <=10000 items",
        ),
    }
    issues.finish().map_err(IntoResponse::into_response)?;
    let inserted = store
        .ingest_bulk(owner, &body.value.readings)
        .await
        .map_err(storage_failed)?;
    Ok((StatusCode::CREATED, Json(json!({"inserted":inserted}))).into_response())
}

async fn list(
    State(store): State<ReadingStore>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    RawQuery(query): RawQuery,
) -> Result<Response, Response> {
    let (granularity, query) =
        parse_query(query.as_deref().unwrap_or_default()).map_err(IntoResponse::into_response)?;
    if granularity == Granularity::Raw {
        let data = store
            .list_raw(owner, &query)
            .await
            .map_err(storage_failed)?;
        return Ok(Json(data).into_response());
    }
    let data = store
        .list_aggregated(owner, granularity, &query)
        .await
        .map_err(storage_failed)?;
    Ok(Json(data).into_response())
}
