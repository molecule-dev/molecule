use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{Path, RawQuery, Request, State},
    http::StatusCode,
    middleware::{Next, from_fn_with_state},
    response::{IntoResponse, Response},
    routing::get,
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    middleware::validation::{ValidatedBody, coerce_number, query_values},
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    MeetingPage, MeetingStore, StoreError,
    validation::{ActionCreate, ActionUpdate, MeetingCreate, MeetingUpdate},
};

#[derive(Clone)]
struct Resource {
    store: MeetingStore,
    bonds: Arc<Registry>,
}

pub struct Meetings {
    auth: Auth,
    resource: Resource,
}

impl Meetings {
    pub fn new(store: MeetingStore, auth: Auth, bonds: Arc<Registry>) -> Self {
        Self {
            auth,
            resource: Resource { store, bonds },
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/meetings", get(list).post(create))
            .route("/meetings/", get(list).post(create))
            .route("/meetings/{id}", get(read).put(update).delete(remove))
            .route("/meetings/{id}/", get(read).put(update).delete(remove))
            .route(
                "/meetings/{id}/action-items",
                get(actions).post(create_action),
            )
            .route(
                "/meetings/{id}/action-items/",
                get(actions).post(create_action),
            )
            .route(
                "/meetings/{id}/action-items/{item_id}",
                axum::routing::put(update_action).delete(remove_action),
            )
            .route(
                "/meetings/{id}/action-items/{item_id}/",
                axum::routing::put(update_action).delete(remove_action),
            )
            .route_layer(from_fn_with_state(
                (self.auth.clone(), self.resource.bonds.clone()),
                authorize,
            ))
            .layer(Extension(self.resource.bonds.clone()))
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
            if response.status() == StatusCode::UNAUTHORIZED {
                let error = message(&bonds, "resource.error.unauthorized", "Unauthorized.");
                (StatusCode::UNAUTHORIZED, Json(json!({"error":error}))).into_response()
            } else {
                response
            }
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
            Self::Missing(message) => {
                (StatusCode::NOT_FOUND, Json(json!({ "error": message }))).into_response()
            }
            Self::Store(StoreError::Invalid {
                field,
                code,
                message,
            }) => (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error": "Validation failed",
                    "errors": [{ "field": field, "code": code, "message": message }]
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

impl Resource {
    fn missing_meeting(&self) -> Failure {
        Failure::Missing(message(
            &self.bonds,
            "meeting.notFound",
            "Meeting not found",
        ))
    }

    fn missing_action(&self) -> Failure {
        Failure::Missing(message(
            &self.bonds,
            "actionItem.notFound",
            "Action item not found",
        ))
    }

    fn meeting_id(&self, raw: &str) -> Result<Uuid, Failure> {
        parse_route_id(raw).ok_or_else(|| self.missing_meeting())
    }

    fn action_ids(&self, meeting: &str, action: &str) -> Result<(Uuid, Uuid), Failure> {
        parse_route_id(meeting)
            .zip(parse_route_id(action))
            .ok_or_else(|| self.missing_action())
    }
}

fn parse_route_id(raw: &str) -> Option<Uuid> {
    if raw.len() == uuid::fmt::Hyphenated::LENGTH {
        Uuid::parse_str(raw).ok()
    } else {
        None
    }
}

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

type ApiResult = Result<Response, Failure>;

async fn list(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    RawQuery(query): RawQuery,
) -> ApiResult {
    let query = query_values(query.as_deref().unwrap_or_default());
    let number = |field, default| {
        query
            .get(field)
            .filter(|value| value.is_string())
            .map(coerce_number)
            .filter(|number| !number.is_nan())
            .unwrap_or(default)
    };
    let status = query.get("status").and_then(Value::as_str);
    let limit = number("limit", 50.0);
    let result = if let Some(size) = NonZeroU32::new(limit.clamp(0.0, 10_000.0) as u32) {
        let offset = ((number("page", 1.0) - 1.0) * limit).max(0.0) as u32;
        resource
            .store
            .list(
                owner.0,
                status,
                Page {
                    limit: size,
                    offset,
                },
            )
            .await?
    } else {
        MeetingPage {
            data: Vec::new(),
            total: resource.store.count(owner.0, status).await?,
        }
    };
    Ok(Json(result).into_response())
}

async fn create(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    ValidatedBody(value): ValidatedBody<MeetingCreate>,
) -> ApiResult {
    let created = resource.store.create(owner.0, &value).await?;
    Ok((StatusCode::CREATED, Json(created)).into_response())
}

async fn read(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> ApiResult {
    let meeting = resource
        .store
        .get(resource.meeting_id(&id)?, owner.0)
        .await?
        .ok_or_else(|| resource.missing_meeting())?;
    Ok(Json(meeting).into_response())
}

async fn update(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path(id): Path<String>,
    ValidatedBody(value): ValidatedBody<MeetingUpdate>,
) -> ApiResult {
    let meeting = resource
        .store
        .update(resource.meeting_id(&id)?, owner.0, &value)
        .await?
        .ok_or_else(|| resource.missing_meeting())?;
    Ok(Json(meeting).into_response())
}

async fn remove(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> ApiResult {
    if !resource
        .store
        .remove(resource.meeting_id(&id)?, owner.0)
        .await?
    {
        return Err(resource.missing_meeting());
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn actions(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> ApiResult {
    let items = resource
        .store
        .action_items(resource.meeting_id(&id)?, owner.0)
        .await?
        .ok_or_else(|| resource.missing_meeting())?;
    Ok(Json(items).into_response())
}

async fn create_action(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path(id): Path<String>,
    ValidatedBody(value): ValidatedBody<ActionCreate>,
) -> ApiResult {
    let action = resource
        .store
        .create_action(resource.meeting_id(&id)?, owner.0, &value)
        .await?
        .ok_or_else(|| resource.missing_meeting())?;
    Ok((StatusCode::CREATED, Json(action)).into_response())
}

async fn update_action(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path((parent, action_id)): Path<(String, String)>,
    ValidatedBody(value): ValidatedBody<ActionUpdate>,
) -> ApiResult {
    let (parent, action_id) = resource.action_ids(&parent, &action_id)?;
    let action = resource
        .store
        .update_action(parent, action_id, owner.0, &value)
        .await?
        .ok_or_else(|| resource.missing_action())?;
    Ok(Json(action).into_response())
}

async fn remove_action(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path((parent, action_id)): Path<(String, String)>,
) -> ApiResult {
    let (parent, action_id) = resource.action_ids(&parent, &action_id)?;
    if !resource
        .store
        .remove_action(parent, action_id, owner.0)
        .await?
    {
        return Err(resource.missing_action());
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}
