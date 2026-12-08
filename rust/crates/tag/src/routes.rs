use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, Query, RawQuery, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
};
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
    middleware::{
        body::JsonBody,
        validation::{coerce_number, query_values},
    },
    resource::Error,
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource, can_manage_resource};
use molecule_api_utilities::slug::slugify;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    OWNERSHIP, TagStore,
    store::{Record, slug_options},
};

#[derive(Clone, Debug, Default)]
pub struct TrustedTagClaims {
    pub user: Uuid,
    pub is_admin: bool,
    pub role: Option<String>,
    pub roles: Vec<String>,
    pub permissions: Vec<String>,
}

pub struct TagResource {
    auth: Auth,
    app: App,
}

#[derive(Clone)]
struct App {
    tags: TagStore,
    registry: Arc<Registry>,
}

impl TagResource {
    pub fn new(tags: TagStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            auth,
            app: App { tags, registry },
        }
    }

    pub fn router(&self) -> Router {
        let admin = Router::new()
            .route("/tags", post(create))
            .route("/tags/{id}", patch(update).delete(remove))
            .route_layer(middleware::from_fn_with_state(
                self.app.clone(),
                require_admin,
            ))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ));
        let associations = Router::new()
            .route("/{resource_type}/{resource_id}/tags", post(add_tag))
            .route(
                "/{resource_type}/{resource_id}/tags/{tag_id}",
                delete(remove_tag),
            )
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ));
        Router::new()
            .route("/tags", get(list))
            .route("/tags/popular", get(popular))
            .route("/tags/{id}", get(read))
            .route("/tags/{slug}/resources", get(by_slug))
            .merge(admin)
            .merge(associations)
            .with_state(self.app.clone())
    }
}

impl App {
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

    fn failed(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }

    fn missing(&self) -> Error {
        self.error(StatusCode::NOT_FOUND, "tag.error.notFound", "Tag not found")
    }

    fn invalid_name(&self) -> Error {
        self.error(
            StatusCode::BAD_REQUEST,
            "tag.error.invalidName",
            "Tag name is invalid",
        )
    }

    fn id(&self, raw: &str) -> Result<Uuid, Error> {
        raw.parse().map_err(|_| self.missing())
    }

    async fn authorize_parent(
        &self,
        resource_type: &str,
        resource: &str,
        user: Uuid,
    ) -> Result<Uuid, Error> {
        let resource = self.id(resource)?;
        let resolver = self
            .registry
            .get_named(OWNERSHIP, resource_type)
            .ok_or_else(|| self.missing())?;
        if resource_type.chars().count() > 50 || !resolver.can_write(resource, user).await {
            return Err(self.missing());
        }
        Ok(resource)
    }
}

async fn require_admin(
    State(app): State<App>,
    request: Request,
    next: Next,
) -> Result<Response, Error> {
    let user = request
        .extensions()
        .get::<ResourceUser>()
        .ok_or_else(Error::unauthorized)?
        .0;
    let claimed = request
        .extensions()
        .get::<TrustedTagClaims>()
        .is_some_and(|claims| {
            claims.user == user
                && (claims.is_admin
                    || claims.role.as_deref() == Some("admin")
                    || claims.roles.iter().any(|role| role == "admin")
                    || claims
                        .permissions
                        .iter()
                        .any(|value| matches!(value.as_str(), "admin" | "tag:manage")))
        });
    let granted = claimed || can_manage_resource(&app.registry, user, "tag").await;
    if !granted {
        return Err(app.error(
            StatusCode::FORBIDDEN,
            "tag.error.forbidden",
            "Admin access required to manage tags",
        ));
    }
    Ok(next.run(request).await)
}

async fn create(
    State(app): State<App>,
    JsonBody { value: body, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Record>), Error> {
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    if name.is_empty() {
        return Err(app.error(
            StatusCode::BAD_REQUEST,
            "tag.error.nameRequired",
            "Tag name is required",
        ));
    }
    if name.chars().count() > 100 || slugify(name, &slug_options()).is_empty() {
        return Err(app.invalid_name());
    }
    let color = optional_text(&app, &body, "color", 7)?.flatten();
    let description = optional_text(&app, &body, "description", usize::MAX)?.flatten();
    let tag = app
        .tags
        .create(name, color, description)
        .await
        .map_err(|_| app.failed("tag.error.createFailed", "Failed to create tag"))?;
    Ok((StatusCode::CREATED, Json(tag)))
}

async fn update(
    State(app): State<App>,
    Path(id): Path<String>,
    JsonBody { value: body, .. }: JsonBody<Value>,
) -> Result<Json<Record>, Error> {
    let id = app.id(&id)?;
    let name = optional_text(&app, &body, "name", 100)?.flatten();
    if name.is_some_and(|name| name.trim().is_empty())
        || body.get("name").is_some_and(Value::is_null)
    {
        return Err(app.invalid_name());
    }
    let color = optional_text(&app, &body, "color", 7)?;
    let description = optional_text(&app, &body, "description", usize::MAX)?;
    let tag = app
        .tags
        .update(id, name, color, description)
        .await
        .map_err(|_| app.failed("tag.error.updateFailed", "Failed to update tag"))?
        .ok_or_else(|| app.missing())?;
    Ok(Json(tag))
}

async fn list(State(app): State<App>) -> Result<Json<Vec<Record>>, Error> {
    app.tags
        .list()
        .await
        .map(Json)
        .map_err(|_| app.failed("tag.error.listFailed", "Failed to list tags"))
}

async fn read(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Record>, Error> {
    let id = app.id(&id)?;
    let tag = app
        .tags
        .read(id)
        .await
        .map_err(|_| app.failed("tag.error.readFailed", "Failed to read tag"))?
        .ok_or_else(|| app.missing())?;
    Ok(Json(tag))
}

async fn remove(State(app): State<App>, Path(id): Path<String>) -> Result<StatusCode, Error> {
    let id = app.id(&id)?;
    if !app
        .tags
        .delete(id)
        .await
        .map_err(|_| app.failed("tag.error.deleteFailed", "Failed to delete tag"))?
    {
        return Err(app.missing());
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn popular(
    State(app): State<App>,
    RawQuery(raw): RawQuery,
) -> Result<Json<Vec<Record>>, Error> {
    let query = query_values(raw.as_deref().unwrap_or_default());
    let supplied = query.get("limit").map_or(20.0, coerce_number);
    let limit = if supplied.is_nan() || supplied == 0.0 {
        20.0
    } else {
        supplied.clamp(1.0, 100.0)
    };
    if limit.fract() != 0.0 {
        return Err(app.failed("tag.error.popularFailed", "Failed to fetch popular tags"));
    }
    app.tags
        .popular(limit as i64)
        .await
        .map(Json)
        .map_err(|_| app.failed("tag.error.popularFailed", "Failed to fetch popular tags"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResourceQuery {
    resource_type: Option<String>,
}

async fn by_slug(
    State(app): State<App>,
    Path(slug): Path<String>,
    Query(query): Query<ResourceQuery>,
) -> Result<Json<Value>, Error> {
    let (tag, resources) = app
        .tags
        .for_slug(
            &slug,
            query
                .resource_type
                .as_deref()
                .filter(|kind| !kind.is_empty()),
        )
        .await
        .map_err(|_| {
            app.failed(
                "tag.error.getBySlugFailed",
                "Failed to get resources by tag",
            )
        })?
        .ok_or_else(|| app.missing())?;
    Ok(Json(json!({"tag":tag,"resources":resources})))
}

async fn add_tag(
    State(app): State<App>,
    Path((resource_type, resource)): Path<(String, String)>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    JsonBody { value: body, .. }: JsonBody<Value>,
) -> Result<Response, Error> {
    let resource = app
        .authorize_parent(&resource_type, &resource, user)
        .await?;
    let tag = body
        .get("tagId")
        .and_then(Value::as_str)
        .filter(|tag| !tag.is_empty())
        .ok_or_else(|| {
            app.error(
                StatusCode::BAD_REQUEST,
                "tag.error.tagIdRequired",
                "tagId is required",
            )
        })?;
    let tag = app.id(tag)?;
    let (association, created) = app
        .tags
        .add(tag, &resource_type, resource)
        .await
        .map_err(|_| app.failed("tag.error.addFailed", "Failed to add tag to resource"))?
        .ok_or_else(|| app.missing())?;
    Ok((
        if created {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        Json(association),
    )
        .into_response())
}

async fn remove_tag(
    State(app): State<App>,
    Path((resource_type, resource, tag)): Path<(String, String, String)>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
) -> Result<StatusCode, Error> {
    let resource = app
        .authorize_parent(&resource_type, &resource, user)
        .await?;
    let tag = app.id(&tag)?;
    if !app
        .tags
        .remove(tag, &resource_type, resource)
        .await
        .map_err(|_| {
            app.failed(
                "tag.error.removeFailed",
                "Failed to remove tag from resource",
            )
        })?
    {
        return Err(app.error(
            StatusCode::NOT_FOUND,
            "tag.error.associationNotFound",
            "Tag association not found",
        ));
    }
    Ok(StatusCode::NO_CONTENT)
}

fn optional_text<'a>(
    app: &App,
    body: &'a Value,
    key: &str,
    max: usize,
) -> Result<Option<Option<&'a str>>, Error> {
    match body.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(value)) if value.chars().count() <= max => Ok(Some(Some(value))),
        Some(_) => Err(app.error(
            StatusCode::BAD_REQUEST,
            "tag.error.invalidName",
            "Tag input is invalid",
        )),
    }
}
