use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{Path, RawQuery, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use chrono::NaiveDate;
use molecule_api::{
    bond::Registry,
    database::DatabaseError,
    i18n::{TranslateOptions, translate},
    middleware::validation::{ValidatedBody, ValidationIssue, coerce_number, query_values},
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{
    DateFilter, ListTasks, TaskStore,
    validation::{CreateSchema, PatchSchema, ReorderSchema, parse_uuid},
};

#[derive(Clone)]
struct Resource {
    store: TaskStore,
    registry: Arc<Registry>,
}

pub struct Tasks {
    auth: Auth,
    resource: Resource,
}

impl Tasks {
    pub fn new(store: TaskStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            auth,
            resource: Resource { store, registry },
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/tasks", get(list).post(create))
            .route("/tasks/reorder", post(reorder))
            .route("/tasks/{id}", get(read).put(update).delete(remove))
            .route_layer(middleware::from_fn_with_state(
                (self.auth.clone(), self.resource.registry.clone()),
                authorize,
            ))
            .layer(Extension(self.resource.registry.clone()))
            .with_state(self.resource.clone())
    }
}

async fn authorize(
    State((auth, registry)): State<(Auth, Arc<Registry>)>,
    request: Request,
    next: Next,
) -> Response {
    match authenticate_resource(State(auth), request, next).await {
        Ok(response) => response,
        Err(error) => {
            let response = error.into_response();
            if response.status() == StatusCode::UNAUTHORIZED {
                let message = localized(&registry, "resource.error.unauthorized", "Unauthorized.");
                return (StatusCode::UNAUTHORIZED, Json(json!({"error":message}))).into_response();
            }
            response
        }
    }
}

type ApiResult = Result<Response, Failure>;

enum Failure {
    NotFound(String),
    Invalid(String, Vec<ValidationIssue>),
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
            Self::Invalid(message, errors) => (StatusCode::BAD_REQUEST, Json(json!({"error":message,"errors":errors}))).into_response(),
            Self::Unavailable => (StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error":"Something went wrong.","errorKey":"resource.error.unknownError"}))).into_response(),
        }
    }
}

fn localized(registry: &Registry, key: &str, fallback: &str) -> String {
    translate(
        registry,
        key,
        None,
        TranslateOptions {
            default_value: Some(fallback),
            ..TranslateOptions::default()
        },
    )
}

impl Resource {
    fn missing(&self) -> Failure {
        Failure::NotFound(localized(&self.registry, "task.notFound", "Task not found"))
    }

    fn invalid(&self, issues: Vec<ValidationIssue>) -> Failure {
        Failure::Invalid(
            localized(&self.registry, "validation.failed", "Validation failed"),
            issues,
        )
    }

    fn id(&self, value: &str) -> Result<Uuid, Failure> {
        Uuid::parse_str(value).map_err(|_| self.missing())
    }
}

#[derive(Default)]
struct Validation(Vec<ValidationIssue>);

impl Validation {
    fn add(&mut self, field: &str, code: &'static str, message: impl Into<String>) {
        self.0.push(ValidationIssue::new(field, message, code));
    }

    fn finish(self) -> Result<(), Vec<ValidationIssue>> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(self.0)
        }
    }
}

fn list_query(query: &Map<String, Value>) -> Result<ListTasks, Vec<ValidationIssue>> {
    let mut issues = Validation::default();
    let parent_id = query_text(query, "parent_id", &mut issues).map(|value| {
        let parsed = parse_uuid(value);
        if parsed.is_none() {
            issues.add("parent_id", "invalid_format", "Invalid UUID");
        }
        parsed
    });
    let due_date = query_text(query, "due_date", &mut issues)
        .filter(|value| !value.is_empty())
        .and_then(|value| {
            let parsed = NaiveDate::parse_from_str(value, "%Y-%m-%d").ok();
            if parsed.is_none() {
                issues.add("due_date", "invalid_format", "Invalid date");
            }
            parsed
        });
    let filter = match query.get("filter") {
        Some(value) if value == "today" => Some(DateFilter::Today),
        Some(value) if value == "upcoming" => Some(DateFilter::Upcoming),
        None => None,
        Some(_) => {
            issues.add(
                "filter",
                "invalid_value",
                "Invalid option: expected one of \"today\"|\"upcoming\"",
            );
            None
        }
    };
    let limit =
        integer_query(&mut issues, "limit", query.get("limit"), 1, 500).and_then(NonZeroU32::new);
    let offset =
        integer_query(&mut issues, "offset", query.get("offset"), 0, u32::MAX).unwrap_or_default();
    issues.finish()?;
    Ok(ListTasks {
        parent_id,
        completed: query
            .get("completed")
            .map(|value| value.as_str().is_none_or(|text| !text.is_empty())),
        due_date,
        filter,
        limit,
        offset,
    })
}

fn query_text<'a>(
    query: &'a Map<String, Value>,
    field: &str,
    issues: &mut Validation,
) -> Option<&'a str> {
    let value = query.get(field)?;
    if let Some(text) = value.as_str() {
        Some(text)
    } else {
        issues
            .0
            .push(ValidationIssue::expected(field, "string", Some(value)));
        None
    }
}

fn integer_query(
    issues: &mut Validation,
    field: &str,
    raw: Option<&Value>,
    minimum: u32,
    maximum: u32,
) -> Option<u32> {
    let value = coerce_number(raw?);
    let invalid = match value {
        n if n.is_nan() => Some("Invalid input: expected number, received NaN"),
        f64::INFINITY => Some("Invalid input: expected number, received Infinity"),
        f64::NEG_INFINITY => Some("Invalid input: expected number, received -Infinity"),
        n if n.fract() != 0.0 => Some("Invalid input: expected int, received number"),
        _ => None,
    };
    if let Some(message) = invalid {
        issues.add(field, "invalid_type", message);
        return None;
    }
    if value > 9_007_199_254_740_991.0 {
        issues.add(
            field,
            "too_big",
            "Too big: expected int to be <=9007199254740991",
        );
    } else if value < -9_007_199_254_740_991.0 {
        issues.add(
            field,
            "too_small",
            "Too small: expected int to be >=-9007199254740991",
        );
    }
    if value < f64::from(minimum) {
        issues.add(
            field,
            "too_small",
            format!("Too small: expected number to be >={minimum}"),
        );
    } else if value > f64::from(maximum) {
        issues.add(
            field,
            "too_big",
            format!("Too big: expected number to be <={maximum}"),
        );
    } else {
        return Some(value as u32);
    }
    None
}

async fn list(
    State(resource): State<Resource>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    RawQuery(query): RawQuery,
) -> ApiResult {
    let query = list_query(&query_values(query.as_deref().unwrap_or_default()))
        .map_err(|issues| resource.invalid(issues))?;
    Ok(Json(resource.store.list(user, &query).await?).into_response())
}

async fn create(
    State(resource): State<Resource>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    ValidatedBody(value): ValidatedBody<CreateSchema>,
) -> ApiResult {
    Ok((
        StatusCode::CREATED,
        Json(resource.store.create(user, &value).await?),
    )
        .into_response())
}

async fn read(
    State(resource): State<Resource>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> ApiResult {
    let task = resource
        .store
        .get(user, resource.id(&id)?)
        .await?
        .ok_or_else(|| resource.missing())?;
    Ok(Json(task).into_response())
}

async fn update(
    State(resource): State<Resource>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
    ValidatedBody(value): ValidatedBody<PatchSchema>,
) -> ApiResult {
    let task = resource
        .store
        .update(user, resource.id(&id)?, &value)
        .await?
        .ok_or_else(|| resource.missing())?;
    Ok(Json(task).into_response())
}

async fn remove(
    State(resource): State<Resource>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> ApiResult {
    if !resource.store.delete(user, resource.id(&id)?).await? {
        return Err(resource.missing());
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn reorder(
    State(resource): State<Resource>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    ValidatedBody(positions): ValidatedBody<ReorderSchema>,
) -> ApiResult {
    let updated = resource.store.reorder(user, &positions).await?;
    Ok(Json(json!({"updated":updated})).into_response())
}
