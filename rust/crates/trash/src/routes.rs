use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{Path, RawQuery, State},
    http::StatusCode,
    middleware::{self, Next},
    response::Response,
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    middleware::{
        body::{BodyRejection, JsonBody},
        validation::query_values,
    },
    resource::Error,
};
use molecule_api_auth::{Auth, ResourceUser, VerifiedResourceClaims, authenticate_resource};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{RESTORE_CALLBACK, Trash, TrashFilter, TrashItem, TrashPage, TrashedItem};

/// A trusted application may set this marker after authorizing a trash administrator.
#[derive(Clone, Copy)]
pub struct TrustedTrashAdmin(pub Uuid);

pub const TRASH_PERMISSION_ACTION: &str = "manage";
pub const TRASH_PERMISSION_RESOURCE: &str = "trash";
pub const TRASH_ADMIN_PERMISSION: &str = "trash:manage";

type Admin = Option<Extension<TrustedTrashAdmin>>;

#[derive(Clone)]
pub struct TrashRoutes {
    store: Arc<Trash>,
    auth: Auth,
    registry: Arc<Registry>,
    session_admin: bool,
}

impl TrashRoutes {
    pub fn new(store: Trash, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store: Arc::new(store),
            auth,
            registry,
            session_admin: false,
        }
    }

    /// Allow signed session admin claims on a dedicated trash router.
    pub fn with_session_admin(mut self) -> Self {
        self.session_admin = true;
        self
    }

    pub fn router(&self) -> Router {
        let router = Router::new()
            .route("/{resourceType}/{resourceId}/trash", post(create))
            .route("/trash", get(list))
            .route("/trash/count", get(count))
            .route("/trash/{trashId}", get(read))
            .route("/trash/{trashId}/restore", post(restore))
            .route("/trash/{trashId}/purge", post(purge));
        let router = if self.session_admin {
            router.route_layer(middleware::from_fn(session_admin))
        } else {
            router
        };
        router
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

/// Check administrative claims only for the authenticated actor that owns the session.
pub fn is_trash_admin(user: Uuid, claims: &VerifiedResourceClaims) -> bool {
    claims.grants_admin(user, TRASH_ADMIN_PERMISSION)
}

async fn session_admin(
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Extension(claims): Extension<VerifiedResourceClaims>,
    mut request: axum::extract::Request,
    next: Next,
) -> Response {
    if is_trash_admin(user, &claims) {
        request.extensions_mut().insert(TrustedTrashAdmin(user));
    }
    next.run(request).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Parent {
    resource_type: String,
    resource_id: String,
}

fn scope(query: &Map<String, Value>, user: Uuid, admin: Admin) -> Result<TrashFilter, uuid::Error> {
    let field = |key| {
        query
            .get(key)
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
    };
    Ok(TrashFilter {
        resource_type: field("resourceType").map(str::to_owned),
        user_id: if is_admin(user, admin) {
            field("userId").map(str::parse::<Uuid>).transpose()?
        } else {
            Some(user)
        },
        include_inactive: matches!(field("includeInactive"), Some("1" | "true")),
    })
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
    let item = app
        .store
        .trash_item(parse_item(value, parent, user)?)
        .await
        .map_err(|_| app.failed("trash.error.trashFailed", "Failed to trash item"))?;
    Ok((StatusCode::CREATED, Json(item)))
}

fn parse_item(value: Value, parent: Parent, user: Uuid) -> Result<TrashItem, Error> {
    let Value::Object(mut fields) = value else {
        return Err(invalid(format!(
            ": Invalid input: expected object, received {}",
            json_kind(&value)
        )));
    };
    let mut issues = Vec::new();
    let snapshot = fields.remove("snapshot");
    if snapshot.is_none() {
        issues.push("snapshot: Invalid input".to_owned());
    }
    let reason = match fields.remove("reason") {
        None | Some(Value::Null) => None,
        Some(Value::String(reason)) if reason.encode_utf16().count() <= 2_000 => Some(reason),
        Some(Value::String(_)) => {
            issues.push("reason: Too big: expected string to have <=2000 characters".to_owned());
            None
        }
        Some(reason) => {
            issues.push(format!(
                "reason: Invalid input: expected string, received {}",
                json_kind(&reason)
            ));
            None
        }
    };
    let ttl_ms = retention(fields.get("ttlMs"), &mut issues);
    if !issues.is_empty() {
        return Err(invalid(issues.join(", ")));
    }
    Ok(TrashItem {
        resource_type: parent.resource_type,
        resource_id: parent.resource_id,
        snapshot: snapshot.expect("missing snapshot recorded as a validation issue"),
        user_id: Some(user),
        reason,
        ttl_ms,
    })
}

fn retention(value: Option<&Value>, issues: &mut Vec<String>) -> Option<u64> {
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    let value = value.filter(|value| !value.is_null())?;
    let Some(ttl) = value.as_f64() else {
        issues.push(format!(
            "ttlMs: Invalid input: expected number, received {}",
            json_kind(value)
        ));
        return None;
    };
    if ttl.fract() != 0.0 {
        issues.push("ttlMs: Invalid input: expected int, received number".to_owned());
        return None;
    }
    if ttl > MAX_SAFE_INTEGER {
        issues.push("ttlMs: Too big: expected int to be <=9007199254740991".to_owned());
        return None;
    }
    if ttl < -MAX_SAFE_INTEGER {
        issues.push("ttlMs: Too small: expected int to be >=-9007199254740991".to_owned());
    }
    if ttl <= 0.0 {
        issues.push("ttlMs: Too small: expected number to be >0".to_owned());
        return None;
    }
    Some(ttl as u64)
}

fn json_kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

async fn list(
    State(app): State<TrashRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
    RawQuery(query): RawQuery,
) -> Result<Json<TrashPage>, Error> {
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
    let failure = || app.failed("trash.error.listFailed", "Failed to list trashed items");
    let scoped = scope(&query, user, admin).map_err(|_| failure())?;
    let result = app
        .store
        .list_trashed_items(scoped, page)
        .await
        .map_err(|_| failure())?;
    Ok(Json(result))
}

async fn count(
    State(app): State<TrashRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
    RawQuery(query): RawQuery,
) -> Result<Json<Count>, Error> {
    let query = query_values(query.as_deref().unwrap_or_default());
    let failure = || app.failed("trash.error.countFailed", "Failed to count trashed items");
    let scoped = scope(&query, user, admin).map_err(|_| failure())?;
    let total = app
        .store
        .count_trashed_items(scoped)
        .await
        .map_err(|_| failure())?;
    Ok(Json(Count { total }))
}

async fn read(
    State(app): State<TrashRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
    Path(id): Path<String>,
) -> Result<Json<TrashedItem>, Error> {
    let id: Uuid = id.parse().map_err(|_| app.missing())?;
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
    Path(id): Path<String>,
) -> Result<Json<TrashedItem>, Error> {
    let id: Uuid = id.parse().map_err(|_| app.missing())?;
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
        .ok_or_else(|| {
            app.error(
                StatusCode::CONFLICT,
                "trash.error.alreadyResolved",
                "Trashed item has already been restored or purged",
            )
        })?;
    Ok(Json(result.trashed_item))
}

async fn purge(
    State(app): State<TrashRoutes>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    admin: Admin,
    Path(id): Path<String>,
) -> Result<Json<TrashedItem>, Error> {
    let id: Uuid = id.parse().map_err(|_| app.missing())?;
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

fn invalid(message: impl Into<String>) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "trash.error.validationFailed",
        message.into(),
    )
}
