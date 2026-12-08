use std::sync::Arc;

use axum::{
    Extension, Json, Router,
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
    rate_limit::{Limit, Options, RATE_LIMIT, Throttle, throttle},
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
    fallback_limiter: Arc<Registry>,
}

impl ConversationRoutes {
    pub fn new(store: Conversations, auth: Auth, registry: Arc<Registry>) -> Self {
        let fallback = Arc::new(Registry::default());
        fallback.bond(
            RATE_LIMIT,
            Arc::new(Memory::new(Options {
                limit: Limit {
                    max: 20,
                    ..Limit::default()
                },
                ..Options::default()
            })),
        );
        Self {
            store,
            auth,
            registry,
            fallback_limiter: fallback,
        }
    }

    pub fn router(&self) -> Router {
        let registry = if self.registry.get(RATE_LIMIT).is_some() {
            self.registry.clone()
        } else {
            self.fallback_limiter.clone()
        };
        let limiter = Throttle::for_resource(registry, |request: &Request| {
            request.extensions().get::<ResourceUser>().map_or_else(
                || "resource:ai-conversation:chat:unknown".to_owned(),
                |ResourceUser(actor)| format!("resource:ai-conversation:chat:actor:{actor}"),
            )
        });
        let chat =
            post(send_message).route_layer(middleware::from_fn_with_state(limiter, throttle));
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
    let JsonBody { value, .. } = JsonBody::<Value>::from_request(request, &())
        .await
        .map_err(IntoResponse::into_response)?;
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
    let input: SendMessage = serde_json::from_value(value).map_err(|_| {
        Error::new(
            StatusCode::BAD_REQUEST,
            "resource.error.badRequest",
            "Bad request.",
        )
        .into_response()
    })?;
    if input.message.len() > 64 * 1024
        || input.model.as_ref().is_some_and(|model| model.len() > 255)
        || input.attachments.len() > 16
        || input
            .attachments
            .iter()
            .any(|attachment| !attachment.valid())
    {
        return Err(Error::new(
            StatusCode::BAD_REQUEST,
            "resource.error.badRequest",
            "Bad request.",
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContextInput {
    ai_context: Option<Context>,
}

async fn update(
    State(app): State<ConversationRoutes>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    Path(project): Path<String>,
    JsonBody { value, .. }: JsonBody<ContextInput>,
) -> Result<Json<Conversation>, Error> {
    let project = app.project(&project)?;
    let conversation = app
        .store
        .context(owner, project, value.ai_context)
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
