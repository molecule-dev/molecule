use std::sync::Arc;

use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Extension, Json, Router};
use molecule_api::{
    bond::Registry,
    database::{Database, DatabaseError},
    i18n::{TranslateOptions, translate},
    middleware::validation::{ValidatedBody, ValidatedQuery},
};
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
    state: Arc<ResourceState>,
}

struct ResourceState {
    store: FeatureFlags,
    registry: Arc<Registry>,
}

impl FeatureFlagResource {
    /// Configure owner-scoped administration against the application's database.
    pub async fn new(database: Arc<dyn Database>, auth: Auth) -> Result<Self, DatabaseError> {
        Self::with_registry(database, auth, Arc::new(Registry::default())).await
    }

    /// Install the resource with the application's configured translator.
    pub async fn with_registry(
        database: Arc<dyn Database>,
        auth: Auth,
        registry: Arc<Registry>,
    ) -> Result<Self, DatabaseError> {
        Ok(Self {
            auth,
            state: Arc::new(ResourceState {
                store: FeatureFlags::open(database).await?,
                registry,
            }),
        })
    }

    /// Expose the service to other authenticated application handlers.
    pub fn store(&self) -> &FeatureFlags {
        &self.state.store
    }

    /// Build routes relative to the application-selected feature flag prefix.
    pub fn router(&self) -> Router {
        Router::new()
            .route("/", get(list).post(create))
            .route("/{id}", get(read).put(update).delete(remove))
            .route("/{id}/rules", get(list_rules).post(create_rule))
            .route("/{id}/rules/{rule_id}", delete(remove_rule))
            .route_layer(from_fn_with_state(
                (self.auth.clone(), self.state.registry.clone()),
                authorize,
            ))
            .with_state(self.state.clone())
    }
}

async fn authorize(
    State((auth, registry)): State<(Auth, Arc<Registry>)>,
    request: Request,
    next: Next,
) -> Response {
    match authenticate_resource(State(auth), request, next).await {
        Ok(response) => response,
        Err(error) => {
            let response = error.into_response();
            if response.status() == StatusCode::UNAUTHORIZED {
                Fault::localized(
                    &registry,
                    StatusCode::UNAUTHORIZED,
                    "resource.error.unauthorized",
                    "Unauthorized.",
                )
                .into_response()
            } else {
                response
            }
        }
    }
}

async fn list(
    State(state): State<Arc<ResourceState>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    ValidatedQuery(query): ValidatedQuery<QuerySchema>,
) -> Result<Json<FlagPage>, Fault> {
    Ok(Json(state.store.list(user, query).await?))
}

async fn create(
    State(state): State<Arc<ResourceState>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    ValidatedBody(input): ValidatedBody<CreateSchema>,
) -> Result<(StatusCode, Json<Flag>), Fault> {
    Ok((
        StatusCode::CREATED,
        Json(state.store.create(user, input).await?),
    ))
}

async fn read(
    State(state): State<Arc<ResourceState>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Flag>, Fault> {
    Ok(Json(
        state
            .store
            .get(user, state.flag_id(&id)?)
            .await?
            .ok_or_else(|| state.missing_flag())?,
    ))
}

async fn update(
    State(state): State<Arc<ResourceState>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
    ValidatedBody(patch): ValidatedBody<PatchSchema>,
) -> Result<Json<Flag>, Fault> {
    Ok(Json(
        state
            .store
            .update(user, state.flag_id(&id)?, patch)
            .await?
            .ok_or_else(|| state.missing_flag())?,
    ))
}

async fn remove(
    State(state): State<Arc<ResourceState>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Fault> {
    if state.store.delete(user, state.flag_id(&id)?).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(state.missing_flag())
    }
}

async fn list_rules(
    State(state): State<Arc<ResourceState>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Vec<Rule>>, Fault> {
    Ok(Json(
        state
            .store
            .list_rules(user, state.flag_id(&id)?)
            .await?
            .ok_or_else(|| state.missing_flag())?,
    ))
}

async fn create_rule(
    State(state): State<Arc<ResourceState>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
    ValidatedBody(input): ValidatedBody<RuleSchema>,
) -> Result<(StatusCode, Json<Rule>), Fault> {
    Ok((
        StatusCode::CREATED,
        Json(
            state
                .store
                .add_rule(user, state.flag_id(&id)?, input)
                .await?
                .ok_or_else(|| state.missing_flag())?,
        ),
    ))
}

async fn remove_rule(
    State(state): State<Arc<ResourceState>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path((flag, rule)): Path<(String, String)>,
) -> Result<StatusCode, Fault> {
    let id = Uuid::parse_str(&flag).map_err(|_| state.missing_rule())?;
    let rule = Uuid::parse_str(&rule).map_err(|_| state.missing_rule())?;
    if state.store.delete_rule(user, id, rule).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(state.missing_rule())
    }
}

impl ResourceState {
    fn flag_id(&self, value: &str) -> Result<Uuid, Fault> {
        Uuid::parse_str(value).map_err(|_| self.missing_flag())
    }

    fn missing_flag(&self) -> Fault {
        Fault::localized(
            &self.registry,
            StatusCode::NOT_FOUND,
            "flag.notFound",
            "Flag not found",
        )
    }

    fn missing_rule(&self) -> Fault {
        Fault::localized(
            &self.registry,
            StatusCode::NOT_FOUND,
            "rule.notFound",
            "Rule not found",
        )
    }
}

enum Fault {
    Public(StatusCode, String),
    Database,
}

impl Fault {
    fn localized(registry: &Registry, status: StatusCode, key: &str, fallback: &str) -> Self {
        let message = translate(
            registry,
            key,
            None,
            TranslateOptions {
                default_value: Some(fallback),
                ..TranslateOptions::default()
            },
        );
        Self::Public(status, message)
    }
}

impl From<DatabaseError> for Fault {
    fn from(_: DatabaseError) -> Self {
        Self::Database
    }
}

impl IntoResponse for Fault {
    fn into_response(self) -> Response {
        match self {
            Self::Public(status, message) => {
                (status, Json(json!({"error":message}))).into_response()
            }
            Self::Database => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error":"Internal Server Error"})),
            )
                .into_response(),
        }
    }
}
