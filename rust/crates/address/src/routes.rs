use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use molecule_api::database::{Database, DatabaseError};
use molecule_api::middleware::body::{BodyRejection, JsonBody};
use molecule_api::middleware::validation::ValidationIssue;
use molecule_api_auth::{Auth, AuthenticationError};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    store::{Address, DefaultAddressKind, Store},
    validation,
};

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

    /// Count addresses owned by the authenticated user.
    pub async fn count_addresses(&self, user: Uuid) -> Result<u64, DatabaseError> {
        self.0.store.count(user).await
    }

    /// Read the authenticated user's selected address for checkout or billing.
    pub async fn get_default_address(
        &self,
        user: Uuid,
        kind: DefaultAddressKind,
    ) -> Result<Option<Address>, DatabaseError> {
        self.0.store.get_default(user, kind).await
    }

    /// Set the selected address for this user. Returns false for an unknown or foreign address.
    pub async fn set_default_address(
        &self,
        user: Uuid,
        id: Uuid,
        kind: DefaultAddressKind,
    ) -> Result<bool, DatabaseError> {
        self.0.store.set_default(user, id, kind).await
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

fn body(value: Result<JsonBody<Value>, BodyRejection>) -> Result<Value, Error> {
    value.map(|body| body.value).map_err(|error| match error {
        BodyRejection::TooLarge => Error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "middleware.error.payloadTooLarge",
            "The request is too large.".to_owned(),
        ),
        _ => invalid("Invalid request".to_owned()),
    })
}

fn issues(errors: Vec<ValidationIssue>) -> Error {
    invalid(
        errors
            .into_iter()
            .map(|issue| format!("{}: {}", issue.field, issue.message))
            .collect::<Vec<_>>()
            .join(", "),
    )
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
    value: Result<JsonBody<Value>, BodyRejection>,
) -> ResultResponse {
    let user = owner(&state, &headers, &Method::POST).await?;
    let patch = validation::address(body(value)?, true).map_err(issues)?;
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
    value: Result<JsonBody<Value>, BodyRejection>,
) -> ResultResponse {
    let user = owner(&state, &headers, &Method::PATCH).await?;
    let patch = validation::address(body(value)?, false).map_err(issues)?;
    let id = Uuid::parse_str(&id).map_err(|_| missing())?;
    let record = state
        .store
        .update(user, id, patch)
        .await
        .map_err(|_| server_error("address.error.updateFailed", "Failed to update address"))?
        .ok_or_else(missing)?;
    Ok(Json(record).into_response())
}

async fn set_default(
    State(state): State<Arc<StateData>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    value: Result<JsonBody<Value>, BodyRejection>,
) -> ResultResponse {
    let user = owner(&state, &headers, &Method::POST).await?;
    let kind = validation::default_address(body(value)?).map_err(issues)?;
    let id = Uuid::parse_str(&id).map_err(|_| missing())?;
    let updated = state.store.set_default(user, id, kind).await.map_err(|_| {
        server_error(
            "address.error.setDefaultFailed",
            "Failed to set default address",
        )
    })?;
    if !updated {
        return Err(missing());
    }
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
