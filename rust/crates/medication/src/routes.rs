use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, RawQuery, Request, State},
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
    middleware::validation::{ValidatedBody, ValidationIssue, query_values},
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    MedicationStore,
    validation::{CreateSchema, LogSchema, UpdateSchema},
};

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
            .route("/medications/", get(list).post(create))
            .route("/medications/adherence", get(adherence))
            .route("/medications/adherence/", get(adherence))
            .route("/medications/{id}", get(read).put(update).delete(remove))
            .route("/medications/{id}/", get(read).put(update).delete(remove))
            .route("/medications/{id}/logs", get(logs).post(log))
            .route("/medications/{id}/logs/", get(logs).post(log))
            .route_layer(middleware::from_fn_with_state(self.auth.clone(), authorize))
            .layer(Extension(self.resource.registry.clone()))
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
    Invalid(Vec<ValidationIssue>),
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

struct Window {
    from: Option<DateTime<Utc>>,
    to: Option<DateTime<Utc>>,
}

fn range(query: Option<&str>, reject_multiple: bool) -> Result<Window, Failure> {
    let query = query_values(query.unwrap_or_default());
    let parse = |key| {
        let value = query.get(key);
        if reject_multiple && value.is_some_and(Value::is_array) {
            return Err(Failure::Invalid(vec![ValidationIssue::expected(
                key, "string", value,
            )]));
        }
        boundary(key, value.and_then(Value::as_str))
    };
    Ok(Window {
        from: parse("from")?,
        to: parse("to")?,
    })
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
    Err(Failure::Invalid(vec![ValidationIssue::new(
        field,
        "Invalid timestamp",
        "invalid_format",
    )]))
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
    ValidatedBody(value): ValidatedBody<CreateSchema>,
) -> ApiResult {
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
    ValidatedBody(value): ValidatedBody<UpdateSchema>,
) -> ApiResult {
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
    RawQuery(query): RawQuery,
) -> ApiResult {
    let id = resource.id(&id)?;
    let Window { from, to } = match range(query.as_deref(), false) {
        Ok(window) => window,
        Err(failure) => {
            if resource.store.get(user.0, id).await?.is_none() {
                return Err(resource.missing());
            }
            return Err(failure);
        }
    };
    let logs = resource
        .store
        .logs(user.0, id, from, to, None)
        .await?
        .ok_or_else(|| resource.missing())?;
    Ok(Json(logs).into_response())
}

async fn log(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    ValidatedBody(value): ValidatedBody<LogSchema>,
) -> ApiResult {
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
    RawQuery(query): RawQuery,
) -> ApiResult {
    let Window { from, to } = range(query.as_deref(), true)?;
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
