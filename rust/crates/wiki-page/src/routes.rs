use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, Query, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
    middleware::{body::JsonBody, validation::ValidationIssue},
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{Breadcrumb, Create, Filter, Page, Update, WikiError, WikiPages};

#[derive(Clone)]
pub struct WikiRoutes {
    wiki: WikiPages,
    auth: Auth,
    registry: Arc<Registry>,
}

impl WikiRoutes {
    pub fn new(wiki: WikiPages, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            wiki,
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        self.router_at("/pages")
    }

    /// Mount the wiki resource at the host application's page path.
    pub fn router_at(&self, base: &str) -> Router {
        Router::new()
            .route(base, get(list).post(create))
            .route(
                &format!("{base}/by-slug/{{space}}/{{slug}}"),
                get(read_slug),
            )
            .route(&format!("{base}/{{id}}/breadcrumbs"), get(breadcrumbs))
            .route(
                &format!("{base}/{{id}}"),
                get(read).put(update).delete(delete),
            )
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
            .with_state(self.clone())
    }

    fn message(&self, key: &'static str, fallback: &'static str) -> String {
        translate(
            &self.registry,
            key,
            None,
            TranslateOptions {
                default_value: Some(fallback),
                ..TranslateOptions::default()
            },
        )
    }

    fn error(&self, status: StatusCode, key: &'static str, fallback: &'static str) -> Response {
        (status, Json(json!({"error": self.message(key, fallback)}))).into_response()
    }

    fn failure(&self, error: WikiError) -> Response {
        match error {
            WikiError::PageNotFound => {
                self.error(StatusCode::NOT_FOUND, "wiki.pageNotFound", "Page not found")
            }
            WikiError::SpaceNotFound => self.error(
                StatusCode::NOT_FOUND,
                "wiki.spaceNotFound",
                "Space not found",
            ),
            WikiError::InvalidParent => self.error(
                StatusCode::BAD_REQUEST,
                "resource.error.badRequest",
                "Bad request.",
            ),
            WikiError::SlugConflict => self.error(
                StatusCode::CONFLICT,
                "wiki.slugConflict",
                "Page slug already exists",
            ),
            WikiError::Database => self.error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "resource.error.unknownError",
                "Something went wrong.",
            ),
        }
    }

    fn validation(&self, issue: ValidationIssue) -> Response {
        let message = self.message("validation.failed", "Validation failed");
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":message, "errors":[issue]})),
        )
            .into_response()
    }

    async fn readable(&self, id: &str, actor: Uuid) -> Result<Page, Response> {
        let id = id
            .parse()
            .map_err(|_| self.failure(WikiError::PageNotFound))?;
        self.wiki
            .visible_page(id, actor)
            .await
            .map_err(|_| self.failure(WikiError::Database))?
            .ok_or_else(|| self.failure(WikiError::PageNotFound))
    }

    async fn readable_space(&self, id: Uuid, actor: Uuid) -> Result<(), Response> {
        self.wiki
            .accessible_space(id, actor)
            .await
            .map_err(|_| self.failure(WikiError::Database))?
            .map(|_| ())
            .ok_or_else(|| self.failure(WikiError::SpaceNotFound))
    }
}

#[derive(Deserialize)]
struct ListQuery {
    space_id: Option<Uuid>,
    parent_id: Option<String>,
    is_published: Option<String>,
    q: Option<String>,
}

async fn list(
    State(app): State<WikiRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    query: Result<Query<ListQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Vec<Page>>, Response> {
    let Query(query) =
        query.map_err(|_| app.validation(issue("query", "Invalid query", "invalid_type")))?;
    let space = query.space_id.ok_or_else(|| {
        app.error(
            StatusCode::BAD_REQUEST,
            "wiki.spaceIdRequired",
            "space_id is required",
        )
    })?;
    if let Some(q) = query.q.as_deref() {
        length(q, 1, 200, "q").map_err(|issue| app.validation(issue))?;
    }
    let parent = query
        .parent_id
        .map(|id| {
            id.parse()
                .map(Some)
                .map_err(|_| app.validation(issue("parent_id", "Invalid UUID", "invalid_format")))
        })
        .transpose()?;
    app.readable_space(space, actor).await?;
    let filters = Filter {
        parent_id: parent,
        is_published: query.is_published.map(|value| !value.is_empty()),
    };
    app.wiki
        .list(space, filters)
        .await
        .map(Json)
        .map_err(|_| app.failure(WikiError::Database))
}

async fn read(
    State(app): State<WikiRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Page>, Response> {
    app.readable(&id, actor).await.map(Json)
}

async fn read_slug(
    State(app): State<WikiRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path((space, slug)): Path<(String, String)>,
) -> Result<Json<Page>, Response> {
    let id = space
        .parse()
        .map_err(|_| app.failure(WikiError::SpaceNotFound))?;
    app.readable_space(id, actor).await?;
    app.wiki
        .read_slug(id, &slug)
        .await
        .map_err(|_| app.failure(WikiError::Database))?
        .map(Json)
        .ok_or_else(|| app.failure(WikiError::PageNotFound))
}

async fn breadcrumbs(
    State(app): State<WikiRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Vec<Breadcrumb>>, Response> {
    let page = app.readable(&id, actor).await?;
    app.wiki
        .breadcrumbs(page, 10)
        .await
        .map(Json)
        .map_err(|_| app.failure(WikiError::Database))
}

async fn create(
    State(app): State<WikiRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Page>), Response> {
    let input: Create = parse(value).map_err(|issue| app.validation(issue))?;
    validate_fields(Some(&input.title), Some(&input.body), input.slug.as_deref())
        .map_err(|issue| app.validation(issue))?;
    app.wiki
        .create_owned(actor, input)
        .await
        .map(|page| (StatusCode::CREATED, Json(page)))
        .map_err(|error| app.failure(error))
}

async fn update(
    State(app): State<WikiRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<Page>, Response> {
    let id = id
        .parse()
        .map_err(|_| app.failure(WikiError::PageNotFound))?;
    let patch: Update = parse(value).map_err(|issue| app.validation(issue))?;
    validate_fields(
        patch.title.as_deref(),
        patch.body.as_deref(),
        patch.slug.as_deref(),
    )
    .map_err(|issue| app.validation(issue))?;
    app.wiki
        .update_owned(actor, id, patch)
        .await
        .map(Json)
        .map_err(|error| app.failure(error))
}

async fn delete(
    State(app): State<WikiRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Response> {
    let id = id
        .parse()
        .map_err(|_| app.failure(WikiError::PageNotFound))?;
    app.wiki
        .delete_owned(actor, id)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(|error| app.failure(error))
}

async fn authenticate(
    State(app): State<WikiRoutes>,
    mut request: Request,
    next: Next,
) -> Result<Response, Response> {
    let session = app
        .auth
        .verify_session(request.headers(), request.method())
        .await
        .map_err(|error| match error {
            AuthenticationError::Unauthorized => app.error(
                StatusCode::UNAUTHORIZED,
                "resource.error.unauthorized",
                "Unauthorized.",
            ),
            AuthenticationError::Unavailable => app.failure(WikiError::Database),
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    Ok(next.run(request).await)
}

fn validate_fields(
    title: Option<&str>,
    body: Option<&str>,
    slug: Option<&str>,
) -> Result<(), ValidationIssue> {
    if let Some(title) = title {
        length(title, 1, 255, "title")?;
    }
    if let Some(body) = body {
        length(body, 0, 500_000, "body")?;
    }
    if let Some(slug) = slug {
        length(slug, 1, 120, "slug")?;
        let bytes = slug.as_bytes();
        let alphanumeric = |byte: &u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
        if !bytes.first().is_some_and(alphanumeric)
            || !bytes.last().is_some_and(alphanumeric)
            || !bytes.iter().all(|byte| alphanumeric(byte) || *byte == b'-')
        {
            return Err(issue("slug", "Invalid slug", "invalid_format"));
        }
    }
    Ok(())
}

fn length(value: &str, min: usize, max: usize, field: &str) -> Result<(), ValidationIssue> {
    let length = value.encode_utf16().count();
    if length < min {
        return Err(issue(field, "String is too short", "too_small"));
    }
    if length > max {
        return Err(issue(field, "String is too long", "too_big"));
    }
    Ok(())
}

fn parse<T: DeserializeOwned>(value: Value) -> Result<T, ValidationIssue> {
    serde_path_to_error::deserialize(value).map_err(|error| {
        issue(
            &error.path().to_string(),
            "Invalid or missing value",
            "invalid_type",
        )
    })
}

fn issue(field: &str, message: &str, code: &str) -> ValidationIssue {
    ValidationIssue::new(field, message, code)
}
