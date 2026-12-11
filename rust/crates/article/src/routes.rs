use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, RawQuery, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::Response,
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
    logger::{Entry, Level, Logger},
    middleware::{
        body::JsonBody,
        validation::{query_values, trim_coercion_whitespace},
    },
    rate_limit::{Throttle, throttle},
    resource::Error,
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser, authenticate_resource};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{
    Article, ArticlePage, ArticlesStore, AuthorChange, ListArticles, MAX_ARTICLES_PAGE, NewArticle,
    StatusFilter, TagCount, UpdateArticle, register_article_resource_access,
};

/// Optional routes made available by the corresponding composed resources.
#[derive(Clone, Copy, Debug, Default)]
pub struct ArticleRoutes {
    pub follows: bool,
    pub reactions: bool,
}

#[derive(Clone)]
pub struct Articles {
    store: ArticlesStore,
    auth: Auth,
    registry: Arc<Registry>,
    options: ArticleRoutes,
    scaffold_defaults: bool,
}

impl Articles {
    pub fn new(
        store: ArticlesStore,
        auth: Auth,
        registry: Arc<Registry>,
        options: ArticleRoutes,
    ) -> Self {
        register_article_resource_access(&registry, false);
        Self {
            store: store.with_default_search(registry.clone()),
            auth,
            registry,
            options,
            scaffold_defaults: false,
        }
    }

    /// Mount the public scaffold's metadata, draft listing, and permalink policies.
    pub fn scaffold_router(&self) -> Router {
        Self {
            scaffold_defaults: true,
            ..self.clone()
        }
        .router()
    }

    pub fn router(&self) -> Router {
        let read_routes = Router::new()
            .route("/articles", get(list))
            .route("/articles/{slug}", get(read))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                optional_viewer,
            ))
            .route("/articles/tags", get(tags));
        let authenticate = middleware::from_fn_with_state(self.auth.clone(), authenticate_resource);
        let writes = Router::new().route("/articles", post(create)).route(
            "/articles/{slug}",
            axum::routing::put(update).delete(remove),
        );
        let mut writes = if self.scaffold_defaults {
            writes
                .route_layer(middleware::from_fn(require_scaffold_user))
                .route_layer(middleware::from_fn_with_state(
                    Throttle::for_resource_scope(
                        self.registry.clone(),
                        "article:write",
                        |request| {
                            request
                                .extensions()
                                .get::<ResourceUser>()
                                .map(|ResourceUser(actor)| *actor)
                        },
                    ),
                    throttle,
                ))
                .route_layer(middleware::from_fn_with_state(
                    self.auth.clone(),
                    resolve_scaffold_user,
                ))
        } else {
            writes.route_layer(authenticate.clone())
        };
        if self.options.follows {
            writes = writes.route(
                "/articles/feed",
                get(feed).route_layer(authenticate.clone()),
            );
        }
        if self.options.reactions {
            writes = writes.route(
                "/articles/{slug}/favorite",
                post(favorite).delete(unfavorite).route_layer(authenticate),
            );
        }
        read_routes.merge(writes).with_state(self.clone())
    }

    fn translated(&self, status: StatusCode, key: &'static str, fallback: &'static str) -> Error {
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

    fn failed(
        &self,
        key: &'static str,
        fallback: &'static str,
        detail: &dyn std::fmt::Display,
    ) -> Error {
        self.registry.logger().emit(Entry {
            level: Level::Error,
            message: fallback,
            fields: &Map::from_iter([
                ("errorKey".to_owned(), Value::String(key.to_owned())),
                ("error".to_owned(), Value::String(detail.to_string())),
            ]),
        });
        self.translated(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }

    fn missing(&self) -> Error {
        self.translated(
            StatusCode::NOT_FOUND,
            "article.error.notFound",
            "Article not found",
        )
    }

    fn author_change<T>(&self, change: AuthorChange<T>) -> Result<T, Error> {
        match change {
            AuthorChange::Changed(value) => Ok(value),
            AuthorChange::NotFound => Err(self.missing()),
            AuthorChange::Forbidden => Err(self.translated(
                StatusCode::FORBIDDEN,
                "article.error.notAuthor",
                "Only the author can change this article",
            )),
        }
    }
}

#[derive(Clone, Copy)]
struct ScaffoldWriteAuthentication(Result<(), AuthenticationError>);

async fn resolve_scaffold_user(
    State(auth): State<Auth>,
    mut request: Request,
    next: Next,
) -> Response {
    let verified = auth
        .verify_resource_session(request.headers(), request.method())
        .await;
    request.extensions_mut().remove::<ResourceUser>();
    let result = verified.map(|session| {
        request
            .extensions_mut()
            .insert(ResourceUser(session.user()));
        request.extensions_mut().insert(session);
    });
    request
        .extensions_mut()
        .insert(ScaffoldWriteAuthentication(result));
    next.run(request).await
}

async fn require_scaffold_user(
    Extension(ScaffoldWriteAuthentication(result)): Extension<ScaffoldWriteAuthentication>,
    request: Request,
    next: Next,
) -> Result<Response, Error> {
    result?;
    Ok(next.run(request).await)
}

async fn optional_viewer(State(auth): State<Auth>, mut request: Request, next: Next) -> Response {
    request.extensions_mut().remove::<ResourceUser>();
    if let Ok(session) = auth
        .verify_session(request.headers(), request.method())
        .await
    {
        request
            .extensions_mut()
            .insert(ResourceUser(session.user_id));
    }
    next.run(request).await
}

async fn create(
    State(app): State<Articles>,
    Extension(ResourceUser(author)): Extension<ResourceUser>,
    JsonBody { mut value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Article>), Error> {
    if app.scaffold_defaults
        && let Some(fields) = value.as_object_mut()
    {
        fields.remove("metadata");
    }
    let input = NewArticle::from_request(&value).map_err(|error| invalid(error.to_string()))?;
    let created = app.store.create(author, input).await.map_err(|error| {
        app.failed(
            "article.error.createFailed",
            "Failed to create article",
            &error,
        )
    })?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn read(
    State(app): State<Articles>,
    Path(slug): Path<String>,
    viewer: Option<Extension<ResourceUser>>,
) -> Result<Json<Article>, Error> {
    let viewer = viewer.map(|Extension(ResourceUser(viewer))| viewer);
    let row = app.store.read(&slug, viewer).await.map_err(|error| {
        app.failed(
            "article.error.readFailed",
            "Failed to load the article",
            &error,
        )
    })?;
    row.map(Json).ok_or_else(|| app.missing())
}

async fn update(
    State(app): State<Articles>,
    Path(slug): Path<String>,
    Extension(ResourceUser(author)): Extension<ResourceUser>,
    JsonBody { mut value, .. }: JsonBody<Value>,
) -> Result<Json<Article>, Error> {
    if app.scaffold_defaults
        && let Some(fields) = value.as_object_mut()
    {
        fields.remove("metadata");
        fields
            .entry("preserveSlug")
            .or_insert_with(|| Value::String("published".into()));
    }
    let input = UpdateArticle::from_request(&value).map_err(|error| invalid(error.to_string()))?;
    let change = app
        .store
        .update(&slug, author, input)
        .await
        .map_err(|error| {
            app.failed(
                "article.error.updateFailed",
                "Failed to update article",
                &error,
            )
        })?;
    app.author_change(change).map(Json)
}

async fn remove(
    State(app): State<Articles>,
    Path(slug): Path<String>,
    Extension(ResourceUser(author)): Extension<ResourceUser>,
) -> Result<StatusCode, Error> {
    let change = app.store.delete(&slug, author).await.map_err(|error| {
        app.failed(
            "article.error.deleteFailed",
            "Failed to delete article",
            &error,
        )
    })?;
    app.author_change(change)?;
    Ok(StatusCode::NO_CONTENT)
}

struct Filters {
    tag: Option<String>,
    author_id: Option<String>,
    author: Option<String>,
    favorited_by: Option<String>,
    q: Option<String>,
    status: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

impl Filters {
    fn from_query(query: Option<&str>) -> Self {
        let fields = query_values(query.unwrap_or_default());
        let text = |name: &str| {
            fields
                .get(name)
                .and_then(Value::as_str)
                .map(trim_coercion_whitespace)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        };
        let number = |name: &str| {
            let field = fields.get(name)?;
            let raw = match field {
                Value::Array(values) => values.first()?.as_str(),
                _ => field.as_str(),
            }?;
            parse_query_int(raw)
        };
        Self {
            tag: text("tag"),
            author_id: text("authorId"),
            author: text("author"),
            favorited_by: text("favoritedBy"),
            q: text("q"),
            status: text("status"),
            limit: number("limit"),
            offset: number("offset"),
        }
    }

    fn page(&self) -> (u32, u32) {
        (
            self.limit
                .unwrap_or(20)
                .clamp(1, i64::from(MAX_ARTICLES_PAGE)) as u32,
            self.offset.unwrap_or(0).clamp(0, u32::MAX.into()) as u32,
        )
    }
}

async fn list(
    State(app): State<Articles>,
    viewer: Option<Extension<ResourceUser>>,
    RawQuery(query): RawQuery,
) -> Result<Json<ArticlePage>, Error> {
    let filters = Filters::from_query(query.as_deref());
    let (limit, offset) = filters.page();
    let status = match filters.status.as_deref() {
        None | Some("published") => StatusFilter::Published,
        Some("draft") => StatusFilter::Draft,
        Some("all") => StatusFilter::All,
        Some(_) => {
            return Err(invalid(
                ": Invalid option: expected one of \"draft\"|\"published\"|\"all\"",
            ));
        }
    };
    let viewer = viewer.map(|Extension(ResourceUser(viewer))| viewer);
    let author_id = filters.author_id.or(filters.author);
    if app.scaffold_defaults && status != StatusFilter::Published {
        let user = viewer.ok_or_else(|| {
            app.translated(
                StatusCode::UNAUTHORIZED,
                "resource.error.unauthorized",
                "Unauthorized.",
            )
        })?;
        if author_id.as_ref().is_some_and(|id| *id != user.to_string()) {
            return Err(app.translated(
                StatusCode::FORBIDDEN,
                "article.error.notAuthor",
                "Only the author can view draft articles",
            ));
        }
    }
    app.store
        .list(ListArticles {
            tag: filters.tag,
            author_id,
            favorited_by: filters.favorited_by,
            q: filters.q,
            status,
            viewer,
            limit,
            offset,
        })
        .await
        .map(Json)
        .map_err(|error| {
            app.failed(
                "article.error.listFailed",
                "Failed to list articles",
                &error,
            )
        })
}

async fn feed(
    State(app): State<Articles>,
    Extension(ResourceUser(viewer)): Extension<ResourceUser>,
    RawQuery(query): RawQuery,
) -> Result<Json<ArticlePage>, Error> {
    let (limit, offset) = Filters::from_query(query.as_deref()).page();
    app.store
        .get_feed(viewer, limit, offset)
        .await
        .map(Json)
        .map_err(|error| {
            app.failed(
                "article.error.feedFailed",
                "Failed to load the feed",
                &error,
            )
        })
}

async fn tags(
    State(app): State<Articles>,
    RawQuery(query): RawQuery,
) -> Result<Json<Vec<TagCount>>, Error> {
    let maximum = if app.scaffold_defaults {
        i64::from(MAX_ARTICLES_PAGE)
    } else {
        u32::MAX.into()
    };
    let limit = Filters::from_query(query.as_deref())
        .limit
        .map(|value| value.clamp(1, maximum) as u32);
    app.store
        .tags(limit)
        .await
        .map(Json)
        .map_err(|error| app.failed("article.error.tagsFailed", "Failed to list tags", &error))
}

async fn favorite(
    State(app): State<Articles>,
    Path(slug): Path<String>,
    Extension(ResourceUser(viewer)): Extension<ResourceUser>,
) -> Result<Json<Article>, Error> {
    set_favorite(&app, &slug, viewer, true).await
}

async fn unfavorite(
    State(app): State<Articles>,
    Path(slug): Path<String>,
    Extension(ResourceUser(viewer)): Extension<ResourceUser>,
) -> Result<Json<Article>, Error> {
    set_favorite(&app, &slug, viewer, false).await
}

async fn set_favorite(
    app: &Articles,
    slug: &str,
    viewer: Uuid,
    enabled: bool,
) -> Result<Json<Article>, Error> {
    let row = app
        .store
        .set_favorite(slug, viewer, enabled)
        .await
        .map_err(|error| {
            app.failed(
                "article.error.favoriteFailed",
                "Failed to update the favorite",
                &error,
            )
        })?;
    row.map(Json).ok_or_else(|| app.missing())
}

fn invalid(error: impl Into<std::borrow::Cow<'static, str>>) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "article.error.validationFailed",
        error,
    )
}

fn parse_query_int(value: &str) -> Option<i64> {
    let value = trim_coercion_whitespace(value);
    let sign = usize::from(value.starts_with(['+', '-']));
    let digits = value.as_bytes()[sign..]
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    if digits == 0 {
        return None;
    }
    let number = &value[..sign + digits];
    if let Ok(integer) = number.parse() {
        return Some(integer);
    }
    let float: f64 = number.parse().ok()?;
    float.is_finite().then_some(float as i64)
}
