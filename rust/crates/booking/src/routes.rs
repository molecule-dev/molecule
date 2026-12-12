use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{Path, Query, Request, State},
    http::StatusCode,
    middleware::{Next, from_fn_with_state},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use molecule_api::{
    bond::Registry,
    data_store::{Page, query_integer},
    i18n::{Interpolation, TranslateOptions, Values, translate},
    middleware::body::JsonBody,
    timestamp::parse_iso_date_with_rollover,
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{
    BookingStore, CreateBooking, ListOptions, ResourceKey, Status, StoreError, parse_time,
};

#[derive(Clone)]
struct Resource {
    store: BookingStore,
    bonds: Arc<Registry>,
}

pub struct Bookings {
    auth: Auth,
    resource: Resource,
}

impl Bookings {
    pub fn new(store: BookingStore, auth: Auth, bonds: Arc<Registry>) -> Self {
        Self {
            auth,
            resource: Resource { store, bonds },
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/bookings", get(list).post(create))
            .route("/bookings/", get(list).post(create))
            .route("/bookings/{id}", get(read))
            .route("/bookings/{id}/cancel", post(cancel))
            .route("/bookings/{id}/confirm", post(confirm))
            .route("/bookings/{id}/complete", post(complete))
            .route("/bookings/{id}/reschedule", put(reschedule))
            .route("/bookings/availability/{kind}/{id}", get(availability))
            .route_layer(from_fn_with_state(
                (self.auth.clone(), self.resource.bonds.clone()),
                authorize,
            ))
            .with_state(self.resource.clone())
    }
}

#[derive(Clone, Copy)]
enum Operation {
    Create,
    Get,
    List,
    Availability,
    Cancel,
    Confirm,
    Complete,
    Reschedule,
}

impl Operation {
    fn database_error(self) -> (&'static str, &'static str) {
        match self {
            Self::Create => ("booking.error.createFailed", "Failed to create booking"),
            Self::Get => ("booking.error.getFailed", "Failed to get booking"),
            Self::List => ("booking.error.listFailed", "Failed to list bookings"),
            Self::Availability => (
                "booking.error.availabilityFailed",
                "Failed to check availability",
            ),
            Self::Cancel => ("booking.error.cancelFailed", "Failed to cancel booking"),
            Self::Confirm => ("booking.error.confirmFailed", "Failed to confirm booking"),
            Self::Complete => ("booking.error.completeFailed", "Failed to complete booking"),
            Self::Reschedule => (
                "booking.error.rescheduleFailed",
                "Failed to reschedule booking",
            ),
        }
    }

    fn invalid_status(self) -> Option<(&'static str, &'static str)> {
        match self {
            Self::Cancel => Some((
                "booking.error.cannotCancel",
                "Booking cannot be cancelled from '{{status}}' status",
            )),
            Self::Confirm => Some((
                "booking.error.cannotConfirm",
                "Booking cannot be confirmed from '{{status}}' status",
            )),
            Self::Complete => Some((
                "booking.error.cannotComplete",
                "Booking cannot be completed from '{{status}}' status",
            )),
            Self::Reschedule => Some((
                "booking.error.cannotReschedule",
                "Booking cannot be rescheduled from '{{status}}' status",
            )),
            _ => None,
        }
    }
}

pub(crate) struct Failure {
    status: StatusCode,
    key: &'static str,
    message: String,
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({ "error":self.message, "errorKey":self.key })),
        )
            .into_response()
    }
}

type ApiResult = Result<Response, Failure>;

fn failure(
    bonds: &Registry,
    status: StatusCode,
    key: &'static str,
    message: &'static str,
    values: Option<&Values>,
) -> Failure {
    Failure {
        status,
        key,
        message: translate(
            bonds,
            key,
            values,
            TranslateOptions {
                default_value: Some(message),
                ..TranslateOptions::default()
            },
        ),
    }
}

impl Resource {
    fn bad(&self, key: &'static str, message: &'static str) -> Failure {
        failure(&self.bonds, StatusCode::BAD_REQUEST, key, message, None)
    }

    fn id(&self, id: &str) -> Result<Uuid, Failure> {
        Uuid::parse_str(id).map_err(|_| self.error(Operation::Get, StoreError::Missing))
    }

    fn error(&self, operation: Operation, error: StoreError) -> Failure {
        let (status, key, message) = match error {
            StoreError::Missing => (
                StatusCode::NOT_FOUND,
                "booking.error.notFound",
                "Booking not found",
            ),
            StoreError::Forbidden => (
                StatusCode::FORBIDDEN,
                "booking.error.forbidden",
                "You do not have access to this booking",
            ),
            StoreError::Conflict => (
                StatusCode::CONFLICT,
                "booking.error.conflict",
                "The requested time slot is not available",
            ),
            StoreError::InvalidDuration => (
                StatusCode::BAD_REQUEST,
                "booking.error.invalidDuration",
                "Duration must be at least 1 minute",
            ),
            StoreError::InvalidTime
                if matches!(operation, Operation::Create | Operation::Reschedule) =>
            {
                (
                    StatusCode::BAD_REQUEST,
                    "booking.error.invalidStartTime",
                    "Start time is invalid",
                )
            }
            StoreError::InvalidStatus(current) => {
                if let Some((key, message)) = operation.invalid_status() {
                    let args = Values::from([(
                        "status".to_owned(),
                        Interpolation::Text(current.as_str().to_owned()),
                    )]);
                    return failure(&self.bonds, StatusCode::CONFLICT, key, message, Some(&args));
                }
                let (key, message) = operation.database_error();
                (StatusCode::INTERNAL_SERVER_ERROR, key, message)
            }
            StoreError::Database(_) | StoreError::InvalidTime => {
                let (key, message) = operation.database_error();
                (StatusCode::INTERNAL_SERVER_ERROR, key, message)
            }
        };
        failure(&self.bonds, status, key, message, None)
    }

    fn duration(&self, value: i64, operation: Operation) -> Result<NonZeroU32, Failure> {
        u32::try_from(value)
            .ok()
            .and_then(NonZeroU32::new)
            .ok_or_else(|| self.error(operation, StoreError::InvalidDuration))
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
                failure(
                    &bonds,
                    StatusCode::UNAUTHORIZED,
                    "booking.error.unauthorized",
                    "Unauthorized",
                    None,
                )
                .into_response()
            } else {
                response
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateBody {
    resource_type: Option<String>,
    resource_id: Option<String>,
    start_time: Option<String>,
    duration: Option<i64>,
    notes: Option<String>,
    metadata: Option<Map<String, Value>>,
}

async fn create(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<CreateBody>,
) -> ApiResult {
    let (Some(kind), Some(id), Some(start), Some(duration)) = (
        value
            .resource_type
            .as_deref()
            .filter(|value| !value.is_empty()),
        value
            .resource_id
            .as_deref()
            .filter(|value| !value.is_empty()),
        value
            .start_time
            .as_deref()
            .filter(|value| !value.is_empty()),
        value.duration,
    ) else {
        return Err(resource.bad(
            "booking.error.fieldsRequired",
            "resourceType, resourceId, startTime, and duration are required",
        ));
    };
    let booking = resource
        .store
        .create(
            &owner.0.to_string(),
            CreateBooking {
                resource: ResourceKey { kind, id },
                start_time: parse_time(start)
                    .ok_or_else(|| resource.error(Operation::Create, StoreError::InvalidTime))?,
                duration: resource.duration(duration, Operation::Create)?,
                notes: value.notes.as_deref(),
                metadata: value.metadata,
            },
        )
        .await
        .map_err(|error| resource.error(Operation::Create, error))?;
    Ok((StatusCode::CREATED, Json(booking)).into_response())
}

async fn read(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> ApiResult {
    let booking = resource
        .store
        .get(resource.id(&id)?, &owner.0.to_string())
        .await
        .map_err(|error| resource.error(Operation::Get, error))?;
    Ok(Json(booking).into_response())
}

#[derive(Deserialize)]
struct ListQuery {
    status: Option<String>,
    from: Option<String>,
    to: Option<String>,
    limit: Option<String>,
    page: Option<String>,
}

async fn list(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Query(query): Query<ListQuery>,
) -> ApiResult {
    let time = |raw: Option<&str>| {
        raw.filter(|value| !value.is_empty())
            .map(|value| {
                parse_time(value)
                    .ok_or_else(|| resource.error(Operation::List, StoreError::InvalidTime))
            })
            .transpose()
    };
    let page = Page::from_query(
        query.page.as_deref(),
        None,
        NonZeroU32::MIN,
        NonZeroU32::MAX,
    );
    let limit = Page::from_query(
        query.limit.as_deref(),
        None,
        NonZeroU32::new(20).unwrap(),
        NonZeroU32::new(100).unwrap(),
    );
    let result = resource
        .store
        .list(
            &owner.0.to_string(),
            &ListOptions {
                status: query.status.as_deref().and_then(Status::parse),
                page: Some(page.limit),
                limit: Some(limit.limit),
                from: time(query.from.as_deref())?,
                to: time(query.to.as_deref())?,
            },
        )
        .await
        .map_err(|error| resource.error(Operation::List, error))?;
    Ok(Json(result).into_response())
}

#[derive(Deserialize)]
struct AvailabilityQuery {
    date: Option<String>,
    duration: Option<String>,
}

async fn availability(
    State(resource): State<Resource>,
    Path((kind, id)): Path<(String, String)>,
    Query(query): Query<AvailabilityQuery>,
) -> ApiResult {
    let raw = query
        .date
        .as_deref()
        .filter(|date| !date.is_empty())
        .ok_or_else(|| {
            resource.bad(
                "booking.error.dateRequired",
                "Query parameter \"date\" is required",
            )
        })?;
    let date = parse_time(raw)
        .map(|time| time.date_naive())
        .or_else(|| parse_iso_date_with_rollover(raw).ok())
        .ok_or_else(|| resource.error(Operation::Availability, StoreError::InvalidTime))?;
    let duration = query_integer(query.duration.as_deref())
        .filter(|&duration| duration > 0)
        .unwrap_or(60);
    let slots = resource
        .store
        .availability(
            ResourceKey {
                kind: &kind,
                id: &id,
            },
            date,
            resource.duration(duration, Operation::Availability)?,
        )
        .await
        .map_err(|error| resource.error(Operation::Availability, error))?;
    Ok(Json(slots).into_response())
}

#[derive(Default, Deserialize)]
struct CancelBody {
    reason: Option<String>,
}

async fn cancel(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path(id): Path<String>,
    body: Bytes,
) -> ApiResult {
    let input = if body.is_empty() {
        CancelBody::default()
    } else {
        serde_json::from_slice::<Option<CancelBody>>(&body)
            .map_err(|_| resource.bad("middleware.error.badRequest", "Bad request."))?
            .unwrap_or_default()
    };
    transition(
        &resource,
        owner,
        &id,
        Operation::Cancel,
        Status::Cancelled,
        input.reason.as_deref(),
    )
    .await
}

async fn confirm(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> ApiResult {
    transition(
        &resource,
        owner,
        &id,
        Operation::Confirm,
        Status::Confirmed,
        None,
    )
    .await
}

async fn complete(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> ApiResult {
    transition(
        &resource,
        owner,
        &id,
        Operation::Complete,
        Status::Completed,
        None,
    )
    .await
}

async fn transition(
    resource: &Resource,
    owner: ResourceUser,
    id: &str,
    operation: Operation,
    status: Status,
    reason: Option<&str>,
) -> ApiResult {
    let booking = resource
        .store
        .transition(resource.id(id)?, &owner.0.to_string(), status, reason)
        .await
        .map_err(|error| resource.error(operation, error))?;
    Ok(Json(booking).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RescheduleBody {
    start_time: Option<String>,
    duration: Option<i64>,
}

async fn reschedule(
    State(resource): State<Resource>,
    Extension(owner): Extension<ResourceUser>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<RescheduleBody>,
) -> ApiResult {
    let start = value
        .start_time
        .as_deref()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            resource.bad(
                "booking.error.startTimeRequired",
                "startTime is required for rescheduling",
            )
        })?;
    let start = parse_time(start)
        .ok_or_else(|| resource.error(Operation::Reschedule, StoreError::InvalidTime))?;
    let duration = value
        .duration
        .map(|duration| resource.duration(duration, Operation::Reschedule))
        .transpose()?;
    let booking = resource
        .store
        .reschedule(resource.id(&id)?, &owner.0.to_string(), start, duration)
        .await
        .map_err(|error| resource.error(Operation::Reschedule, error))?;
    Ok(Json(booking).into_response())
}
