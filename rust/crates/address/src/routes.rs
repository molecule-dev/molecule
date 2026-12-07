use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use molecule_api::database::{Database, DatabaseError};
use molecule_api::middleware::body::{BodyRejection, JsonBody};
use molecule_api_auth::{Auth, AuthenticationError};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::store::{Patch, Store};

struct StateData {
    auth: Auth,
    store: Store,
}

/// The saved-address resource, scoped to the authenticated user.
pub struct Addresses(Arc<StateData>);

impl Addresses {
    /// Install the address schema and prepare the resource's dependencies.
    pub async fn new(database: Arc<dyn Database>, auth: Auth) -> Result<Self, DatabaseError> {
        let store = Store::open(database).await?;
        Ok(Self(Arc::new(StateData { auth, store })))
    }

    /// Add CRUD routes and the dedicated default-shipping and billing route.
    pub fn router(&self) -> Router {
        Router::new()
            .route("/addresses", get(list).post(create))
            .route("/addresses/{id}", get(read).patch(update).delete(remove))
            .route("/addresses/{id}/default", post(set_default))
            .with_state(self.0.clone())
    }
}

struct Error(StatusCode, &'static str, String);

type ResultResponse = Result<Response, Error>;

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "errorKey": self.1, "error": self.2 }))).into_response()
    }
}

async fn owner(state: &StateData, headers: &HeaderMap, method: &Method) -> Result<Uuid, Error> {
    state
        .auth
        .verify_session(headers, method)
        .await
        .map(|session| session.user_id)
        .map_err(|error| match error {
            AuthenticationError::Unauthorized => Error(
                StatusCode::UNAUTHORIZED,
                "resource.error.unauthorized",
                "Unauthorized.".to_owned(),
            ),
            AuthenticationError::Unavailable => {
                server_error("resource.error.unknownError", "Something went wrong.")
            }
        })
}

fn missing() -> Error {
    Error(
        StatusCode::NOT_FOUND,
        "address.error.notFound",
        "Address not found".to_owned(),
    )
}

fn server_error(key: &'static str, message: &'static str) -> Error {
    Error(StatusCode::INTERNAL_SERVER_ERROR, key, message.to_owned())
}

fn invalid(message: String) -> Error {
    Error(
        StatusCode::BAD_REQUEST,
        "address.error.validationFailed",
        message,
    )
}

fn body<T>(value: Result<JsonBody<T>, BodyRejection>) -> Result<T, Error> {
    value.map(|body| body.value).map_err(|error| match error {
        BodyRejection::TooLarge => Error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "middleware.error.payloadTooLarge",
            "The request is too large.".to_owned(),
        ),
        BodyRejection::InvalidField { field, .. } => invalid(format!("{field}: Invalid value")),
        _ => invalid("Invalid request".to_owned()),
    })
}

fn validate(mut patch: Patch, create: bool) -> Result<Patch, Error> {
    let fields = [
        ("label", patch.label.as_deref(), false, 100),
        ("recipientName", patch.recipient_name.as_deref(), true, 255),
        ("line1", patch.line1.as_deref(), true, 255),
        ("line2", patch.line2.as_deref(), false, 255),
        ("city", patch.city.as_deref(), true, 255),
        ("region", patch.region.as_deref(), false, 255),
        ("postalCode", patch.postal_code.as_deref(), true, 32),
        ("countryIso", patch.country_iso.as_deref(), true, 2),
        ("phone", patch.phone.as_deref(), false, 64),
    ];
    let mut errors = Vec::new();
    for (field, value, required, max) in fields {
        match value {
            Some(value) if value.is_empty() || value.encode_utf16().count() > max => {
                errors.push(format!(
                    "{field}: Must contain between 1 and {max} characters"
                ));
            }
            None if create && required => errors.push(format!("{field}: Required")),
            _ => {}
        }
    }
    if let Some(country) = &mut patch.country_iso {
        if country.len() == 2 && country.bytes().all(|value| value.is_ascii_alphabetic()) {
            country.make_ascii_uppercase();
        } else {
            errors.push("countryIso: Expected a two-letter country code".to_owned());
        }
    }
    if errors.is_empty() {
        Ok(patch)
    } else {
        Err(invalid(errors.join(", ")))
    }
}

async fn list(State(state): State<Arc<StateData>>, headers: HeaderMap) -> ResultResponse {
    let user = owner(&state, &headers, &Method::GET).await?;
    let data = state
        .store
        .list(user)
        .await
        .map_err(|_| server_error("address.error.listFailed", "Failed to list addresses"))?;
    Ok(Json(json!({ "data": data })).into_response())
}

async fn create(
    State(state): State<Arc<StateData>>,
    headers: HeaderMap,
    value: Result<JsonBody<Patch>, BodyRejection>,
) -> ResultResponse {
    let user = owner(&state, &headers, &Method::POST).await?;
    let patch = validate(body(value)?, true)?;
    let record = state
        .store
        .create(user, patch)
        .await
        .map_err(|_| server_error("address.error.createFailed", "Failed to create address"))?;
    Ok((StatusCode::CREATED, Json(record)).into_response())
}

async fn read(
    State(state): State<Arc<StateData>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ResultResponse {
    let user = owner(&state, &headers, &Method::GET).await?;
    let id = Uuid::parse_str(&id).map_err(|_| missing())?;
    let record = state
        .store
        .read(user, id)
        .await
        .map_err(|_| server_error("address.error.readFailed", "Failed to read address"))?
        .ok_or_else(missing)?;
    Ok(Json(record).into_response())
}

async fn update(
    State(state): State<Arc<StateData>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    value: Result<JsonBody<Patch>, BodyRejection>,
) -> ResultResponse {
    let user = owner(&state, &headers, &Method::PATCH).await?;
    let id = Uuid::parse_str(&id).map_err(|_| missing())?;
    let patch = validate(body(value)?, false)?;
    let record = state
        .store
        .update(user, id, patch)
        .await
        .map_err(|_| server_error("address.error.updateFailed", "Failed to update address"))?
        .ok_or_else(missing)?;
    Ok(Json(record).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum DefaultKind {
    Shipping,
    Billing,
}

#[derive(Deserialize)]
struct DefaultAddress {
    kind: DefaultKind,
}

async fn set_default(
    State(state): State<Arc<StateData>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    value: Result<JsonBody<DefaultAddress>, BodyRejection>,
) -> ResultResponse {
    let user = owner(&state, &headers, &Method::POST).await?;
    let id = Uuid::parse_str(&id).map_err(|_| missing())?;
    let patch = match body(value)?.kind {
        DefaultKind::Shipping => Patch {
            is_default_shipping: Some(true),
            ..Patch::default()
        },
        DefaultKind::Billing => Patch {
            is_default_billing: Some(true),
            ..Patch::default()
        },
    };
    state
        .store
        .update(user, id, patch)
        .await
        .map_err(|_| {
            server_error(
                "address.error.setDefaultFailed",
                "Failed to set default address",
            )
        })?
        .ok_or_else(missing)?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn remove(
    State(state): State<Arc<StateData>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ResultResponse {
    let user = owner(&state, &headers, &Method::DELETE).await?;
    let id = Uuid::parse_str(&id).map_err(|_| missing())?;
    if !state
        .store
        .delete(user, id)
        .await
        .map_err(|_| server_error("address.error.deleteFailed", "Failed to delete address"))?
    {
        return Err(missing());
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}
