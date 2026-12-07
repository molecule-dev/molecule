use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, Query, Request, State},
    http::StatusCode,
    middleware::{Next, from_fn_with_state},
    response::{IntoResponse, Response},
    routing::get,
};
use chrono::NaiveDate;
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
    middleware::body::JsonBody,
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::{
    CreateEventType, EventTypePatch, EventTypeStore, Issue, StoreError, WeeklyRule, generate_slots,
};

#[derive(Clone)]
struct Resource {
    store: EventTypeStore,
    bonds: Arc<Registry>,
}

pub struct EventTypes {
    auth: Auth,
    resource: Resource,
}

impl EventTypes {
    pub fn new(store: EventTypeStore, auth: Auth, bonds: Arc<Registry>) -> Self {
        Self {
            auth,
            resource: Resource { store, bonds },
        }
    }

    pub fn router(&self) -> Router {
        let protected = Router::new()
            .route("/event-types", get(list).post(create))
            .route("/event-types/", get(list).post(create))
            .route(
                "/event-types/availability/rules",
                get(list_rules).put(replace_rules),
            )
            .route("/event-types/{id}", get(read).put(update).delete(remove))
            .route_layer(from_fn_with_state(
                (self.auth.clone(), self.resource.bonds.clone()),
                authorize,
            ));
        Router::new()
            .route("/event-types/by-slug/{slug}", get(read_public))
            .route(
                "/event-types/by-slug/{slug}/availability",
                get(availability),
            )
            .merge(protected)
            .with_state(self.resource.clone())
    }
}

async fn authorize(
    State((auth, bonds)): State<(Auth, Arc<Registry>)>,
    request: Request,
    next: Next,
) -> Response {
    match authenticate_resource(State(auth), request, next).await {
        Ok(response) => response,
        Err(error) => {
            let response = error.into_response();
            if response.status() != StatusCode::UNAUTHORIZED {
                return response;
            }
            let error = message(&bonds, "resource.error.unauthorized", "Unauthorized.");
            (StatusCode::UNAUTHORIZED, Json(json!({ "error": error }))).into_response()
        }
    }
}

enum Failure {
    Missing(String),
    Store(StoreError),
}

impl From<StoreError> for Failure {
    fn from(error: StoreError) -> Self {
        Self::Store(error)
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        match self {
            Self::Missing(error) => {
                (StatusCode::NOT_FOUND, Json(json!({ "error": error }))).into_response()
            }
            Self::Store(StoreError::Validation(issues)) => (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error": "Validation failed",
                    "errors": issues
                })),
            )
                .into_response(),
            Self::Store(StoreError::Database(_)) => molecule_api::resource::Error::failed(
                "resource.error.unknownError",
                "Something went wrong.",
            )
            .into_response(),
        }
    }
}

type ApiResult = Result<Response, Failure>;

fn message(bonds: &Registry, key: &str, default: &str) -> String {
    translate(
        bonds,
        key,
        None,
        TranslateOptions {
            default_value: Some(default),
            ..TranslateOptions::default()
        },
    )
}

impl Resource {
    fn missing(&self) -> Failure {
        Failure::Missing(message(
            &self.bonds,
            "eventType.notFound",
            "Event type not found",
        ))
    }

    fn id(&self, value: &str) -> Result<Uuid, Failure> {
        Uuid::parse_str(value).map_err(|_| self.missing())
    }
}

async fn list(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
) -> ApiResult {
    Ok(Json(resource.store.list(owner.0, true).await?).into_response())
}

async fn read(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> ApiResult {
    let event_type = resource
        .store
        .get(resource.id(&id)?, owner.0)
        .await?
        .ok_or_else(|| resource.missing())?;
    Ok(Json(event_type).into_response())
}

async fn create(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<CreateEventType>,
) -> ApiResult {
    Ok((
        StatusCode::CREATED,
        Json(resource.store.create(owner.0, &value).await?),
    )
        .into_response())
}

async fn update(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<EventTypePatch>,
) -> ApiResult {
    let event_type = resource
        .store
        .update(resource.id(&id)?, owner.0, &value)
        .await?
        .ok_or_else(|| resource.missing())?;
    Ok(Json(event_type).into_response())
}

async fn remove(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> ApiResult {
    if !resource.store.remove(resource.id(&id)?, owner.0).await? {
        return Err(resource.missing());
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn list_rules(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
) -> ApiResult {
    Ok(Json(resource.store.list_rules(owner.0).await?).into_response())
}

async fn replace_rules(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Vec<WeeklyRule>>,
) -> ApiResult {
    Ok(Json(resource.store.replace_rules(owner.0, &value).await?).into_response())
}

async fn read_public(State(resource): State<Resource>, Path(slug): Path<String>) -> ApiResult {
    let event_type = resource
        .store
        .by_slug(&slug)
        .await?
        .ok_or_else(|| resource.missing())?;
    Ok(Json(json!({ "eventType": event_type })).into_response())
}

#[derive(Deserialize)]
struct AvailabilityQuery {
    date: Option<String>,
}

async fn availability(
    State(resource): State<Resource>,
    Path(slug): Path<String>,
    Query(query): Query<AvailabilityQuery>,
) -> ApiResult {
    let date = query
        .date
        .as_deref()
        .filter(|date| date.len() == 10)
        .and_then(|date| NaiveDate::parse_from_str(date, "%Y-%m-%d").ok())
        .ok_or_else(|| {
            StoreError::Validation(vec![Issue {
                field: "date".to_owned(),
                code: if query.date.is_none() {
                    "invalid_type"
                } else {
                    "invalid_format"
                },
                message: if query.date.is_none() {
                    "Invalid input: expected string, received undefined".to_owned()
                } else {
                    "date must be YYYY-MM-DD".to_owned()
                },
            }])
        })?;
    let event_type = resource
        .store
        .by_slug(&slug)
        .await?
        .ok_or_else(|| resource.missing())?;
    let rules = resource.store.list_rules(event_type.owner_id).await?;
    let slots = generate_slots(
        date,
        event_type.duration_minutes,
        event_type.buffer_before_minutes,
        event_type.buffer_after_minutes,
        rules.into_iter().map(|stored| stored.rule),
    );
    Ok(
        Json(json!({ "slots": slots, "duration_minutes": event_type.duration_minutes }))
            .into_response(),
    )
}
