//! Authenticated HTTP management for a bonded notification center.

use std::num::NonZeroU32;
use std::sync::Arc;

use axum::extract::{Path, RawQuery, Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Extension, Json, Router};
use molecule_api::database::DatabaseError;
use molecule_api::middleware::body::{BodyRejection, JsonBody};
use molecule_api::middleware::validation::{coerce_number, query_values};
use molecule_api::notification_center::{
    NotificationCenter, NotificationPage, NotificationQuery, PreferencePatch, Preferences,
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde_json::{Map, Value, json};
use uuid::Uuid;

/// Mount notification listing, read status, deletion and preferences under `/api`.
/// The application sends notifications through its provider.
pub fn router(auth: Auth, center: Arc<dyn NotificationCenter>) -> Router {
    Router::new()
        .route("/notifications", get(list))
        .route("/notifications/unread-count", get(unread_count))
        .route(
            "/notifications/preferences",
            get(preferences).put(update_preferences),
        )
        .route("/notifications/{id}/read", post(mark_read))
        .route("/notifications/read-all", post(mark_all_read))
        .route("/notifications/{id}", delete(remove))
        .route_layer(middleware::from_fn_with_state(auth, authenticate))
        .with_state(center)
}

async fn authenticate(
    State(auth): State<Auth>,
    mut request: Request,
    next: Next,
) -> Result<Response, HttpError> {
    let session = auth
        .verify_session(request.headers(), request.method())
        .await
        .map_err(|error| match error {
            AuthenticationError::Unauthorized => {
                HttpError(StatusCode::UNAUTHORIZED, "Unauthorized")
            }
            AuthenticationError::Unavailable => HttpError::internal(),
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    Ok(next.run(request).await)
}

fn query_number(value: Option<&Value>) -> Option<f64> {
    let number = coerce_number(value.filter(|value| value.as_str() != Some(""))?);
    number.is_finite().then_some(number)
}

async fn list(
    State(center): State<Arc<dyn NotificationCenter>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    RawQuery(query): RawQuery,
) -> Result<Json<NotificationPage>, HttpError> {
    let query = query_values(query.as_deref().unwrap_or_default());
    let options = NotificationQuery {
        limit: query_number(query.get("limit"))
            .and_then(|value| NonZeroU32::new(value.trunc().clamp(1.0, 500.0) as u32)),
        offset: query_number(query.get("offset")).map_or(0, |value| value.trunc() as u32),
        read: query.get("read").map(|read| read.as_str() == Some("true")),
        kind: match query.get("type") {
            Some(Value::String(kind)) if !kind.is_empty() => Some(kind.clone()),
            Some(Value::Array(kinds)) => Some(
                kinds
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(","),
            ),
            _ => None,
        },
    };
    Ok(Json(center.get_all(user, options).await?))
}

async fn unread_count(
    State(center): State<Arc<dyn NotificationCenter>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
) -> Result<Json<Value>, HttpError> {
    Ok(Json(json!({ "count": center.unread_count(user).await? })))
}

async fn preferences(
    State(center): State<Arc<dyn NotificationCenter>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
) -> Result<Json<Preferences>, HttpError> {
    Ok(Json(center.get_preferences(user).await?))
}

async fn update_preferences(
    State(center): State<Arc<dyn NotificationCenter>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    patch: Result<JsonBody<Map<String, Value>>, BodyRejection>,
) -> Result<StatusCode, HttpError> {
    let invalid = || HttpError(StatusCode::BAD_REQUEST, "Invalid notification preferences");
    let patch = patch.map_err(|error| match error {
        BodyRejection::TooLarge => {
            HttpError(StatusCode::PAYLOAD_TOO_LARGE, "The request is too large.")
        }
        _ => invalid(),
    })?;
    let preferences: PreferencePatch =
        serde_json::from_value(Value::Object(patch.value)).map_err(|_| invalid())?;
    center.set_preferences(user, preferences).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn mark_read(
    State(center): State<Arc<dyn NotificationCenter>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, HttpError> {
    let id = Uuid::parse_str(&id).map_err(|_| HttpError::not_found())?;
    found(center.mark_read(user, id).await?)
}

async fn mark_all_read(
    State(center): State<Arc<dyn NotificationCenter>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
) -> Result<StatusCode, HttpError> {
    center.mark_all_read(user).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn remove(
    State(center): State<Arc<dyn NotificationCenter>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, HttpError> {
    let id = Uuid::parse_str(&id).map_err(|_| HttpError::not_found())?;
    found(center.delete(user, id).await?)
}

fn found(found: bool) -> Result<StatusCode, HttpError> {
    if found {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(HttpError::not_found())
    }
}

struct HttpError(StatusCode, &'static str);

impl HttpError {
    fn not_found() -> Self {
        Self(StatusCode::NOT_FOUND, "Not Found")
    }

    fn internal() -> Self {
        Self(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")
    }
}

impl From<DatabaseError> for HttpError {
    fn from(_: DatabaseError) -> Self {
        Self::internal()
    }
}

impl IntoResponse for HttpError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}
