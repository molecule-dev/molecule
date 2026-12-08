use std::num::NonZeroU32;
use std::sync::Arc;

use axum::extract::rejection::QueryRejection;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Extension, Json, Router};
use molecule_api::database::{Database, DatabaseError};
use molecule_api::middleware::{
    body::{BodyRejection, JsonBody},
    validation::coerce_number,
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::{
    CreateFlag, CreateRule, FeatureFlags, Flag, FlagPage, FlagQuery, FlagState, PatchFlag, Rule,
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

#[derive(Deserialize)]
struct Paging {
    page: Option<String>,
    limit: Option<String>,
    project_id: Option<Uuid>,
    environment: Option<String>,
    state: Option<FlagState>,
}

impl Paging {
    fn validate(self) -> Result<FlagQuery, Fault> {
        let defaults = FlagQuery::default();
        text("environment", self.environment.as_deref(), 1, 64)?;
        Ok(FlagQuery {
            page: page_size("page", self.page.as_deref(), defaults.page, u32::MAX)?,
            limit: page_size("limit", self.limit.as_deref(), defaults.limit, 200)?,
            project_id: self.project_id,
            environment: self.environment,
            state: self.state,
        })
    }
}

fn page_size(
    field: &'static str,
    supplied: Option<&str>,
    default: NonZeroU32,
    max: u32,
) -> Result<NonZeroU32, Fault> {
    let Some(supplied) = supplied else {
        return Ok(default);
    };
    let n = coerce_number(&json!(supplied));
    if !n.is_finite() {
        let message = if n.is_nan() {
            "Invalid input: expected number, received NaN"
        } else if n.is_sign_negative() {
            "Invalid input: expected number, received -Infinity"
        } else {
            "Invalid input: expected number, received Infinity"
        };
        return Err(Fault::invalid(field, "invalid_type", message));
    }
    if n.fract() != 0.0 {
        return Err(Fault::invalid(
            field,
            "invalid_type",
            "Invalid input: expected int, received number",
        ));
    }
    if n < 1.0 {
        return Err(Fault::invalid(
            field,
            "too_small",
            "Too small: expected number to be >=1",
        ));
    }
    if n > f64::from(max) {
        return Err(Fault::invalid(
            field,
            "too_big",
            match max {
                200 => "Too big: expected number to be <=200",
                _ => "Too big: expected number to be <=4294967295",
            },
        ));
    }
    Ok(NonZeroU32::new(n as u32).expect("validated page size is positive"))
}

async fn list(
    State(store): State<Arc<FeatureFlags>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    query: Result<Query<Paging>, QueryRejection>,
) -> Result<Json<FlagPage>, Fault> {
    let Query(query) =
        query.map_err(|_| Fault::invalid("query", "invalid_type", "Invalid query parameters"))?;
    Ok(Json(store.list(user, query.validate()?).await?))
}

async fn create(
    State(store): State<Arc<FeatureFlags>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    body: Result<JsonBody<CreateFlag>, BodyRejection>,
) -> Result<(StatusCode, Json<Flag>), Fault> {
    let input = payload(body)?;
    text("key", Some(&input.key), 1, 120)?;
    if !input
        .key
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
    {
        return Err(Fault::invalid(
            "key",
            "invalid_format",
            "Only letters, digits, underscores, dots, and hyphens are allowed",
        ));
    }
    text("name", Some(&input.name), 1, 255)?;
    text("description", input.description.as_deref(), 0, 2000)?;
    text("environment", input.environment.as_deref(), 1, 64)?;
    numeric(
        "rollout_percentage",
        input.rollout_percentage.map(u16::from),
        100,
    )?;
    numeric("stale_days", input.stale_days, 32_767)?;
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
    body: Result<JsonBody<PatchFlag>, BodyRejection>,
) -> Result<Json<Flag>, Fault> {
    let patch = payload(body)?;
    text("name", patch.name.as_deref(), 1, 255)?;
    text("description", patch.description.as_deref(), 0, 2000)?;
    text("environment", patch.environment.as_deref(), 1, 64)?;
    numeric(
        "rollout_percentage",
        patch.rollout_percentage.map(u16::from),
        100,
    )?;
    numeric("stale_days", patch.stale_days, 32_767)?;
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
    body: Result<JsonBody<CreateRule>, BodyRejection>,
) -> Result<(StatusCode, Json<Rule>), Fault> {
    let input = payload(body)?;
    text("attribute", Some(&input.attribute), 1, 120)?;
    text("operator", Some(&input.operator), 1, 40)?;
    text("description", input.description.as_deref(), 0, 2000)?;
    numeric("priority", input.priority, 10_000)?;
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

fn numeric(field: &'static str, value: Option<u16>, max: u16) -> Result<(), Fault> {
    if value.is_some_and(|value| value > max) {
        return Err(Fault::invalid(
            field,
            "too_big",
            "Value exceeds the allowed maximum",
        ));
    }
    Ok(())
}

fn text(field: &'static str, value: Option<&str>, min: usize, max: usize) -> Result<(), Fault> {
    if let Some(value) = value {
        let length = value.encode_utf16().count();
        if length < min {
            return Err(Fault::invalid(
                field,
                "too_small",
                "Value is shorter than the minimum",
            ));
        }
        if length > max {
            return Err(Fault::invalid(
                field,
                "too_big",
                "Value exceeds the allowed length",
            ));
        }
    }
    Ok(())
}

fn payload<T>(body: Result<JsonBody<T>, BodyRejection>) -> Result<T, Fault> {
    Ok(body.map_err(Fault::Body)?.value)
}

enum Fault {
    Body(BodyRejection),
    Invalid {
        field: &'static str,
        code: &'static str,
        message: &'static str,
    },
    MissingFlag,
    MissingRule,
    Database,
}

impl Fault {
    fn invalid(field: &'static str, code: &'static str, message: &'static str) -> Self {
        Self::Invalid {
            field,
            code,
            message,
        }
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
            Self::Body(rejection) => rejection.into_response(),
            Self::Invalid { field, code, message } => (StatusCode::BAD_REQUEST, Json(json!({
                "error":"Validation failed", "errors":[{"field":field,"code":code,"message":message}],
            }))).into_response(),
            Self::MissingFlag => (StatusCode::NOT_FOUND, Json(json!({"error":"Flag not found"}))).into_response(),
            Self::MissingRule => (StatusCode::NOT_FOUND, Json(json!({"error":"Rule not found"}))).into_response(),
            Self::Database => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error":"Internal Server Error"}))).into_response(),
        }
    }
}
