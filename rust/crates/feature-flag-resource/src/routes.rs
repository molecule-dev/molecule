use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Extension, Json, Router};
use molecule_api::database::{Database, DatabaseError};
use molecule_api::middleware::validation::{ValidatedBody, ValidatedQuery};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde_json::json;
use uuid::Uuid;

use crate::{
    FeatureFlags, Flag, FlagPage, Rule,
    validation::{CreateSchema, PatchSchema, QuerySchema, RuleSchema},
};

/// Authenticated administration of user-owned feature flags and rules.
pub struct FeatureFlagResource {
    auth: Auth,
    store: Arc<FeatureFlags>,
}

impl FeatureFlagResource {
    /// Configure owner-scoped administration against the application's database.
    pub async fn new(database: Arc<dyn Database>, auth: Auth) -> Result<Self, DatabaseError> {
        Ok(Self {
            auth,
            store: Arc::new(FeatureFlags::open(database).await?),
        })
    }

    /// Expose the service to other authenticated application handlers.
    pub fn store(&self) -> &FeatureFlags {
        &self.store
    }

    /// Build routes relative to the application-selected feature flag prefix.
    pub fn router(&self) -> Router {
        Router::new()
            .route("/", get(list).post(create))
            .route("/{id}", get(read).put(update).delete(remove))
            .route("/{id}/rules", get(list_rules).post(create_rule))
            .route("/{id}/rules/{rule_id}", delete(remove_rule))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ))
            .with_state(self.store.clone())
    }
}

async fn list(
    State(store): State<Arc<FeatureFlags>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    ValidatedQuery(query): ValidatedQuery<QuerySchema>,
) -> Result<Json<FlagPage>, Fault> {
    Ok(Json(store.list(user, query).await?))
}

async fn create(
    State(store): State<Arc<FeatureFlags>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    ValidatedBody(input): ValidatedBody<CreateSchema>,
) -> Result<(StatusCode, Json<Flag>), Fault> {
    Ok((StatusCode::CREATED, Json(store.create(user, input).await?)))
}

async fn read(
    State(store): State<Arc<FeatureFlags>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Flag>, Fault> {
    Ok(Json(
        store
            .get(user, flag_id(&id)?)
            .await?
            .ok_or(Fault::MissingFlag)?,
    ))
}

async fn update(
    State(store): State<Arc<FeatureFlags>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
    ValidatedBody(patch): ValidatedBody<PatchSchema>,
) -> Result<Json<Flag>, Fault> {
    Ok(Json(
        store
            .update(user, flag_id(&id)?, patch)
            .await?
            .ok_or(Fault::MissingFlag)?,
    ))
}

async fn remove(
    State(store): State<Arc<FeatureFlags>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Fault> {
    if store.delete(user, flag_id(&id)?).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(Fault::MissingFlag)
    }
}

async fn list_rules(
    State(store): State<Arc<FeatureFlags>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Vec<Rule>>, Fault> {
    Ok(Json(
        store
            .list_rules(user, flag_id(&id)?)
            .await?
            .ok_or(Fault::MissingFlag)?,
    ))
}

async fn create_rule(
    State(store): State<Arc<FeatureFlags>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
    ValidatedBody(input): ValidatedBody<RuleSchema>,
) -> Result<(StatusCode, Json<Rule>), Fault> {
    Ok((
        StatusCode::CREATED,
        Json(
            store
                .add_rule(user, flag_id(&id)?, input)
                .await?
                .ok_or(Fault::MissingFlag)?,
        ),
    ))
}

async fn remove_rule(
    State(store): State<Arc<FeatureFlags>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path((flag, rule)): Path<(String, String)>,
) -> Result<StatusCode, Fault> {
    let id = Uuid::parse_str(&flag).map_err(|_| Fault::MissingRule)?;
    let rule = Uuid::parse_str(&rule).map_err(|_| Fault::MissingRule)?;
    if store.delete_rule(user, id, rule).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(Fault::MissingRule)
    }
}

fn flag_id(value: &str) -> Result<Uuid, Fault> {
    Uuid::parse_str(value).map_err(|_| Fault::MissingFlag)
}

enum Fault {
    MissingFlag,
    MissingRule,
    Database,
}

impl From<DatabaseError> for Fault {
    fn from(_: DatabaseError) -> Self {
        Self::Database
    }
}

impl IntoResponse for Fault {
    fn into_response(self) -> Response {
        match self {
            Self::MissingFlag => (
                StatusCode::NOT_FOUND,
                Json(json!({"error":"Flag not found"})),
            )
                .into_response(),
            Self::MissingRule => (
                StatusCode::NOT_FOUND,
                Json(json!({"error":"Rule not found"})),
            )
                .into_response(),
            Self::Database => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error":"Internal Server Error"})),
            )
                .into_response(),
        }
    }
}
