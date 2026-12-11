//! Direct message threads with participant-only reads and atomic unread counters.

mod model;
mod store;
mod validation;

use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{Path, RawQuery, Request, State},
    http::{Method, StatusCode, header},
    middleware::{self, Next},
    response::Response,
    routing::{get, patch, post},
};
use chrono::{DateTime, NaiveTime, Utc};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    middleware::{
        body::{BodyRejection, JsonBody},
        validation::{query_values, trim_coercion_whitespace},
    },
    resource::Error,
    timestamp::parse_iso_date_with_rollover,
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use molecule_api_realtime::{Guard, RealtimeError};
use serde::Serialize;
use serde_json::{Map, Value, json};

pub use model::{Attachment, Message, Thread, canonical_participants, thread_room_id};
pub use store::{ConversationError, MessageStore};

#[derive(Clone)]
pub struct MessageRoutes {
    store: MessageStore,
    auth: Auth,
    registry: Arc<Registry>,
}

impl MessageRoutes {
    pub fn new(store: MessageStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/message-threads", get(threads).post(create_thread))
            .route("/message-threads/unread-count", get(unread))
            .route("/message-threads/{thread_id}", get(thread))
            .route(
                "/message-threads/{thread_id}/messages",
                get(messages).post(send_message),
            )
            .route("/message-threads/{thread_id}/read", post(mark_read))
            .route(
                "/message-threads/messages/{message_id}",
                patch(edit_message).delete(delete_message),
            )
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
            .with_state(self.clone())
    }

    /// Authorizes direct-message room subscriptions against the verified session.
    pub fn thread_join_guard(&self) -> Guard {
        let routes = self.clone();
        Arc::new(move |request| {
            let routes = routes.clone();
            Box::pin(async move {
                let Some(thread) = request
                    .room
                    .strip_prefix("thread:")
                    .and_then(|id| id.parse().ok())
                else {
                    return Ok(false);
                };
                let session = match routes
                    .auth
                    .verify_session(&request.headers, &Method::GET)
                    .await
                {
                    Ok(session) => session,
                    Err(AuthenticationError::Unauthorized) => return Ok(false),
                    Err(AuthenticationError::Unavailable) => {
                        return Err(RealtimeError::InvalidInput);
                    }
                };
                match routes.store.thread(thread, session.user_id).await {
                    Ok(_) => Ok(true),
                    Err(ConversationError::ThreadNotFound | ConversationError::NotParticipant) => {
                        Ok(false)
                    }
                    Err(_) => Err(RealtimeError::RoomNotFound),
                }
            })
        })
    }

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

    fn internal(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }

    fn thread_not_found(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "message.error.threadNotFound",
            "Thread not found",
        )
    }

    fn message_not_found(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "message.error.messageNotFound",
            "Message not found",
        )
    }

    fn validation(&self) -> Error {
        self.error(
            StatusCode::BAD_REQUEST,
            "message.error.validationFailed",
            "Invalid message input",
        )
    }

    fn service_error(
        &self,
        error: ConversationError,
        operation: &'static str,
        fallback: &'static str,
    ) -> Error {
        match error {
            ConversationError::ThreadNotFound => self.thread_not_found(),
            ConversationError::NotParticipant => self.error(
                StatusCode::FORBIDDEN,
                "message.error.notParticipant",
                "You are not a participant in this thread",
            ),
            ConversationError::SelfThread => self.error(
                StatusCode::BAD_REQUEST,
                "message.error.selfThread",
                "Cannot create a message thread with yourself",
            ),
            ConversationError::InvalidInput => self.validation(),
            ConversationError::Database(_) => self.internal(operation, fallback),
        }
    }
}

async fn authenticate(
    State(app): State<MessageRoutes>,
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
                "resource.error.unauthorized",
                "Unauthorized.",
            ),
            AuthenticationError::Unavailable => {
                app.internal("resource.error.unknownError", "Something went wrong.")
            }
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    let mut response = next.run(request).await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    Ok(response)
}

fn page(fields: &Map<String, Value>) -> Page {
    let first = |name| {
        fields.get(name).and_then(|value| {
            value
                .as_str()
                .or_else(|| value.as_array()?.first()?.as_str())
        })
    };
    let mut page = Page::from_query(
        first("limit"),
        first("offset"),
        NonZeroU32::new(50).unwrap(),
        NonZeroU32::new(200).unwrap(),
    );
    page.offset = page.offset.min(i32::MAX as u32);
    page
}

fn parse_cursor(text: &str) -> Option<DateTime<Utc>> {
    let text = trim_coercion_whitespace(text);
    let date = DateTime::parse_from_rfc3339(text)
        .map(|time| time.to_utc())
        .ok()
        .or_else(|| {
            parse_iso_date_with_rollover(text)
                .ok()
                .map(|date| date.and_time(NaiveTime::MIN).and_utc())
        })?;
    DateTime::from_timestamp_millis(date.timestamp_millis())
}

#[derive(Serialize)]
struct ThreadPage {
    data: Vec<Thread>,
    limit: NonZeroU32,
    offset: u32,
}

#[derive(Serialize)]
struct MessagePage {
    data: Vec<Message>,
    limit: NonZeroU32,
}

async fn create_thread(
    State(app): State<MessageRoutes>,
    Extension(user): Extension<ResourceUser>,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<(StatusCode, Json<Thread>), Error> {
    let participant = validation::participant(&body.map_err(|_| app.validation())?.value)?;
    let thread = app
        .store
        .get_or_create(user.0, participant)
        .await
        .map_err(|error| {
            app.service_error(
                error,
                "message.error.threadCreateFailed",
                "Failed to create message thread",
            )
        })?;
    Ok((StatusCode::CREATED, Json(thread)))
}

async fn threads(
    State(app): State<MessageRoutes>,
    Extension(user): Extension<ResourceUser>,
    RawQuery(raw): RawQuery,
) -> Result<Json<ThreadPage>, Error> {
    let page = page(&query_values(raw.as_deref().unwrap_or_default()));
    let data =
        app.store.list_threads(user.0, page).await.map_err(|_| {
            app.internal("message.error.listThreadsFailed", "Failed to list threads")
        })?;
    Ok(Json(ThreadPage {
        data,
        limit: page.limit,
        offset: page.offset,
    }))
}

async fn thread(
    State(app): State<MessageRoutes>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Thread>, Error> {
    let id = validation::stored_id(&id).ok_or_else(|| app.thread_not_found())?;
    app.store
        .thread(id, user.0)
        .await
        .map(Json)
        .map_err(|error| {
            app.service_error(
                error,
                "message.error.readThreadFailed",
                "Failed to read thread",
            )
        })
}

async fn messages(
    State(app): State<MessageRoutes>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    RawQuery(raw): RawQuery,
) -> Result<Json<MessagePage>, Error> {
    let id = validation::stored_id(&id).ok_or_else(|| app.thread_not_found())?;
    let filters = query_values(raw.as_deref().unwrap_or_default());
    let cursor = filters
        .get("before")
        .and_then(Value::as_str)
        .filter(|time| !time.is_empty());
    let before = cursor.and_then(parse_cursor);
    if cursor.is_some() && before.is_none() {
        app.store.thread(id, user.0).await.map_err(|error| {
            app.service_error(
                error,
                "message.error.listMessagesFailed",
                "Failed to list messages",
            )
        })?;
        return Err(validation::invalid("Invalid message timestamp"));
    }
    let page = Page {
        offset: 0,
        ..page(&filters)
    };
    let data = app
        .store
        .list_messages(id, user.0, before, page)
        .await
        .map_err(|error| {
            app.service_error(
                error,
                "message.error.listMessagesFailed",
                "Failed to list messages",
            )
        })?;
    Ok(Json(MessagePage {
        data,
        limit: page.limit,
    }))
}

async fn send_message(
    State(app): State<MessageRoutes>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<(StatusCode, Json<Message>), Error> {
    let (body, attachments) = validation::send(&body.map_err(|_| app.validation())?.value)?;
    let id = validation::stored_id(&id).ok_or_else(|| app.thread_not_found())?;
    let message = app
        .store
        .send(id, user.0, body, attachments)
        .await
        .map_err(|error| {
            app.service_error(error, "message.error.sendFailed", "Failed to send message")
        })?;
    Ok((StatusCode::CREATED, Json(message)))
}

async fn mark_read(
    State(app): State<MessageRoutes>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Error> {
    let id = validation::stored_id(&id).ok_or_else(|| app.thread_not_found())?;
    app.store.mark_read(id, user.0).await.map_err(|error| {
        app.service_error(
            error,
            "message.error.markReadFailed",
            "Failed to mark thread as read",
        )
    })?;
    Ok(StatusCode::NO_CONTENT)
}

async fn unread(
    State(app): State<MessageRoutes>,
    Extension(user): Extension<ResourceUser>,
) -> Result<Json<Value>, Error> {
    let unread = app.store.unread(user.0).await.map_err(|_| {
        app.internal(
            "message.error.unreadCountFailed",
            "Failed to get unread count",
        )
    })?;
    Ok(Json(json!({"unreadCount":unread})))
}

async fn edit_message(
    State(app): State<MessageRoutes>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<Json<Message>, Error> {
    let body = validation::edit(&body.map_err(|_| app.validation())?.value)?;
    let id = validation::stored_id(&id).ok_or_else(|| app.message_not_found())?;
    app.store
        .edit(id, user.0, body)
        .await
        .map_err(|error| {
            app.service_error(error, "message.error.editFailed", "Failed to edit message")
        })?
        .map(Json)
        .ok_or_else(|| app.message_not_found())
}

async fn delete_message(
    State(app): State<MessageRoutes>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Error> {
    let id = validation::stored_id(&id).ok_or_else(|| app.message_not_found())?;
    if !app
        .store
        .delete(id, user.0)
        .await
        .map_err(|_| app.internal("message.error.deleteFailed", "Failed to delete message"))?
    {
        return Err(app.message_not_found());
    }
    Ok(StatusCode::NO_CONTENT)
}
