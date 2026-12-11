use std::{num::NonZeroU32, sync::Arc};

use async_trait::async_trait;
use axum::{
    Extension, Json, Router,
    extract::{Path, Query, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{MethodRouter, get, post, put},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    middleware::{body::JsonBody, validation::ValidationIssue},
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    CreateReply, CreateThread, Forum, ForumReply, ForumThread, Listing, Score, Sort, Status,
    Target, UpdateThread, Vote,
};

/// An application-owned moderator grant. Absence of a policy denies escalation.
#[async_trait]
pub trait ForumModerator: Send + Sync {
    async fn can_moderate(&self, actor: Uuid) -> bool;
}

#[derive(Clone)]
pub struct ForumRoutes {
    forum: Forum,
    auth: Auth,
    registry: Arc<Registry>,
    moderator: Option<Arc<dyn ForumModerator>>,
}

impl ForumRoutes {
    pub fn new(forum: Forum, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            forum,
            auth,
            registry,
            moderator: None,
        }
    }

    pub fn with_moderator(mut self, moderator: Arc<dyn ForumModerator>) -> Self {
        self.moderator = Some(moderator);
        self
    }

    pub fn router(&self) -> Router {
        self.router_at("/threads")
    }

    /// Mount the forum under an application-selected route prefix.
    pub fn router_at(&self, base: &str) -> Router {
        let prefix = base.trim_end_matches('/');
        let root = if prefix.is_empty() { "/" } else { prefix };
        Router::new()
            .route(root, get(list).merge(self.protected(post(create))))
            .route(
                &format!("{prefix}/{{id}}"),
                get(read).merge(self.protected(put(update).delete(delete))),
            )
            .route(
                &format!("{prefix}/{{id}}/replies"),
                get(replies).merge(self.protected(post(reply))),
            )
            .route(
                &format!("{prefix}/{{id}}/vote"),
                self.protected(post(vote_thread)),
            )
            .route(
                &format!("{prefix}/replies/{{id}}"),
                self.protected(axum::routing::delete(delete_reply)),
            )
            .route(
                &format!("{prefix}/replies/{{id}}/vote"),
                self.protected(post(vote_reply)),
            )
            .with_state(self.clone())
    }

    fn protected(&self, methods: MethodRouter<Self>) -> MethodRouter<Self> {
        methods.route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
    }

    async fn moderator(&self, actor: Uuid) -> bool {
        match &self.moderator {
            Some(moderator) => moderator.can_moderate(actor).await,
            None => false,
        }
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

    fn missing(&self, kind: Target) -> Response {
        match kind {
            Target::Thread => {
                self.error(StatusCode::NOT_FOUND, "thread.notFound", "Thread not found")
            }
            Target::Reply => self.error(StatusCode::NOT_FOUND, "reply.notFound", "Reply not found"),
        }
    }

    fn failed(&self) -> Response {
        self.error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "resource.error.unknownError",
            "Something went wrong.",
        )
    }

    fn validation(&self, issue: ValidationIssue) -> Response {
        self.validations(vec![issue])
    }

    fn validations(&self, issues: Vec<ValidationIssue>) -> Response {
        let message = self.message("validation.failed", "Validation failed");
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": message, "errors": issues})),
        )
            .into_response()
    }
}

#[derive(Deserialize)]
struct ListQuery {
    category_id: Option<Uuid>,
    status: Option<Status>,
    #[serde(default)]
    sort: Sort,
    page: Option<u32>,
    limit: Option<u32>,
}

async fn list(
    State(app): State<ForumRoutes>,
    query: Result<Query<ListQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Listing>, Response> {
    let Query(query) =
        query.map_err(|_| app.validation(issue("query", "Invalid query", "invalid_type")))?;
    let page = query.page.unwrap_or(1);
    let limit = query.limit.unwrap_or(25);
    let mut issues = Vec::new();
    if page == 0 {
        issues.push(issue("page", "Page must be positive", "too_small"));
    }
    if limit == 0 {
        issues.push(issue("limit", "Limit must be at least 1", "too_small"));
    } else if limit > 100 {
        issues.push(issue("limit", "Limit must be at most 100", "too_big"));
    }
    if !issues.is_empty() {
        return Err(app.validations(issues));
    }
    let limit = NonZeroU32::new(limit).expect("validated limit >= 1");
    let pagination = Page {
        offset: (page - 1).saturating_mul(limit.get()),
        limit,
    };
    app.forum
        .list(query.category_id, query.status, query.sort, pagination)
        .await
        .map(Json)
        .map_err(|_| app.failed())
}

async fn read(
    State(app): State<ForumRoutes>,
    Path(id): Path<String>,
) -> Result<Json<ForumThread>, Response> {
    let id = id.parse().map_err(|_| app.missing(Target::Thread))?;
    app.forum
        .open_thread(id)
        .await
        .map_err(|_| app.failed())?
        .map(Json)
        .ok_or_else(|| app.missing(Target::Thread))
}

async fn create(
    State(app): State<ForumRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<ForumThread>), Response> {
    let body: CreateThread = parse(value).map_err(|issue| app.validation(issue))?;
    let mut issues = Vec::new();
    if let Err(err) = valid_text(&body.title, 255, "title") {
        issues.push(err);
    }
    if let Err(err) = valid_text(&body.body, 50_000, "body") {
        issues.push(err);
    }
    if !issues.is_empty() {
        return Err(app.validations(issues));
    }
    app.forum
        .create(actor, body)
        .await
        .map(|thread| (StatusCode::CREATED, Json(thread)))
        .map_err(|_| app.failed())
}

async fn update(
    State(app): State<ForumRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<ForumThread>, Response> {
    let id = id.parse().map_err(|_| app.missing(Target::Thread))?;
    let patch: UpdateThread = parse(value).map_err(|issue| app.validation(issue))?;
    let mut issues = Vec::new();
    if let Some(title) = patch.title.as_deref()
        && let Err(err) = valid_text(title, 255, "title")
    {
        issues.push(err);
    }
    if let Some(body) = patch.body.as_deref()
        && let Err(err) = valid_text(body, 50_000, "body")
    {
        issues.push(err);
    }
    if !issues.is_empty() {
        return Err(app.validations(issues));
    }
    app.forum
        .update(id, actor, app.moderator(actor).await, patch)
        .await
        .map_err(|_| app.failed())?
        .map(Json)
        .ok_or_else(|| app.missing(Target::Thread))
}

async fn delete(
    State(app): State<ForumRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Response> {
    let id = id.parse().map_err(|_| app.missing(Target::Thread))?;
    app.forum
        .delete(id, actor, app.moderator(actor).await)
        .await
        .map_err(|_| app.failed())?
        .then_some(StatusCode::NO_CONTENT)
        .ok_or_else(|| app.missing(Target::Thread))
}

async fn replies(
    State(app): State<ForumRoutes>,
    Path(id): Path<String>,
) -> Result<Json<Vec<ForumReply>>, Response> {
    let id = id.parse().map_err(|_| app.missing(Target::Thread))?;
    app.forum
        .thread(id)
        .await
        .map_err(|_| app.failed())?
        .ok_or_else(|| app.missing(Target::Thread))?;
    app.forum
        .replies(id)
        .await
        .map(Json)
        .map_err(|_| app.failed())
}

async fn reply(
    State(app): State<ForumRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<ForumReply>), Response> {
    let unavailable = || {
        app.error(
            StatusCode::BAD_REQUEST,
            "thread.locked",
            "Thread is closed for replies",
        )
    };
    let id = id.parse().map_err(|_| unavailable())?;
    let body: CreateReply = parse(value).map_err(|issue| app.validation(issue))?;
    valid_text(&body.body, 20_000, "body").map_err(|issue| app.validation(issue))?;
    let reply = app
        .forum
        .reply(id, actor, body)
        .await
        .map_err(|_| app.failed())?
        .ok_or_else(unavailable)?;
    Ok((StatusCode::CREATED, Json(reply)))
}

async fn delete_reply(
    State(app): State<ForumRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Response> {
    let id = id.parse().map_err(|_| app.missing(Target::Reply))?;
    app.forum
        .delete_reply(id, actor, app.moderator(actor).await)
        .await
        .map_err(|_| app.failed())?
        .then_some(StatusCode::NO_CONTENT)
        .ok_or_else(|| app.missing(Target::Reply))
}

async fn vote_thread(
    State(app): State<ForumRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<Score>, Response> {
    vote(&app, actor, &id, Target::Thread, value).await
}

async fn vote_reply(
    State(app): State<ForumRoutes>,
    Extension(ResourceUser(actor)): Extension<ResourceUser>,
    Path(id): Path<String>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<Score>, Response> {
    vote(&app, actor, &id, Target::Reply, value).await
}

#[derive(Deserialize)]
struct VoteInput {
    value: Vote,
}

async fn vote(
    app: &ForumRoutes,
    actor: Uuid,
    id: &str,
    target: Target,
    value: Value,
) -> Result<Json<Score>, Response> {
    let id = id.parse().map_err(|_| app.missing(target))?;
    let input: VoteInput = parse(value).map_err(|issue| app.validation(issue))?;
    app.forum
        .vote(actor, target, id, input.value)
        .await
        .map_err(|_| app.failed())?
        .map(Json)
        .ok_or_else(|| app.missing(target))
}

async fn authenticate(
    State(app): State<ForumRoutes>,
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
            AuthenticationError::Unavailable => app.failed(),
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    Ok(next.run(request).await)
}

fn valid_text(value: &str, limit: usize, field: &str) -> Result<(), ValidationIssue> {
    if value.is_empty() {
        return Err(issue(field, "String is too short", "too_small"));
    }
    if value.encode_utf16().count() > limit {
        return Err(issue(field, "String is too long", "too_big"));
    }
    Ok(())
}

fn parse<T: DeserializeOwned>(value: Value) -> Result<T, ValidationIssue> {
    serde_path_to_error::deserialize(value).map_err(|error| {
        let raw_path = error.path().to_string();
        let field = if raw_path == "." {
            let inner = error.inner().to_string();
            inner
                .strip_prefix("missing field `")
                .and_then(|rest| rest.split('`').next())
                .map(str::to_owned)
                .unwrap_or(raw_path)
        } else {
            raw_path
        };
        issue(&field, "Invalid or missing value", "invalid_type")
    })
}

fn issue(field: &str, message: &str, code: &str) -> ValidationIssue {
    ValidationIssue::new(field, message, code)
}
