use std::sync::Arc;

use axum::extract::{Path, Query, Request, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use molecule_api::bond::Registry;
use molecule_api::database::{Database, DatabaseError};
use molecule_api::middleware::body::{BodyRejection, JsonBody};
use molecule_api::middleware::validation::ValidationIssue;
use molecule_api::resource::Error;
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::Value;

use crate::{Reaction, ReactionError, ReactionSummary, Reactions};

/// Authenticated reaction mutations and public or policy-scoped summaries.
#[derive(Clone)]
pub struct ReactionResource {
    auth: Auth,
    store: Arc<Reactions>,
}

impl ReactionResource {
    /// Configure reactions with the application database, user auth, and parent access registry.
    pub async fn new(
        database: Arc<dyn Database>,
        auth: Auth,
        registry: Arc<Registry>,
    ) -> Result<Self, DatabaseError> {
        Ok(Self {
            auth,
            store: Arc::new(Reactions::open(database, registry).await?),
        })
    }

    /// Access the same policy-scoped reaction store from other handlers.
    pub fn store(&self) -> &Reactions {
        &self.store
    }

    /// Mount the shared resource reactions path beneath the application API prefix.
    pub fn router(&self) -> Router {
        let mutations = post(create)
            .delete(remove)
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ));
        Router::new()
            .route(
                "/{resource_type}/{resource_id}/reactions",
                get(summary).merge(mutations),
            )
            .with_state(self.clone())
    }
}

#[derive(Deserialize)]
struct Target {
    resource_type: String,
    resource_id: String,
}

impl Target {
    fn validate(&self) -> Result<(), Error> {
        if self.resource_type.is_empty() || self.resource_id.is_empty() {
            return Err(Error::new(
                StatusCode::BAD_REQUEST,
                "reaction.error.missingResource",
                "Resource type and ID are required",
            ));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct Remove {
    #[serde(rename = "type")]
    kind: Option<String>,
}

fn validate_body(body: Result<JsonBody<Value>, BodyRejection>) -> Result<String, Error> {
    let invalid = |message| {
        Error::new(
            StatusCode::BAD_REQUEST,
            "reaction.error.validationFailed",
            message,
        )
    };
    let body = body
        .map_err(|error| match error {
            BodyRejection::TooLarge => Error::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "middleware.error.payloadTooLarge",
                "The request is too large.",
            ),
            _ => invalid(": Invalid input: expected object, received undefined".to_owned()),
        })?
        .value;
    let issue = |issue: ValidationIssue| invalid(format!("{}: {}", issue.field, issue.message));
    let body = body
        .as_object()
        .ok_or_else(|| issue(ValidationIssue::expected("", "object", Some(&body))))?;
    let value = body.get("type");
    let kind = value
        .and_then(Value::as_str)
        .ok_or_else(|| issue(ValidationIssue::expected("type", "string", value)))?;
    match kind.chars().count() {
        0 => Err(invalid(
            "type: Too small: expected string to have >=1 characters".to_owned(),
        )),
        1..=50 => Ok(kind.to_owned()),
        _ => Err(invalid(
            "type: Too big: expected string to have <=50 characters".to_owned(),
        )),
    }
}

fn resource_error(error: ReactionError, key: &'static str, message: &'static str) -> Error {
    match error {
        ReactionError::Denied => Error::not_found(),
        ReactionError::Database(_) => Error::failed(key, message),
    }
}

async fn create(
    State(resource): State<ReactionResource>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(target): Path<Target>,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<(StatusCode, Json<Reaction>), Error> {
    target.validate()?;
    let kind = validate_body(body)?;
    let reaction = resource
        .store
        .add(&target.resource_type, &target.resource_id, user, &kind)
        .await
        .map_err(|error| {
            resource_error(
                error,
                "reaction.error.createFailed",
                "Failed to add reaction",
            )
        })?;
    Ok((StatusCode::CREATED, Json(reaction)))
}

async fn remove(
    State(resource): State<ReactionResource>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(target): Path<Target>,
    Query(query): Query<Remove>,
) -> Result<StatusCode, Error> {
    target.validate()?;
    resource
        .store
        .remove(
            &target.resource_type,
            &target.resource_id,
            user,
            query.kind.as_deref(),
        )
        .await
        .map_err(|error| {
            resource_error(
                error,
                "reaction.error.deleteFailed",
                "Failed to remove reaction",
            )
        })?;
    Ok(StatusCode::NO_CONTENT)
}

async fn summary(
    State(resource): State<ReactionResource>,
    Path(target): Path<Target>,
    request: Request,
) -> Result<Json<ReactionSummary>, Error> {
    target.validate()?;
    let failed = || Error::failed("reaction.error.listFailed", "Failed to get reactions");
    let viewer = match resource
        .auth
        .verify_session(request.headers(), request.method())
        .await
    {
        Ok(session) => Some(session.user_id),
        Err(AuthenticationError::Unauthorized) => None,
        Err(AuthenticationError::Unavailable) => return Err(failed()),
    };
    resource
        .store
        .summary(&target.resource_type, &target.resource_id, viewer)
        .await
        .map(Json)
        .map_err(|error| {
            resource_error(
                error,
                "reaction.error.listFailed",
                "Failed to get reactions",
            )
        })
}
