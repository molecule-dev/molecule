use std::{net::SocketAddr, num::NonZeroU32, sync::Arc};

use async_trait::async_trait;
use axum::{
    Extension, Json, Router,
    extract::{ConnectInfo, Path, RawQuery, Request, State},
    http::{HeaderValue, StatusCode, header},
    middleware,
    response::Response,
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    middleware::{body::JsonBody, validation::query_values},
    rate_limit::{Throttle, throttle},
    resource::Error,
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use uuid::Uuid;

use crate::{Grant, Link, LinkInput, Paginated, Role, Share, ShareStore, Update};

/// Resolve resource ownership and team memberships using trusted application state.
#[async_trait]
pub trait ShareAccessPolicy: Send + Sync {
    async fn administers(&self, actor: Uuid, resource_type: &str, resource_id: &str) -> bool;

    async fn team_ids(&self, _actor: Uuid) -> Vec<String> {
        Vec::new()
    }
}

#[derive(Clone)]
pub struct ShareRoutes {
    store: ShareStore,
    auth: Auth,
    registry: Arc<Registry>,
    policy: Option<Arc<dyn ShareAccessPolicy>>,
}

impl ShareRoutes {
    pub fn new(store: ShareStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
            policy: None,
        }
    }

    pub fn with_access_policy(mut self, policy: Arc<dyn ShareAccessPolicy>) -> Self {
        self.policy = Some(policy);
        self
    }

    /// Mount the safe default routes. Full ACL and link lists require ownership.
    pub fn router(&self) -> Router {
        let limiter = Throttle::for_resource(self.registry.clone(), |request: &Request| {
            request
                .extensions()
                .get::<ConnectInfo<SocketAddr>>()
                .map_or_else(
                    || "resource:share:resolve-link:ip:unknown".to_owned(),
                    |address| format!("resource:share:resolve-link:ip:{}", address.0.ip()),
                )
        });
        let resolution = get(resolve)
            .route_layer(middleware::from_fn_with_state(limiter, throttle))
            .layer(middleware::map_response(no_store));
        Router::new()
            .route("/resource-shares/{resource_type}/{resource_id}", get(list))
            .route(
                "/resource-shares/{resource_type}/{resource_id}/role",
                get(role),
            )
            .route(
                "/resource-share-links/{resource_type}/{resource_id}",
                get(links),
            )
            .route_layer(middleware::map_response(no_store))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ))
            .route("/resource-share-links/resolve/{slug}", resolution)
            .with_state(self.clone())
    }

    /// Explicitly mount ACL and public link writes. Every operation requires the access policy.
    pub fn management_router(&self) -> Router {
        Router::new()
            .route("/resource-shares", post(grant))
            .route(
                "/resource-shares/{id}",
                axum::routing::patch(update).delete(revoke),
            )
            .route("/resource-share-links", post(create_link))
            .route(
                "/resource-share-links/{id}",
                axum::routing::delete(revoke_link),
            )
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ))
            .with_state(self.clone())
    }

    async fn require_admin(&self, actor: Uuid, resource: (&str, &str)) -> Result<(), Error> {
        if let Some(policy) = &self.policy
            && policy.administers(actor, resource.0, resource.1).await
        {
            return Ok(());
        }
        Err(self.error(
            StatusCode::FORBIDDEN,
            "share.error.forbidden",
            "You are not allowed to manage shares on this resource",
        ))
    }

    fn error(&self, status: StatusCode, key: &'static str, fallback: &'static str) -> Error {
        let message = translate(
            &self.registry,
            key,
            None,
            TranslateOptions {
                default_value: Some(fallback),
                ..TranslateOptions::default()
            },
        );
        Error::new(status, key, message)
    }

    fn failed(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }

    fn missing(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "share.error.notFound",
            "Share not found",
        )
    }

    fn link_missing(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "share.error.linkNotFound",
            "Share link not found",
        )
    }

    fn resource(&self, kind: &str, id: &str) -> Result<(), Error> {
        if kind.is_empty() || id.is_empty() {
            return Err(self.error(
                StatusCode::BAD_REQUEST,
                "share.error.missingResource",
                "Resource type and ID are required",
            ));
        }
        Ok(())
    }
}

async fn list(
    State(app): State<ShareRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path((kind, id)): Path<(String, String)>,
    RawQuery(query): RawQuery,
) -> Result<Json<Paginated<Share>>, Error> {
    app.resource(&kind, &id)?;
    app.require_admin(actor, (&kind, &id)).await?;
    let filters = query_values(query.as_deref().unwrap_or_default());
    let principal = filters
        .get("principalType")
        .and_then(Value::as_str)
        .filter(|value| matches!(*value, "user" | "team" | "public"));
    let first = |name| {
        filters.get(name).and_then(|value| {
            value
                .as_str()
                .or_else(|| value.as_array()?.first()?.as_str())
        })
    };
    let mut page = Page::from_query(
        first("limit"),
        first("offset"),
        NonZeroU32::new(50).expect("positive default"),
        NonZeroU32::new(500).expect("positive maximum"),
    );
    page.offset = page.offset.min(i32::MAX as u32);
    app.store
        .list((&kind, &id), principal, page)
        .await
        .map(Json)
        .map_err(|_| app.failed("share.error.listFailed", "Failed to list shares"))
}

#[derive(Serialize)]
struct RoleResponse {
    role: Option<Role>,
}

async fn role(
    State(app): State<ShareRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path((kind, id)): Path<(String, String)>,
) -> Result<Json<RoleResponse>, Error> {
    app.resource(&kind, &id)?;
    let teams = if let Some(policy) = &app.policy {
        policy.team_ids(actor).await
    } else {
        Vec::new()
    };
    app.store
        .effective_role((&kind, &id), Some(actor), &teams)
        .await
        .map(|role| Json(RoleResponse { role }))
        .map_err(|_| app.failed("share.error.readFailed", "Failed to read effective role"))
}

async fn grant(
    State(app): State<ShareRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Share>), Error> {
    let input: Grant = parse(value)?;
    identifier("resourceType", &input.resource_type)?;
    identifier("resourceId", &input.resource_id)?;
    identifier("principalId", &input.principal_id)?;
    app.require_admin(actor, (&input.resource_type, &input.resource_id))
        .await?;
    let share = app
        .store
        .grant(Some(actor), input)
        .await
        .map_err(|_| app.failed("share.error.grantFailed", "Failed to grant share"))?;
    Ok((StatusCode::CREATED, Json(share)))
}

async fn update(
    State(app): State<ShareRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<Share>, Error> {
    let id = id.parse().map_err(|_| app.missing())?;
    let patch = parse::<Update>(value)?;
    let current = app
        .store
        .share(id)
        .await
        .map_err(|_| app.failed("share.error.updateFailed", "Failed to update share"))?
        .ok_or_else(|| app.missing())?;
    app.require_admin(actor, (&current.resource_type, &current.resource_id))
        .await?;
    app.store
        .update(id, patch)
        .await
        .map_err(|_| app.failed("share.error.updateFailed", "Failed to update share"))?
        .map(Json)
        .ok_or_else(|| app.missing())
}

async fn revoke(
    State(app): State<ShareRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Error> {
    let id = id.parse().map_err(|_| app.missing())?;
    let current = app
        .store
        .share(id)
        .await
        .map_err(|_| app.failed("share.error.revokeFailed", "Failed to revoke share"))?
        .ok_or_else(|| app.missing())?;
    app.require_admin(actor, (&current.resource_type, &current.resource_id))
        .await?;
    app.store
        .revoke_by_id(id)
        .await
        .map_err(|_| app.failed("share.error.revokeFailed", "Failed to revoke share"))?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize)]
struct LinkList {
    data: Vec<Link>,
}

async fn links(
    State(app): State<ShareRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path((kind, id)): Path<(String, String)>,
) -> Result<Json<LinkList>, Error> {
    app.resource(&kind, &id)?;
    app.require_admin(actor, (&kind, &id)).await?;
    app.store
        .links((&kind, &id))
        .await
        .map(|data| Json(LinkList { data }))
        .map_err(|_| app.failed("share.error.linkListFailed", "Failed to list share links"))
}

async fn create_link(
    State(app): State<ShareRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Link>), Error> {
    let input: LinkInput = parse(value)?;
    identifier("resourceType", &input.resource_type)?;
    identifier("resourceId", &input.resource_id)?;
    app.require_admin(actor, (&input.resource_type, &input.resource_id))
        .await?;
    let link = app
        .store
        .create_link(Some(actor), input)
        .await
        .map_err(|_| {
            app.failed(
                "share.error.linkCreateFailed",
                "Failed to create share link",
            )
        })?;
    Ok((StatusCode::CREATED, Json(link)))
}

async fn revoke_link(
    State(app): State<ShareRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Link>, Error> {
    let id = id.parse().map_err(|_| app.link_missing())?;
    let link = app
        .store
        .link(id)
        .await
        .map_err(|_| {
            app.failed(
                "share.error.linkRevokeFailed",
                "Failed to revoke share link",
            )
        })?
        .ok_or_else(|| app.link_missing())?;
    app.require_admin(actor, (&link.resource_type, &link.resource_id))
        .await?;
    app.store
        .revoke_link(id)
        .await
        .map_err(|_| {
            app.failed(
                "share.error.linkRevokeFailed",
                "Failed to revoke share link",
            )
        })?
        .map(Json)
        .ok_or_else(|| app.link_missing())
}

async fn resolve(
    State(app): State<ShareRoutes>,
    Path(slug): Path<String>,
) -> Result<Json<Link>, Error> {
    if !(1..=64).contains(&slug.len()) {
        return Err(app.link_missing());
    }
    app.store
        .resolve(&slug)
        .await
        .map_err(|_| {
            app.failed(
                "share.error.linkResolveFailed",
                "Failed to resolve share link",
            )
        })?
        .map(Json)
        .ok_or_else(|| app.link_missing())
}

async fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn parse<T: DeserializeOwned>(value: Value) -> Result<T, Error> {
    serde_path_to_error::deserialize(value)
        .map_err(|error| invalid(&error.path().to_string(), "Invalid or missing value"))
}

fn identifier(field: &str, value: &str) -> Result<(), Error> {
    (1..=255)
        .contains(&value.encode_utf16().count())
        .then_some(())
        .ok_or_else(|| invalid(field, "Invalid string length"))
}

fn invalid(field: &str, reason: &str) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "share.error.validationFailed",
        format!("{field}: {reason}"),
    )
}
