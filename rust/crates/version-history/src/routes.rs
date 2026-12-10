use std::{num::NonZeroU32, sync::Arc};

use async_trait::async_trait;
use axum::{
    Extension, Json, Router,
    extract::{Path, RawQuery, State, rejection::JsonRejection},
    http::StatusCode,
    middleware,
    routing::{get, post},
};
use molecule_api::{
    bond::{Category, Registry},
    data_store::{Page, query_integer},
    database::DatabaseError,
    i18n::{TranslateOptions, translate},
    middleware::{
        body::{BodyRejection, JsonBody},
        validation::query_values,
    },
    resource::Error,
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::{CreateVersion, Version, VersionDiff, VersionPage, Versions};

pub const OWNER_RESOLVER: Category<dyn VersionOwnershipResolver> =
    Category::new("versions/ownership-resolvers");

pub struct VersionOwnerContext<'a> {
    pub resource_type: &'a str,
    pub resource_id: &'a str,
    pub user_id: Uuid,
}

#[async_trait]
pub trait VersionOwnershipResolver: Send + Sync {
    async fn allows(&self, parent: VersionOwnerContext<'_>) -> Result<bool, DatabaseError>;
}

/// An application may set this marker after authenticating a version-history administrator.
#[derive(Clone, Copy)]
pub struct TrustedVersionHistoryAdmin(pub Uuid);

type Admin = Option<Extension<TrustedVersionHistoryAdmin>>;

#[derive(Clone)]
pub struct VersionHistoryRoutes {
    store: Arc<Versions>,
    auth: Auth,
    registry: Arc<Registry>,
}

impl VersionHistoryRoutes {
    pub fn new(store: Versions, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store: Arc::new(store),
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route(
                "/{resourceType}/{resourceId}/versions",
                post(create).get(list),
            )
            .route("/{resourceType}/{resourceId}/versions/count", get(count))
            .route(
                "/{resourceType}/{resourceId}/versions/{version}",
                get(by_number),
            )
            .route("/versions/{versionId}", get(by_id))
            .route("/versions/{versionId}/restore", post(restore))
            .route("/versions/{fromVersionId}/diff/{toVersionId}", get(diff))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ))
            .with_state(self.clone())
    }

    async fn allowed(&self, kind: &str, resource: &str, user: Uuid, admin: Admin) -> bool {
        if admin.is_some_and(|Extension(TrustedVersionHistoryAdmin(verified))| verified == user) {
            return true;
        }
        let Some(resolver) = self.registry.get_named(OWNER_RESOLVER, kind) else {
            return false;
        };
        resolver
            .allows(VersionOwnerContext {
                resource_type: kind,
                resource_id: resource,
                user_id: user,
            })
            .await
            .unwrap_or(false)
    }

    async fn require_parent(&self, parent: &Parent, user: Uuid, admin: Admin) -> Result<(), Error> {
        if parent.resource_type.is_empty() || parent.resource_id.is_empty() {
            return Err(self.error(
                StatusCode::BAD_REQUEST,
                "versionHistory.error.missingResource",
                "Resource type and ID are required",
            ));
        }
        if self
            .allowed(&parent.resource_type, &parent.resource_id, user, admin)
            .await
        {
            Ok(())
        } else {
            Err(self.missing())
        }
    }

    fn error(&self, status: StatusCode, key: &'static str, fallback: &'static str) -> Error {
        Error::new(
            status,
            key,
            translate(
                &self.registry,
                key,
                None,
                TranslateOptions {
                    default_value: Some(fallback),
                    ..TranslateOptions::default()
                },
            ),
        )
    }

    fn missing(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "versionHistory.error.notFound",
            "Version not found",
        )
    }

    fn invalid(message: &'static str) -> Error {
        Error::new(
            StatusCode::BAD_REQUEST,
            "versionHistory.error.validationFailed",
            message,
        )
    }

    fn failed(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Parent {
    resource_type: String,
    resource_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NumberPath {
    resource_type: String,
    resource_id: String,
    version: String,
}

#[derive(Serialize)]
struct Count {
    total: u64,
}

async fn create(
    State(app): State<VersionHistoryRoutes>,
    Path(parent): Path<Parent>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<(StatusCode, Json<Version>), Error> {
    app.require_parent(&parent, user, admin).await?;
    let value = body
        .map_err(|error| match error {
            BodyRejection::TooLarge => app.error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "middleware.error.payloadTooLarge",
                "The request is too large.",
            ),
            _ => VersionHistoryRoutes::invalid("snapshot: Invalid input"),
        })?
        .value;
    let Value::Object(mut values) = value else {
        return Err(VersionHistoryRoutes::invalid("snapshot: Invalid input"));
    };
    let snapshot = values
        .remove("snapshot")
        .ok_or_else(|| VersionHistoryRoutes::invalid("snapshot: Invalid input"))?;
    let reason = parse_reason(values.remove("reason"))?;
    let version = app
        .store
        .create_version(CreateVersion {
            resource_type: parent.resource_type,
            resource_id: parent.resource_id,
            snapshot,
            user_id: Some(user),
            reason,
        })
        .await
        .map_err(|_| {
            app.failed(
                "versionHistory.error.createFailed",
                "Failed to create version",
            )
        })?;
    Ok((StatusCode::CREATED, Json(version)))
}

async fn list(
    State(app): State<VersionHistoryRoutes>,
    Path(parent): Path<Parent>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
    RawQuery(query): RawQuery,
) -> Result<Json<VersionPage>, Error> {
    app.require_parent(&parent, user, admin).await?;
    let query = query_values(query.as_deref().unwrap_or_default());
    let first = |key| match query.get(key) {
        Some(Value::Array(values)) => values.first().and_then(Value::as_str),
        value => value.and_then(Value::as_str),
    };
    let page = Page::from_query(
        first("limit"),
        first("offset"),
        NonZeroU32::new(20).unwrap(),
        NonZeroU32::new(500).unwrap(),
    );
    let versions = app
        .store
        .get_versions_for_resource(&parent.resource_type, &parent.resource_id, page)
        .await
        .map_err(|_| app.failed("versionHistory.error.listFailed", "Failed to list versions"))?;
    Ok(Json(versions))
}

async fn count(
    State(app): State<VersionHistoryRoutes>,
    Path(parent): Path<Parent>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
) -> Result<Json<Count>, Error> {
    app.require_parent(&parent, user, admin).await?;
    let total = app
        .store
        .get_version_count(&parent.resource_type, &parent.resource_id)
        .await
        .map_err(|_| {
            app.failed(
                "versionHistory.error.countFailed",
                "Failed to count versions",
            )
        })?;
    Ok(Json(Count { total }))
}

async fn by_number(
    State(app): State<VersionHistoryRoutes>,
    Path(path): Path<NumberPath>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
) -> Result<Json<Version>, Error> {
    let parent = Parent {
        resource_type: path.resource_type,
        resource_id: path.resource_id,
    };
    app.require_parent(&parent, user, admin).await?;
    let number = query_integer(Some(&path.version))
        .filter(|number| *number > 0)
        .ok_or_else(|| {
            app.error(
                StatusCode::BAD_REQUEST,
                "versionHistory.error.invalidVersion",
                "Version number must be a positive integer",
            )
        })?;
    let number = u32::try_from(number)
        .ok()
        .and_then(NonZeroU32::new)
        .ok_or_else(|| app.missing())?;
    let result = app
        .store
        .get_version_by_number(&parent.resource_type, &parent.resource_id, number)
        .await
        .map_err(|_| app.failed("versionHistory.error.readFailed", "Failed to read version"))?
        .ok_or_else(|| app.missing())?;
    Ok(Json(result))
}

async fn by_id(
    State(app): State<VersionHistoryRoutes>,
    Path(id): Path<Uuid>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
) -> Result<Json<Version>, Error> {
    let result = app
        .store
        .get_version_by_id(id)
        .await
        .map_err(|_| app.failed("versionHistory.error.readFailed", "Failed to read version"))?
        .ok_or_else(|| app.missing())?;
    if !app
        .allowed(&result.resource_type, &result.resource_id, user, admin)
        .await
    {
        return Err(app.missing());
    }
    Ok(Json(result))
}

async fn restore(
    State(app): State<VersionHistoryRoutes>,
    Path(id): Path<Uuid>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
    body: Result<Option<Json<Value>>, JsonRejection>,
) -> Result<(StatusCode, Json<Version>), Error> {
    let reason = match body.map_err(|_| VersionHistoryRoutes::invalid("reason: Invalid input"))? {
        None => None,
        Some(Json(Value::Object(mut data))) => parse_reason(data.remove("reason"))?,
        _ => return Err(VersionHistoryRoutes::invalid("reason: Invalid input")),
    };
    let failed = || {
        app.failed(
            "versionHistory.error.restoreFailed",
            "Failed to restore version",
        )
    };
    let target = app
        .store
        .get_version_by_id(id)
        .await
        .map_err(|_| failed())?
        .ok_or_else(|| app.missing())?;
    if !app
        .allowed(&target.resource_type, &target.resource_id, user, admin)
        .await
    {
        return Err(app.missing());
    }
    let new = app
        .store
        .restore_version(id, Some(user), reason)
        .await
        .map_err(|_| failed())?
        .ok_or_else(|| app.missing())?;
    Ok((StatusCode::CREATED, Json(new)))
}

async fn diff(
    State(app): State<VersionHistoryRoutes>,
    Path((from, to)): Path<(Uuid, Uuid)>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
) -> Result<Json<VersionDiff>, Error> {
    let missing = || {
        app.error(
            StatusCode::NOT_FOUND,
            "versionHistory.error.diffNotFound",
            "One or both versions not found, or they belong to different resources",
        )
    };
    let result = app
        .store
        .diff_versions(from, to)
        .await
        .map_err(|_| app.failed("versionHistory.error.diffFailed", "Failed to diff versions"))?
        .ok_or_else(missing)?;
    if !app
        .allowed(
            &result.from.resource_type,
            &result.from.resource_id,
            user,
            admin,
        )
        .await
    {
        return Err(missing());
    }
    Ok(Json(result))
}

fn parse_reason(value: Option<Value>) -> Result<Option<String>, Error> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.encode_utf16().count() <= 2_000 => Ok(Some(value)),
        Some(Value::String(_)) => Err(VersionHistoryRoutes::invalid(
            "reason: Too big: expected string to have <=2000 characters",
        )),
        _ => Err(VersionHistoryRoutes::invalid(
            "reason: Invalid input: expected string",
        )),
    }
}
