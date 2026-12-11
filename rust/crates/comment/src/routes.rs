use std::num::NonZeroU32;
use std::sync::Arc;

use axum::extract::{Path, Query, Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{get, post, put};
use axum::{Extension, Json, Router};
use molecule_api::bond::Registry;
use molecule_api::data_store::Page;
use molecule_api::database::{Database, DatabaseError};
use molecule_api::middleware::body::{BodyRejection, JsonBody};
use molecule_api::rate_limit::{Throttle, throttle};
use molecule_api::resource::Error;
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser, authenticate_resource};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::{Author, Comment, CommentError, Comments, Paginated, Target};

/// Authenticated comment writes and policy-scoped reads.
#[derive(Clone)]
pub struct CommentResource {
    auth: Auth,
    store: Arc<Comments>,
    registry: Arc<Registry>,
    scaffold: bool,
    guest_comments: bool,
}

impl CommentResource {
    /// Configure routing with the application database, user auth, and parent access registry.
    pub async fn new(
        database: Arc<dyn Database>,
        auth: Auth,
        registry: Arc<Registry>,
    ) -> Result<Self, DatabaseError> {
        let store = Comments::open(database, registry.clone())
            .await?
            .with_public_profiles();
        Ok(Self {
            auth,
            store: Arc::new(store),
            registry,
            scaffold: false,
            guest_comments: false,
        })
    }

    /// Enable unauthenticated guest comments (requiring `authorName` on POST).
    /// Signed-in callers still post under their authenticated account and ignore `authorName`.
    pub fn with_guest_comments(mut self, allow: bool) -> Self {
        self.guest_comments = allow;
        self
    }

    /// Access the same comment service for trusted application operations.
    pub fn store(&self) -> &Comments {
        &self.store
    }

    /// Match the generated API router's path validation, rate limits, and mutation responses.
    pub fn scaffold_router(&self) -> Router {
        Self {
            scaffold: true,
            ..self.clone()
        }
        .router()
    }

    /// Mount the comment paths beneath the API namespace.
    pub fn router(&self) -> Router {
        let creation = if self.guest_comments {
            post(create)
                .route_layer(middleware::from_fn_with_state(
                    self.rate_limit("resource:comment:create"),
                    throttle,
                ))
                .route_layer(middleware::from_fn_with_state(
                    self.auth.clone(),
                    optional_authenticate_resource,
                ))
        } else {
            post(create)
                .route_layer(middleware::from_fn_with_state(
                    self.rate_limit("resource:comment:create"),
                    throttle,
                ))
                .route_layer(middleware::from_fn_with_state(
                    self.auth.clone(),
                    authenticate_resource,
                ))
        };
        let mut edits = put(update).delete(remove);
        if self.scaffold {
            edits = edits.route_layer(middleware::from_fn_with_state(
                self.rate_limit("resource:comment:mutate"),
                throttle,
            ));
        }
        let edits = edits.route_layer(middleware::from_fn_with_state(
            self.auth.clone(),
            authenticate_resource,
        ));
        Router::new()
            .route(
                "/{resource_type}/{resource_id}/comments",
                get(list).merge(creation),
            )
            .route("/{resource_type}/{resource_id}/comments/count", get(count))
            .route("/comments/{id}", get(read).merge(edits))
            .route("/comments/{id}/replies", get(replies))
            .with_state(self.clone())
    }

    fn rate_limit(&self, scope: &'static str) -> Throttle {
        Throttle::for_resource(self.registry.clone(), |request| {
            request.extensions().get::<ResourceUser>().map_or_else(
                || "ip:unknown".to_owned(),
                |ResourceUser(user)| format!("actor:{user}"),
            )
        })
        .with_prefix(scope)
    }

    fn validate_target(&self, target: &Target) -> Result<(), Error> {
        let resource_type = &target.resource_type;
        let invalid_slug = self.scaffold
            && (resource_type.len() > 64
                || !resource_type
                    .as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_alphabetic)
                || !resource_type
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')));
        if resource_type.is_empty() || target.resource_id.is_empty() || invalid_slug {
            return Err(Error::new(
                StatusCode::BAD_REQUEST,
                "comment.error.missingResource",
                "Resource type and ID are required",
            ));
        }
        Ok(())
    }

    fn mutation_error(
        &self,
        error: CommentError,
        denied: &'static str,
        key: &'static str,
        message: &'static str,
    ) -> Error {
        if self.scaffold && matches!(error, CommentError::Forbidden) {
            return Error::new(StatusCode::FORBIDDEN, "comment.error.forbidden", denied);
        }
        resource_error(error, key, message)
    }
}

#[derive(Deserialize)]
struct Paging {
    limit: Option<String>,
    offset: Option<String>,
    order: Option<String>,
}

impl Paging {
    fn page(&self) -> Page {
        Page::from_query(
            self.limit.as_deref(),
            self.offset.as_deref(),
            NonZeroU32::new(20).expect("fixed default"),
            NonZeroU32::new(500).expect("fixed maximum"),
        )
    }

    fn descending(&self, default: bool) -> bool {
        match self.order.as_deref() {
            Some("asc") => false,
            Some("desc") => true,
            _ => default,
        }
    }
}

fn comment_id(id: &str) -> Result<Uuid, Error> {
    Uuid::parse_str(id).map_err(|_| Error::not_found())
}

fn validation(message: impl Into<std::borrow::Cow<'static, str>>) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "comment.error.validationFailed",
        message,
    )
}

fn validate_body(
    body: Result<JsonBody<Value>, BodyRejection>,
    create: bool,
) -> Result<(String, Option<Uuid>, Option<String>), Error> {
    let body = body
        .map_err(|error| match error {
            BodyRejection::TooLarge => Error::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "middleware.error.payloadTooLarge",
                "The request is too large.",
            ),
            _ => validation(": Invalid input: expected object"),
        })?
        .value;
    let object = body
        .as_object()
        .ok_or_else(|| validation(": Invalid input: expected object"))?;
    let mut failures = Vec::new();
    let text = string_field(object.get("body"), "body", true, 10_000, &mut failures);
    let mut parent = None;
    let mut author_name = None;
    if create {
        if let Some(value) = object.get("parentId") {
            if let Some(id) = value.as_str() {
                parent = Uuid::parse_str(id)
                    .ok()
                    .filter(|uuid| uuid.hyphenated().to_string().eq_ignore_ascii_case(id));
                if parent.is_none() {
                    failures.push("parentId: Invalid UUID".to_owned());
                }
            } else {
                failures.push("parentId: Invalid input: expected string".to_owned());
            }
        }
        author_name = string_field(
            object.get("authorName"),
            "authorName",
            false,
            120,
            &mut failures,
        )
        .map(str::to_owned);
    }
    if !failures.is_empty() {
        return Err(validation(failures.join(", ")));
    }
    Ok((
        text.expect("required validated comment body").to_owned(),
        parent,
        author_name,
    ))
}

fn string_field<'a>(
    value: Option<&'a Value>,
    field: &str,
    required: bool,
    max: usize,
    failures: &mut Vec<String>,
) -> Option<&'a str> {
    let Some(value) = value else {
        if required {
            failures.push(format!(
                "{field}: Invalid input: expected string, received undefined"
            ));
        }
        return None;
    };
    let Some(text) = value.as_str().map(str::trim) else {
        failures.push(format!("{field}: Invalid input: expected string"));
        return None;
    };
    match text.encode_utf16().count() {
        0 => failures.push(format!(
            "{field}: Too small: expected string to have >=1 characters"
        )),
        length if length > max => failures.push(format!(
            "{field}: Too big: expected string to have <={max} characters"
        )),
        _ => {}
    }
    Some(text)
}

fn resource_error(error: CommentError, key: &'static str, message: &'static str) -> Error {
    match error {
        CommentError::InvalidInput => validation("Invalid comment"),
        CommentError::NotFound | CommentError::Forbidden => Error::not_found(),
        CommentError::Database(_) => Error::failed(key, message),
    }
}

async fn viewer(
    auth: &Auth,
    request: Request,
    key: &'static str,
    message: &'static str,
) -> Result<Option<Uuid>, Error> {
    let (parts, _) = request.into_parts();
    match auth.verify_session(&parts.headers, &parts.method).await {
        Ok(session) => Ok(Some(session.user_id)),
        Err(AuthenticationError::Unauthorized) => Ok(None),
        Err(AuthenticationError::Unavailable) => Err(Error::failed(key, message)),
    }
}

async fn optional_authenticate_resource(
    State(auth): State<Auth>,
    mut request: Request,
    next: Next,
) -> Result<Response, Error> {
    match auth
        .verify_session(request.headers(), request.method())
        .await
    {
        Ok(session) => {
            request
                .extensions_mut()
                .insert(ResourceUser(session.user_id));
        }
        Err(AuthenticationError::Unauthorized) => {}
        Err(AuthenticationError::Unavailable) => {
            return Err(Error::failed(
                "comment.error.createFailed",
                "Failed to create comment",
            ));
        }
    }
    Ok(next.run(request).await)
}

async fn create(
    State(resource): State<CommentResource>,
    user: Option<Extension<ResourceUser>>,
    Path(target): Path<Target>,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<(StatusCode, Json<Comment>), Error> {
    if user.is_none() && !resource.guest_comments {
        return Err(Error::new(
            StatusCode::UNAUTHORIZED,
            "resource.error.unauthorized",
            "Unauthorized.",
        ));
    }
    resource.validate_target(&target)?;
    let (body, parent, author_name) = validate_body(body, true)?;
    let author = match user {
        Some(Extension(ResourceUser(id))) => Author::User(id),
        None => {
            let Some(name) = author_name else {
                return Err(validation("authorName: Name is required"));
            };
            Author::Guest(name)
        }
    };
    let comment = resource
        .store
        .create(target, author, body, parent)
        .await
        .map_err(|error| {
            resource_error(
                error,
                "comment.error.createFailed",
                "Failed to create comment",
            )
        })?;
    Ok((StatusCode::CREATED, Json(comment)))
}

async fn list(
    State(resource): State<CommentResource>,
    Path(target): Path<Target>,
    Query(query): Query<Paging>,
    request: Request,
) -> Result<Json<Paginated>, Error> {
    const KEY: &str = "comment.error.listFailed";
    const MESSAGE: &str = "Failed to list comments";
    resource.validate_target(&target)?;
    let viewer = viewer(&resource.auth, request, KEY, MESSAGE).await?;
    resource
        .store
        .list(&target, viewer, query.page(), query.descending(true))
        .await
        .map(Json)
        .map_err(|error| resource_error(error, KEY, MESSAGE))
}

#[derive(Serialize)]
struct Count {
    count: u64,
}

async fn count(
    State(resource): State<CommentResource>,
    Path(target): Path<Target>,
    request: Request,
) -> Result<Json<Count>, Error> {
    const KEY: &str = "comment.error.countFailed";
    const MESSAGE: &str = "Failed to count comments";
    resource.validate_target(&target)?;
    let viewer = viewer(&resource.auth, request, KEY, MESSAGE).await?;
    let count = resource
        .store
        .count(&target, viewer)
        .await
        .map_err(|error| resource_error(error, KEY, MESSAGE))?;
    Ok(Json(Count { count }))
}

async fn read(
    State(resource): State<CommentResource>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<Comment>, Error> {
    const KEY: &str = "comment.error.readFailed";
    const MESSAGE: &str = "Failed to read comment";
    let viewer = viewer(&resource.auth, request, KEY, MESSAGE).await?;
    resource
        .store
        .read(comment_id(&id)?, viewer)
        .await
        .map(Json)
        .map_err(|error| resource_error(error, KEY, MESSAGE))
}

async fn replies(
    State(resource): State<CommentResource>,
    Path(id): Path<String>,
    Query(query): Query<Paging>,
    request: Request,
) -> Result<Json<Paginated>, Error> {
    const KEY: &str = "comment.error.repliesFailed";
    const MESSAGE: &str = "Failed to list replies";
    let viewer = viewer(&resource.auth, request, KEY, MESSAGE).await?;
    resource
        .store
        .replies_visible(
            comment_id(&id)?,
            viewer,
            query.page(),
            query.descending(false),
            resource.scaffold,
        )
        .await
        .map(Json)
        .map_err(|error| resource_error(error, KEY, MESSAGE))
}

async fn update(
    State(resource): State<CommentResource>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<Json<Comment>, Error> {
    let (body, _, _) = validate_body(body, false)?;
    resource
        .store
        .edit_visible(comment_id(&id)?, user, body)
        .await
        .map(Json)
        .map_err(|error| {
            resource.mutation_error(
                error,
                "Only the comment author can edit this comment",
                "comment.error.updateFailed",
                "Failed to update comment",
            )
        })
}

async fn remove(
    State(resource): State<CommentResource>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Error> {
    resource
        .store
        .delete_visible(comment_id(&id)?, user)
        .await
        .map_err(|error| {
            resource.mutation_error(
                error,
                "Only the comment author or resource owner can delete this comment",
                "comment.error.deleteFailed",
                "Failed to delete comment",
            )
        })?;
    Ok(StatusCode::NO_CONTENT)
}
