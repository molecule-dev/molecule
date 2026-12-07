use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{Path, Query, Request, State},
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
    middleware::body::JsonBody,
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{CreateTask, DateFilter, ListTasks, Position, TaskPatch, TaskStore};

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
            "task.notFound",
            None,
            TranslateOptions {
                default_value: Some("Task not found"),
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

    fn finish(self) -> Result<(), Failure> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(Failure::Invalid(self.0))
        }
    }
}

#[derive(Default, Deserialize)]
struct ListQuery {
    parent_id: Option<String>,
    completed: Option<String>,
    due_date: Option<String>,
    filter: Option<String>,
    limit: Option<String>,
    offset: Option<String>,
}

impl TryFrom<ListQuery> for ListTasks {
    type Error = Failure;

    fn try_from(query: ListQuery) -> Result<Self, Self::Error> {
        let mut issues = Validation::default();
        let parent_id = query.parent_id.as_deref().map(|value| {
            let parsed = Uuid::parse_str(value).ok();
            if parsed.is_none() {
                issues.add("parent_id", "invalid_format", "Invalid UUID");
            }
            parsed
        });
        let due_date = query
            .due_date
            .as_deref()
            .filter(|value| !value.is_empty())
            .and_then(|value| {
                let parsed = NaiveDate::parse_from_str(value, "%Y-%m-%d").ok();
                if parsed.is_none() {
                    issues.add("due_date", "invalid_format", "Invalid date");
                }
                parsed
            });
        let filter = match query.filter.as_deref() {
            Some("today") => Some(DateFilter::Today),
            Some("upcoming") => Some(DateFilter::Upcoming),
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
        let limit = integer_query(&mut issues, "limit", query.limit.as_deref(), 1, 500)
            .and_then(NonZeroU32::new);
        let offset = integer_query(&mut issues, "offset", query.offset.as_deref(), 0, u32::MAX)
            .unwrap_or_default();
        issues.finish()?;
        Ok(Self {
            parent_id,
            completed: query.completed.map(|value| !value.is_empty()),
            due_date,
            filter,
            limit,
            offset,
        })
    }
}

fn integer_query(
    issues: &mut Validation,
    field: &str,
    raw: Option<&str>,
    minimum: u32,
    maximum: u32,
) -> Option<u32> {
    let raw = raw?.trim();
    let value = if raw.is_empty() {
        Ok(0.0)
    } else {
        raw.parse::<f64>()
    };
    match value {
        Ok(value) if value.is_finite() && value.fract() == 0.0 => {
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
        }
        Ok(_) | Err(_) => issues.add(field, "invalid_type", "Invalid input: expected int"),
    }
    None
}

#[derive(Deserialize)]
struct Reorder {
    tasks: Vec<Position>,
}

async fn list(
    State(resource): State<Resource>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Query(query): Query<ListQuery>,
) -> ApiResult {
    Ok(Json(resource.store.list(user, &query.try_into()?).await?).into_response())
}

async fn create(
    State(resource): State<Resource>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<CreateTask>,
) -> ApiResult {
    let mut issues = Validation::default();
    issues.text("title", Some(&value.title), 1, 1000);
    issues.text("description", value.description.as_deref(), 0, 10_000);
    issues.finish()?;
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
    JsonBody { value, .. }: JsonBody<TaskPatch>,
) -> ApiResult {
    let mut issues = Validation::default();
    issues.text("title", value.title.as_deref(), 1, 1000);
    if value.description.as_ref().is_some_and(Option::is_none) {
        issues.add(
            "description",
            "invalid_type",
            "Invalid input: expected string, received null",
        );
    }
    issues.text(
        "description",
        value
            .description
            .as_ref()
            .and_then(|value| value.as_deref()),
        0,
        10_000,
    );
    issues.finish()?;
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
    JsonBody { value, .. }: JsonBody<Reorder>,
) -> ApiResult {
    if value.tasks.is_empty() {
        let mut issues = Validation::default();
        issues.add(
            "tasks",
            "too_small",
            "Too small: expected array to have >=1 items",
        );
        issues.finish()?;
    }
    let updated = resource.store.reorder(user, &value.tasks).await?;
    Ok(Json(json!({"updated":updated})).into_response())
}
