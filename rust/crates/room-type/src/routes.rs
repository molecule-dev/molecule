use std::sync::Arc;

use axum::{
    Json, Router,
    extract::{Path, RawQuery, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::Response,
    routing::{get, patch, post},
};
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
    middleware::body::JsonBody,
    resource::Error,
};
use molecule_api_auth::{Auth, AuthenticationError, can_manage_resource};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    ROOM_TYPE_ADMIN_PERMISSION, ROOM_TYPE_PERMISSION_RESOURCE, RoomType, RoomTypePage,
    RoomTypeStore,
    input::{CreateInput, ListQuery, UpdateInput},
};

/// These claims must be supplied by trusted application middleware.
#[derive(Clone, Debug, Default)]
pub struct TrustedRoomTypeClaims {
    pub user: Uuid,
    pub is_admin: bool,
    pub role: Option<String>,
    pub roles: Vec<String>,
    pub permissions: Vec<String>,
}

#[derive(Clone)]
pub struct RoomTypeResource {
    auth: Auth,
    store: RoomTypeStore,
    registry: Arc<Registry>,
}

impl RoomTypeResource {
    pub fn new(store: RoomTypeStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            auth,
            store,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        self.router_at("/room-types")
    }

    /// Mount the room-type catalog under an application-selected route prefix.
    pub fn router_at(&self, base: &str) -> Router {
        let prefix = base.trim_end_matches('/');
        let root = if prefix.is_empty() { "/" } else { prefix };
        let item = format!("{prefix}/{{id}}");
        let admin = Router::new()
            .route(root, post(create))
            .route(&item, patch(update).delete(delete))
            .route_layer(middleware::from_fn_with_state(self.clone(), require_admin));
        Router::new()
            .route(root, get(list))
            .route(&item, get(read))
            .merge(admin)
            .with_state(self.clone())
    }

    fn failure(&self, key: &'static str, default: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, default)
    }

    fn missing(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "roomType.error.notFound",
            "Room type not found",
        )
    }

    fn id(&self, id: &str) -> Result<Uuid, Error> {
        id.parse().map_err(|_| self.missing())
    }

    fn error(&self, status: StatusCode, key: &'static str, default: &'static str) -> Error {
        Error::new(
            status,
            key,
            translate(
                &self.registry,
                key,
                None,
                TranslateOptions {
                    default_value: Some(default),
                    ..TranslateOptions::default()
                },
            ),
        )
    }
}

async fn require_admin(
    State(app): State<RoomTypeResource>,
    request: Request,
    next: Next,
) -> Result<Response, Error> {
    let verified = app
        .auth
        .verify_resource_session(request.headers(), request.method())
        .await
        .map_err(|error| match error {
            AuthenticationError::Unauthorized => app.error(
                StatusCode::UNAUTHORIZED,
                "roomType.error.unauthorized",
                "Unauthorized",
            ),
            AuthenticationError::Unavailable => {
                app.failure("resource.error.unknownError", "Something went wrong.")
            }
        })?;
    let user = verified.user();
    let claimed = verified.grants_admin(user, ROOM_TYPE_ADMIN_PERMISSION)
        || request
            .extensions()
            .get::<TrustedRoomTypeClaims>()
            .is_some_and(|claim| {
                claim.user == user
                    && (claim.is_admin
                        || claim.role.as_deref() == Some("admin")
                        || claim.roles.iter().any(|role| role == "admin")
                        || claim.permissions.iter().any(|permission| {
                            matches!(permission.as_str(), "admin" | ROOM_TYPE_ADMIN_PERMISSION)
                        }))
            });
    if !claimed && !can_manage_resource(&app.registry, user, ROOM_TYPE_PERMISSION_RESOURCE).await {
        return Err(app.error(
            StatusCode::FORBIDDEN,
            "roomType.error.forbidden",
            "Admin access required to manage room types",
        ));
    }
    Ok(next.run(request).await)
}

async fn create(
    State(app): State<RoomTypeResource>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<RoomType>), Error> {
    let input = CreateInput::parse(&value).map_err(|invalid| {
        app.error(
            StatusCode::BAD_REQUEST,
            invalid.key,
            "Invalid room-type payload",
        )
    })?;
    let record =
        app.store.create(&input).await.map_err(|_| {
            app.failure("roomType.error.createFailed", "Failed to create room type")
        })?;
    Ok((StatusCode::CREATED, Json(record)))
}

async fn read(
    State(app): State<RoomTypeResource>,
    Path(id): Path<String>,
) -> Result<Json<RoomType>, Error> {
    app.store
        .read(app.id(&id)?)
        .await
        .map_err(|_| app.failure("roomType.error.readFailed", "Failed to read room type"))?
        .map(Json)
        .ok_or_else(|| app.missing())
}

async fn list(
    State(app): State<RoomTypeResource>,
    RawQuery(query): RawQuery,
) -> Result<Json<RoomTypePage>, Error> {
    let query = ListQuery::from_url(query.as_deref().unwrap_or_default());
    app.store
        .list(&query)
        .await
        .map(Json)
        .map_err(|_| app.failure("roomType.error.listFailed", "Failed to list room types"))
}

async fn update(
    State(app): State<RoomTypeResource>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<RoomType>, Error> {
    let input = UpdateInput::parse(&value).map_err(|invalid| {
        app.error(StatusCode::BAD_REQUEST, invalid.key, invalid.update_message)
    })?;
    app.store
        .patch(app.id(&id)?, &input)
        .await
        .map_err(|_| app.failure("roomType.error.updateFailed", "Failed to update room type"))?
        .map(Json)
        .ok_or_else(|| app.missing())
}

async fn delete(
    State(app): State<RoomTypeResource>,
    Path(id): Path<String>,
) -> Result<StatusCode, Error> {
    let removed =
        app.store.delete(app.id(&id)?).await.map_err(|_| {
            app.failure("roomType.error.deleteFailed", "Failed to delete room type")
        })?;
    if !removed {
        return Err(app.missing());
    }
    Ok(StatusCode::NO_CONTENT)
}
