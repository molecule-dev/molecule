use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, Query, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use chrono::{DateTime, NaiveDate, TimeDelta, Utc};
use molecule_api::{
    bond::Registry,
    database::DatabaseError,
    i18n::{TranslateOptions, translate},
    middleware::body::JsonBody,
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{CreateMedication, Details, LogDose, MedicationStore, UpdateMedication};

#[derive(Clone)]
struct Resource {
    store: MedicationStore,
    registry: Arc<Registry>,
}

pub struct Medications {
    auth: Auth,
    resource: Resource,
}

impl Medications {
    pub fn new(store: MedicationStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            auth,
            resource: Resource { store, registry },
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/medications", get(list).post(create))
            .route("/medications/adherence", get(adherence))
            .route("/medications/{id}", get(read).put(update).delete(remove))
            .route("/medications/{id}/logs", get(logs).post(log))
            .route_layer(middleware::from_fn_with_state(self.auth.clone(), authorize))
            .with_state(self.resource.clone())
    }
}

async fn authorize(state: State<Auth>, request: Request, next: Next) -> Response {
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

type ApiResult = Result<Response, Failure>;

enum Failure {
    NotFound(String),
    Invalid(Vec<Value>),
    Unavailable,
}

impl From<DatabaseError> for Failure {
    fn from(_: DatabaseError) -> Self {
        Self::Unavailable
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        match self {
            Self::NotFound(message) => (StatusCode::NOT_FOUND, Json(json!({"error":message}))).into_response(),
            Self::Invalid(errors) => (StatusCode::BAD_REQUEST, Json(json!({"error":"Validation failed","errors":errors}))).into_response(),
            Self::Unavailable => (StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error":"Something went wrong.","errorKey":"resource.error.unknownError"}))).into_response(),
        }
    }
}

impl Resource {
    fn missing(&self) -> Failure {
        Failure::NotFound(translate(
            &self.registry,
            "medication.notFound",
            None,
            TranslateOptions {
                default_value: Some("Medication not found"),
                ..TranslateOptions::default()
            },
        ))
    }

    fn id(&self, value: &str) -> Result<Uuid, Failure> {
        Uuid::parse_str(value).map_err(|_| self.missing())
    }
}

#[derive(Default)]
struct Validation(Vec<Value>);

impl Validation {
    fn add(&mut self, field: &str, code: &'static str, message: impl Into<String>) {
        self.0
            .push(json!({"field":field,"code":code,"message":message.into()}));
    }

    fn text(&mut self, name: &str, value: Option<&str>, minimum: usize, maximum: usize) {
        let Some(value) = value else { return };
        let length = value.encode_utf16().count();
        if length < minimum {
            self.add(
                name,
                "too_small",
                format!("Too small: expected string to have >={minimum} characters"),
            );
        } else if length > maximum {
            self.add(
                name,
                "too_big",
                format!("Too big: expected string to have <={maximum} characters"),
            );
        }
    }

    fn details(&mut self, details: &Details) {
        for (name, value, limit) in [
            ("generic_name", &details.generic_name, 255),
            ("unit", &details.unit, 40),
        ] {
            self.text(
                name,
                value.as_ref().and_then(|value| value.as_deref()),
                0,
                limit,
            );
        }
        if let Some(times) = &details.times_of_day {
            for (index, time) in times.iter().enumerate() {
                let bytes = time.as_bytes();
                if bytes.len() != 5
                    || bytes[2] != b':'
                    || bytes[..2]
                        .iter()
                        .chain(&bytes[3..])
                        .any(|byte| !byte.is_ascii_digit())
                {
                    self.add(
                        &format!("times_of_day.{index}"),
                        "invalid_format",
                        "Invalid string: must match pattern /^\\d{2}:\\d{2}$/",
                    );
                }
            }
        }
        self.text(
            "notes",
            details.notes.as_ref().and_then(|value| value.as_deref()),
            0,
            2000,
        );
    }

    fn finish(self) -> Result<(), Failure> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(Failure::Invalid(self.0))
        }
    }
}

#[derive(Default, Deserialize)]
struct Range {
    from: Option<String>,
    to: Option<String>,
}

struct Window {
    from: Option<DateTime<Utc>>,
    to: Option<DateTime<Utc>>,
}

impl Range {
    fn parse(&self) -> Result<Window, Failure> {
        Ok(Window {
            from: boundary("from", self.from.as_deref())?,
            to: boundary("to", self.to.as_deref())?,
        })
    }
}

fn boundary(field: &str, value: Option<&str>) -> Result<Option<DateTime<Utc>>, Failure> {
    let Some(value) = value.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if let Ok(date) = value.parse::<DateTime<Utc>>() {
        return Ok(Some(date));
    }
    if let Some(date) = NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .ok()
        .and_then(|date| date.and_hms_opt(0, 0, 0))
    {
        return Ok(Some(date.and_utc()));
    }
    let mut issues = Validation::default();
    issues.add(field, "invalid_format", "Invalid timestamp");
    Err(Failure::Invalid(issues.0))
}

async fn list(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
) -> ApiResult {
    Ok(Json(resource.store.list(user.0, true).await?).into_response())
}

async fn create(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<CreateMedication>,
) -> ApiResult {
    let mut issues = Validation::default();
    issues.text("name", Some(&value.name), 1, 255);
    issues.text("dosage", Some(&value.dosage), 1, 80);
    issues.details(&value.details);
    issues.finish()?;
    Ok((
        StatusCode::CREATED,
        Json(resource.store.create(user.0, &value).await?),
    )
        .into_response())
}

async fn read(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> ApiResult {
    let med = resource
        .store
        .get(user.0, resource.id(&id)?)
        .await?
        .ok_or_else(|| resource.missing())?;
    Ok(Json(med).into_response())
}

async fn update(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<UpdateMedication>,
) -> ApiResult {
    let mut issues = Validation::default();
    issues.text("name", value.name.as_deref(), 1, 255);
    issues.text("dosage", value.dosage.as_deref(), 1, 80);
    issues.details(&value.details);
    issues.finish()?;
    let med = resource
        .store
        .update(user.0, resource.id(&id)?, &value)
        .await?
        .ok_or_else(|| resource.missing())?;
    Ok(Json(med).into_response())
}

async fn remove(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> ApiResult {
    if !resource.store.delete(user.0, resource.id(&id)?).await? {
        return Err(resource.missing());
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn logs(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    Query(query): Query<Range>,
) -> ApiResult {
    let Window { from, to } = query.parse()?;
    let logs = resource
        .store
        .logs(user.0, resource.id(&id)?, from, to, None)
        .await?
        .ok_or_else(|| resource.missing())?;
    Ok(Json(logs).into_response())
}

async fn log(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<LogDose>,
) -> ApiResult {
    let mut issues = Validation::default();
    issues.text("notes", value.notes.as_deref(), 0, 2000);
    issues.finish()?;
    let log = resource
        .store
        .log(user.0, resource.id(&id)?, &value)
        .await?
        .ok_or_else(|| resource.missing())?;
    Ok((StatusCode::CREATED, Json(log)).into_response())
}

async fn adherence(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
    Query(query): Query<Range>,
) -> ApiResult {
    let Window { from, to } = query.parse()?;
    let now = Utc::now();
    Ok(Json(
        resource
            .store
            .adherence(
                user.0,
                from.unwrap_or(now - TimeDelta::days(30)),
                to.unwrap_or(now),
            )
            .await?,
    )
    .into_response())
}
