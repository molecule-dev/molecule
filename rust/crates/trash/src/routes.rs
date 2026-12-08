use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    middleware,
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    middleware::body::{BodyRejection, JsonBody},
    resource::Error,
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::{RESTORE_CALLBACK, Trash, TrashFilter, TrashItem, TrashPage, TrashedItem};

/// A trusted application may set this marker after authorizing a trash administrator.
#[derive(Clone, Copy)]
pub struct TrustedTrashAdmin(pub Uuid);

type Admin = Option<Extension<TrustedTrashAdmin>>;

#[derive(Clone)]
pub struct TrashRoutes {
    store: Arc<Trash>,
    auth: Auth,
    registry: Arc<Registry>,
}

impl TrashRoutes {
    pub fn new(store: Trash, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store: Arc::new(store),
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/{resourceType}/{resourceId}/trash", post(create))
            .route("/trash", get(list))
            .route("/trash/count", get(count))
            .route("/trash/{trashId}", get(read))
            .route("/trash/{trashId}/restore", post(restore))
            .route("/trash/{trashId}/purge", post(purge))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ))
            .with_state(self.clone())
    }

    async fn personally_visible(
        &self,
        id: Uuid,
        user: Uuid,
        admin: Admin,
        failure_key: &'static str,
        failure_text: &'static str,
    ) -> Result<TrashedItem, Error> {
        let item = self
            .store
            .get_trashed_item_by_id(id)
            .await
            .map_err(|_| self.failed(failure_key, failure_text))?
            .ok_or_else(|| self.missing())?;
        if item.user_id == Some(user) || is_admin(user, admin) {
            Ok(item)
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
            "trash.error.notFound",
            "Trashed item not found",
        )
    }

    fn failed(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }
}

fn is_admin(user: Uuid, admin: Admin) -> bool {
    admin.is_some_and(|Extension(TrustedTrashAdmin(verified))| verified == user)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Parent {
    resource_type: String,
    resource_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListQuery {
    resource_type: Option<String>,
    user_id: Option<Uuid>,
    include_inactive: Option<String>,
    limit: Option<String>,
    offset: Option<String>,
}

impl ListQuery {
    fn scope(self, user: Uuid, admin: Admin) -> TrashFilter {
        TrashFilter {
            resource_type: self.resource_type.filter(|kind| !kind.is_empty()),
            user_id: if is_admin(user, admin) {
                self.user_id
            } else {
                Some(user)
            },
            include_inactive: matches!(self.include_inactive.as_deref(), Some("1" | "true")),
        }
    }
}

#[derive(Serialize)]
struct Count {
    total: u64,
}

async fn create(
    State(app): State<TrashRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(parent): Path<Parent>,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<(StatusCode, Json<TrashedItem>), Error> {
    if parent.resource_type.is_empty() || parent.resource_id.is_empty() {
        return Err(app.error(
            StatusCode::BAD_REQUEST,
            "trash.error.missingResource",
            "Resource type and ID are required",
        ));
    }
    let value = body
        .map_err(|error| match error {
            BodyRejection::TooLarge => app.error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "middleware.error.payloadTooLarge",
                "The request is too large.",
            ),
            _ => invalid("snapshot: Invalid input"),
        })?
        .value;
    let Value::Object(mut fields) = value else {
        return Err(invalid("snapshot: Invalid input"));
    };
    let snapshot = fields
        .remove("snapshot")
        .ok_or_else(|| invalid("snapshot: Invalid input"))?;
    let reason = match fields.remove("reason") {
        None | Some(Value::Null) => None,
        Some(Value::String(reason)) if reason.encode_utf16().count() <= 2_000 => Some(reason),
        Some(Value::String(_)) => {
            return Err(invalid(
                "reason: Too big: expected string to have <=2000 characters",
            ));
        }
        _ => return Err(invalid("reason: Invalid input: expected string")),
    };
    let ttl_ms = match fields.remove("ttlMs") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_u64()
                .filter(|ttl| *ttl > 0)
                .ok_or_else(|| invalid("ttlMs: Expected a positive integer"))?,
        ),
    };
    let item = app
        .store
        .trash_item(TrashItem {
            resource_type: parent.resource_type,
            resource_id: parent.resource_id,
            snapshot,
            user_id: Some(user),
            reason,
            ttl_ms,
        })
        .await
        .map_err(|_| app.failed("trash.error.trashFailed", "Failed to trash item"))?;
    Ok((StatusCode::CREATED, Json(item)))
}

async fn list(
    State(app): State<TrashRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
    Query(query): Query<ListQuery>,
) -> Result<Json<TrashPage>, Error> {
    let page = Page::from_query(
        query.limit.as_deref(),
        query.offset.as_deref(),
        NonZeroU32::new(20).unwrap(),
        NonZeroU32::new(500).unwrap(),
    );
    let result = app
        .store
        .list_trashed_items(query.scope(user, admin), page)
        .await
        .map_err(|_| app.failed("trash.error.listFailed", "Failed to list trashed items"))?;
    Ok(Json(result))
}

async fn count(
    State(app): State<TrashRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
    Query(query): Query<ListQuery>,
) -> Result<Json<Count>, Error> {
    let total = app
        .store
        .count_trashed_items(query.scope(user, admin))
        .await
        .map_err(|_| app.failed("trash.error.countFailed", "Failed to count trashed items"))?;
    Ok(Json(Count { total }))
}

async fn read(
    State(app): State<TrashRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
    Path(id): Path<Uuid>,
) -> Result<Json<TrashedItem>, Error> {
    app.personally_visible(
        id,
        user,
        admin,
        "trash.error.readFailed",
        "Failed to read trashed item",
    )
    .await
    .map(Json)
}

async fn restore(
    State(app): State<TrashRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
    Path(id): Path<Uuid>,
) -> Result<Json<TrashedItem>, Error> {
    let item = app
        .personally_visible(
            id,
            user,
            admin,
            "trash.error.restoreFailed",
            "Failed to restore trashed item",
        )
        .await?;
    if !item.is_active() {
        return Err(app.error(
            StatusCode::CONFLICT,
            "trash.error.alreadyResolved",
            "Trashed item has already been restored or purged",
        ));
    }
    let callback = app
        .registry
        .get_named(RESTORE_CALLBACK, &item.resource_type)
        .ok_or_else(|| {
            app.error(
                StatusCode::NOT_IMPLEMENTED,
                "trash.error.noRestoreHandler",
                "No restore handler is registered for this resource type",
            )
        })?;
    let result = app
        .store
        .restore_from_trash(id, Some(user), callback)
        .await
        .map_err(|_| {
            app.failed(
                "trash.error.restoreFailed",
                "Failed to restore trashed item",
            )
        })?
        .ok_or_else(|| app.missing())?;
    Ok(Json(result.trashed_item))
}

async fn purge(
    State(app): State<TrashRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
    Path(id): Path<Uuid>,
) -> Result<Json<TrashedItem>, Error> {
    app.personally_visible(
        id,
        user,
        admin,
        "trash.error.purgeFailed",
        "Failed to purge trashed item",
    )
    .await?;
    let item = app
        .store
        .purge_item(id)
        .await
        .map_err(|_| app.failed("trash.error.purgeFailed", "Failed to purge trashed item"))?
        .ok_or_else(|| app.missing())?;
    Ok(Json(item))
}

fn invalid(message: &'static str) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "trash.error.validationFailed",
        message,
    )
}
