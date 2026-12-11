use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    body::{Body, to_bytes},
    extract::{FromRequest, Path, RawQuery, Request, State},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::{
    bond::Registry,
    database::DatabaseError,
    i18n::{TranslateOptions, translate},
    middleware::validation::{Schema, ValidatedBody, ValidationIssue, query_values},
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    MedicationStore, parse_timestamp,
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

    /// Mount medication routes at `/` (equivalent to TypeScript `createMedicationRouter()` / `mountMedicationRoutes()`).
    pub fn mount_router(&self) -> Router {
        Router::new()
            .route("/", get(list).post(create))
            .route("/adherence", get(adherence))
            .route("/adherence/", get(adherence))
            .route("/{id}", get(read).put(update).delete(remove))
            .route("/{id}/", get(read).put(update).delete(remove))
            .route("/{id}/logs", get(logs).post(log))
            .route("/{id}/logs/", get(logs).post(log))
            .route_layer(middleware::from_fn_with_state(self.auth.clone(), authorize))
            .layer(Extension(self.resource.registry.clone()))
            .with_state(self.resource.clone())
    }
}

async fn authorize(state: State<Auth>, request: Request, next: Next) -> Response {
    let registry = request.extensions().get::<Arc<Registry>>().cloned();
    match authenticate_resource(state, request, next).await {
        Ok(response) => response,
        Err(error) => {
            let response = error.into_response();
            if response.status() == StatusCode::UNAUTHORIZED {
                let message = registry.as_deref().map_or_else(
                    || "Unauthorized.".to_owned(),
                    |registry| {
                        translate(
                            registry,
                            "resource.error.unauthorized",
                            None,
                            TranslateOptions {
                                default_value: Some("Unauthorized."),
                                ..TranslateOptions::default()
                            },
                        )
                    },
                );
                return (StatusCode::UNAUTHORIZED, Json(json!({"error": message}))).into_response();
            }
            response
        }
    }
}

type ApiResult = Result<Response, Failure>;

enum Failure {
    NotFound(String),
    Invalid(String, Vec<ValidationIssue>),
    Unavailable(String),
    Response(Response),
}

impl From<DatabaseError> for Failure {
    fn from(_: DatabaseError) -> Self {
        Self::Unavailable("Something went wrong.".to_owned())
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        match self {
            Self::NotFound(message) => {
                (StatusCode::NOT_FOUND, Json(json!({"error": message}))).into_response()
            }
            Self::Invalid(message, errors) => (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": message, "errors": errors})),
            )
                .into_response(),
            Self::Unavailable(message) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error": message, "errorKey": "resource.error.unknownError"})),
            )
                .into_response(),
            Self::Response(response) => response,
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

    fn invalid(&self, errors: Vec<ValidationIssue>) -> Failure {
        Failure::Invalid(
            translate(
                &self.registry,
                "validation.failed",
                None,
                TranslateOptions {
                    default_value: Some("Validation failed"),
                    ..TranslateOptions::default()
                },
            ),
            errors,
        )
    }

    fn unavailable(&self) -> Failure {
        Failure::Unavailable(translate(
            &self.registry,
            "resource.error.unknownError",
            None,
            TranslateOptions {
                default_value: Some("Something went wrong."),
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

fn range(
    resource: &Resource,
    query: Option<&str>,
    reject_multiple: bool,
) -> Result<Window, Failure> {
    let query = query_values(query.unwrap_or_default());
    let parse = |key| {
        let value = query.get(key);
        if reject_multiple && value.is_some_and(Value::is_array) {
            return Err(resource.invalid(vec![ValidationIssue::expected(key, "string", value)]));
        }
        boundary(resource, key, value.and_then(Value::as_str))
    };
    Ok(Window {
        from: parse("from")?,
        to: parse("to")?,
    })
}

fn boundary(
    resource: &Resource,
    field: &str,
    value: Option<&str>,
) -> Result<Option<DateTime<Utc>>, Failure> {
    let Some(value) = value.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if let Some(date) = parse_timestamp(value) {
        return Ok(Some(date));
    }
    Err(resource.invalid(vec![ValidationIssue::new(
        field,
        "Invalid timestamp",
        "invalid_format",
    )]))
}

async fn parse_optional_body<S: Schema>(request: Request) -> Result<S::Output, Failure> {
    let (mut parts, body) = request.into_parts();
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| Failure::Unavailable("Something went wrong.".to_owned()))?;
    let bytes = if bytes.is_empty() {
        parts.headers.insert(
            header::CONTENT_TYPE,
            header::HeaderValue::from_static("application/json"),
        );
        axum::body::Bytes::from_static(b"{}")
    } else {
        bytes
    };
    let rebuilt = Request::from_parts(parts, Body::from(bytes));
    let ValidatedBody(value) = ValidatedBody::<S>::from_request(rebuilt, &())
        .await
        .map_err(|error| Failure::Response(error.into_response()))?;
    Ok(value)
}

async fn list(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
) -> ApiResult {
    Ok(Json(
        resource
            .store
            .list(user.0, true)
            .await
            .map_err(|_| resource.unavailable())?,
    )
    .into_response())
}

async fn create(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
    ValidatedBody(value): ValidatedBody<CreateSchema>,
) -> ApiResult {
    Ok((
        StatusCode::CREATED,
        Json(
            resource
                .store
                .create(user.0, &value)
                .await
                .map_err(|_| resource.unavailable())?,
        ),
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
        .await
        .map_err(|_| resource.unavailable())?
        .ok_or_else(|| resource.missing())?;
    Ok(Json(med).into_response())
}

async fn update(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    request: Request,
) -> ApiResult {
    let value = parse_optional_body::<UpdateSchema>(request).await?;
    let med = resource
        .store
        .update(user.0, resource.id(&id)?, &value)
        .await
        .map_err(|_| resource.unavailable())?
        .ok_or_else(|| resource.missing())?;
    Ok(Json(med).into_response())
}

async fn remove(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> ApiResult {
    if !resource
        .store
        .delete(user.0, resource.id(&id)?)
        .await
        .map_err(|_| resource.unavailable())?
    {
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
    let Window { from, to } = match range(&resource, query.as_deref(), false) {
        Ok(window) => window,
        Err(failure) => {
            if resource
                .store
                .get(user.0, id)
                .await
                .map_err(|_| resource.unavailable())?
                .is_none()
            {
                return Err(resource.missing());
            }
            return Err(failure);
        }
    };
    let logs = resource
        .store
        .logs(user.0, id, from, to, None)
        .await
        .map_err(|_| resource.unavailable())?
        .ok_or_else(|| resource.missing())?;
    Ok(Json(logs).into_response())
}

async fn log(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    request: Request,
) -> ApiResult {
    let value = parse_optional_body::<LogSchema>(request).await?;
    let log = resource
        .store
        .log(user.0, resource.id(&id)?, &value)
        .await
        .map_err(|_| resource.unavailable())?
        .ok_or_else(|| resource.missing())?;
    Ok((StatusCode::CREATED, Json(log)).into_response())
}

async fn adherence(
    State(resource): State<Resource>,
    Extension(user): Extension<ResourceUser>,
    RawQuery(query): RawQuery,
) -> ApiResult {
    let Window { from, to } = range(&resource, query.as_deref(), true)?;
    let now = Utc::now();
    Ok(Json(
        resource
            .store
            .adherence(
                user.0,
                from.unwrap_or(now - TimeDelta::days(30)),
                to.unwrap_or(now),
            )
            .await
            .map_err(|_| resource.unavailable())?,
    )
    .into_response())
}
