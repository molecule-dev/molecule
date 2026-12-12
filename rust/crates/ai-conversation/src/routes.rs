use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    body::to_bytes,
    extract::{FromRequest, Path, Query, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
    middleware::body::JsonBody,
    rate_limit::{Limit, Options, Throttle, throttle},
    resource::Error,
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use molecule_api_rate_limit::Memory;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    ChatMessage, Context, Conversation, ConversationError, Conversations,
    model::SendMessage,
    stream::{StreamTask, identifiers, track},
};

const PATH: &str = "/projects/{project}/chat";

#[derive(Clone)]
pub struct ConversationRoutes {
    store: Conversations,
    auth: Auth,
    registry: Arc<Registry>,
}

impl ConversationRoutes {
    pub fn new(store: Conversations, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
        }
    }

    /// Build a standalone in-memory rate limiter suitable for bonding under `RATE_LIMIT`.
    pub fn memory_limiter(max_per_minute: u32) -> Arc<Memory> {
        Arc::new(Memory::new(Options {
            limit: Limit {
                max: max_per_minute,
                ..Limit::default()
            },
            ..Options::default()
        }))
    }

    pub fn router(&self) -> Router {
        let limiter = Throttle::for_resource_scope(
            self.registry.clone(),
            "ai-conversation:chat",
            |request: &Request| {
                request
                    .extensions()
                    .get::<ResourceUser>()
                    .map(|ResourceUser(actor)| *actor)
            },
        );
        let chat = post(send_message)
            .route_layer(middleware::from_fn_with_state(limiter, throttle))
            .route_layer(middleware::from_fn_with_state(
                self.clone(),
                authorize_project,
            ));
        Router::new()
            .route(PATH, get(history).delete(clear).merge(chat))
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
            .with_state(self.clone())
    }

    /// Mount optional handlers for reading the full record and updating AI context.
    pub fn context_router(&self) -> Router {
        Router::new()
            .route("/projects/{project}/chat/context", get(read).put(update))
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
            .with_state(self.clone())
    }

    fn project(&self, value: &str) -> Result<Uuid, Error> {
        value.parse().map_err(|_| self.forbidden())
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

    fn forbidden(&self) -> Error {
        self.error(
            StatusCode::FORBIDDEN,
            "conversation.error.forbidden",
            "Access denied",
        )
    }

    fn missing(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "conversation.error.notFound",
            "No conversation found",
        )
    }

    fn failed(&self, error: ConversationError, key: &'static str, fallback: &'static str) -> Error {
        match error {
            ConversationError::Forbidden => self.forbidden(),
            ConversationError::ConversationIdRequired => self.error(
                StatusCode::BAD_REQUEST,
                "conversation.error.idRequired",
                "conversationId is required when the project has more than one conversation",
            ),
            ConversationError::Database => {
                self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
            }
        }
    }
}

async fn send_message(
    State(app): State<ConversationRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    Path(project): Path<String>,
    request: Request,
) -> Result<Response, Response> {
    let project = app.project(&project).map_err(IntoResponse::into_response)?;
    if !app.store.owns(owner, project).await {
        return Err(app.forbidden().into_response());
    }
    let value = parse_optional_json_object(request).await.map_err(|_| {
        app.error(
            StatusCode::BAD_REQUEST,
            "conversation.error.messageRequired",
            "message is required",
        )
        .into_response()
    })?;
    if value
        .get("message")
        .and_then(Value::as_str)
        .is_none_or(str::is_empty)
    {
        return Err(app
            .error(
                StatusCode::BAD_REQUEST,
                "conversation.error.messageRequired",
                "message is required",
            )
            .into_response());
    }
    let mut input: SendMessage = serde_json::from_value(value).map_err(|_| {
        app.error(
            StatusCode::BAD_REQUEST,
            "conversation.error.messageRequired",
            "message is required",
        )
        .into_response()
    })?;
    if input.model.as_deref() == Some("") {
        input.model = None;
    }
    if input.message.len() > 64 * 1024
        || input.model.as_ref().is_some_and(|model| model.len() > 255)
        || input.attachments.len() > 16
        || input
            .attachments
            .iter()
            .any(|attachment| !attachment.valid())
    {
        return Err(app
            .error(
                StatusCode::BAD_REQUEST,
                "conversation.error.messageRequired",
                "message is required",
            )
            .into_response());
    }
    let turn = app
        .store
        .append(owner, project, input.message.clone())
        .await
        .map_err(|error| {
            app.failed(
                error,
                "conversation.error.streamError",
                "Could not start conversation",
            )
            .into_response()
        })?;
    Ok(StreamTask {
        store: app.store,
        registry: app.registry,
        owner,
        project,
        turn,
        input,
    }
    .response())
}

#[derive(Serialize)]
struct History {
    messages: Vec<ChatMessage>,
}

async fn history(
    State(app): State<ConversationRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    Path(project): Path<String>,
) -> Result<Json<History>, Error> {
    let project = app.project(&project)?;
    let current = app.store.read(owner, project).await.map_err(|error| {
        app.failed(
            error,
            "conversation.error.historyFailed",
            "Failed to load conversation history",
        )
    })?;
    Ok(Json(History {
        messages: current.map_or_else(Vec::new, |conversation| conversation.messages),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClearTarget {
    conversation_id: Option<String>,
}

async fn clear(
    State(app): State<ConversationRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    Path(project): Path<String>,
    Query(query): Query<ClearTarget>,
) -> Result<StatusCode, Error> {
    let project = app.project(&project)?;
    let requested = match query.conversation_id.filter(|value| !value.is_empty()) {
        None => None,
        Some(value) => {
            let Ok(id) = value.parse() else {
                return app
                    .store
                    .owns(owner, project)
                    .await
                    .then_some(StatusCode::NO_CONTENT)
                    .ok_or_else(|| app.forbidden());
            };
            Some(id)
        }
    };
    let cleared = app
        .store
        .clear(owner, project, requested)
        .await
        .map_err(|error| {
            app.failed(
                error,
                "conversation.error.clearFailed",
                "Failed to clear conversation",
            )
        })?;
    if let Some(id) = cleared {
        track(
            &app.registry,
            "conversation.cleared",
            identifiers(project, id),
        );
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn read(
    State(app): State<ConversationRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    Path(project): Path<String>,
) -> Result<Json<Conversation>, Error> {
    let project = app.project(&project)?;
    app.store
        .read(owner, project)
        .await
        .map_err(|error| {
            app.failed(
                error,
                "conversation.error.readFailed",
                "Failed to read conversation",
            )
        })?
        .map(Json)
        .ok_or_else(|| app.missing())
}

async fn update(
    State(app): State<ConversationRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    Path(project): Path<String>,
    request: Request,
) -> Result<Json<Conversation>, Error> {
    let project = app.project(&project)?;
    if !app.store.owns(owner, project).await {
        return Err(app.forbidden());
    }
    let body = parse_optional_json_object(request).await.map_err(|_| {
        Error::new(
            StatusCode::BAD_REQUEST,
            "conversation.error.invalidContext",
            "Invalid AI context",
        )
    })?;
    let ai_context = match body.get("aiContext") {
        None => None,
        Some(raw) if raw.is_object() => {
            let parsed: Context = serde_json::from_value(raw.clone()).map_err(|_| {
                Error::new(
                    StatusCode::BAD_REQUEST,
                    "conversation.error.invalidContext",
                    "Invalid AI context",
                )
            })?;
            Some(parsed)
        }
        Some(_) => {
            return Err(Error::new(
                StatusCode::BAD_REQUEST,
                "conversation.error.invalidContext",
                "Invalid AI context",
            ));
        }
    };
    let conversation = app
        .store
        .context(owner, project, ai_context)
        .await
        .map_err(|error| {
            app.failed(
                error,
                "conversation.error.updateFailed",
                "Failed to update conversation",
            )
        })?
        .ok_or_else(|| app.missing())?;
    track(
        &app.registry,
        "conversation.context_updated",
        identifiers(project, conversation.id),
    );
    Ok(Json(conversation))
}

async fn parse_optional_json_object(request: Request) -> Result<Value, ()> {
    if request
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .is_some()
    {
        let (parts, body) = request.into_parts();
        let bytes = to_bytes(body, 1024 * 1024).await.map_err(|_| ())?;
        if bytes.is_empty() {
            return Ok(Value::Object(serde_json::Map::new()));
        }
        let rebuilt = Request::from_parts(parts, axum::body::Body::from(bytes));
        let JsonBody { value, .. } = JsonBody::<Value>::from_request(rebuilt, &())
            .await
            .map_err(|_| ())?;
        return if value.is_object() {
            Ok(value)
        } else {
            Err(())
        };
    }
    let bytes = to_bytes(request.into_body(), 1024 * 1024)
        .await
        .map_err(|_| ())?;
    if bytes.is_empty() {
        return Ok(Value::Object(serde_json::Map::new()));
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| ())?;
    if value.is_object() {
        Ok(value)
    } else {
        Err(())
    }
}

async fn authorize_project(
    State(app): State<ConversationRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    Path(project): Path<String>,
    request: Request,
    next: Next,
) -> Result<Response, Error> {
    let project = app.project(&project)?;
    if !app.store.owns(owner, project).await {
        return Err(app.forbidden());
    }
    Ok(next.run(request).await)
}

async fn authenticate(
    State(app): State<ConversationRoutes>,
    mut request: Request,
    next: Next,
) -> Result<Response, Error> {
    let session = app
        .auth
        .verify_session(request.headers(), request.method())
        .await
        .map_err(|error| match error {
            AuthenticationError::Unauthorized => app.error(
                StatusCode::UNAUTHORIZED,
                "conversation.error.unauthorized",
                "Unauthorized",
            ),
            AuthenticationError::Unavailable => app.error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "resource.error.unknownError",
                "Something went wrong.",
            ),
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    Ok(next.run(request).await)
}
