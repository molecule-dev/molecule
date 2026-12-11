use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, RawQuery, Request, State},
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
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{Breadcrumb, Create, Page, Update, WikiError, WikiPages, validation};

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

    fn mutation_error(
        &self,
        status: StatusCode,
        key: &'static str,
        fallback: &'static str,
    ) -> Response {
        (
            status,
            Json(json!({"error": self.message(key, fallback), "errorKey": key})),
        )
            .into_response()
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
            WikiError::InvalidParent => self.mutation_error(
                StatusCode::BAD_REQUEST,
                "resource.error.invalidPageParent",
                "Invalid wiki page parent",
            ),
            WikiError::SlugConflict => self.mutation_error(
                StatusCode::CONFLICT,
                "resource.error.pageSlugConflict",
                "A page already uses this slug",
            ),
            WikiError::Database => self.error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "resource.error.unknownError",
                "Something went wrong.",
            ),
        }
    }

    fn validation(&self, issues: Vec<ValidationIssue>) -> Response {
        let message = self.message("validation.failed", "Validation failed");
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":message, "errors":issues})),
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

async fn list(
    State(app): State<WikiRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    RawQuery(query): RawQuery,
) -> Result<Json<Vec<Page>>, Response> {
    let (space, filters) = validation::list(query.as_deref().unwrap_or_default())
        .map_err(|issues| app.validation(issues))?;
    let space = space.ok_or_else(|| {
        app.error(
            StatusCode::BAD_REQUEST,
            "wiki.spaceIdRequired",
            "space_id is required",
        )
    })?;
    app.readable_space(space, actor).await?;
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
    let input: Create = validation::body(value, true).map_err(|issues| app.validation(issues))?;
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
    let patch: Update = validation::body(value, false).map_err(|issues| app.validation(issues))?;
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
