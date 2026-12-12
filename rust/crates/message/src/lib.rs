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
use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    logger::{Entry, Level, Logger},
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
pub use store::{ConversationError, MESSAGE_READ, MESSAGE_SENT, MessageStore};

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

    fn internal(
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

    fn message_not_editable(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "message.error.messageNotFound",
            "Message not found or not editable",
        )
    }

    fn body_error(&self, rejection: BodyRejection) -> Error {
        match rejection {
            BodyRejection::TooLarge => self.error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "middleware.error.payloadTooLarge",
                "The request is too large.",
            ),
            BodyRejection::UnsupportedMediaType => self.error(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "middleware.error.unsupportedMediaType",
                "Unsupported media type.",
            ),
            _ => self.validation(),
        }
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
                "Cannot start a thread with yourself",
            ),
            ConversationError::InvalidInput => self.validation(),
            ConversationError::Database(db_err) => self.internal(operation, fallback, &db_err),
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
            AuthenticationError::Unavailable => app.internal(
                "resource.error.unknownError",
                "Something went wrong.",
                &"authentication backend unavailable",
            ),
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
    if text.is_empty() {
        return None;
    }
    let normalized = normalize_cursor_text(text);
    let candidate = normalized.as_deref().unwrap_or(text);
    let date = DateTime::parse_from_rfc3339(candidate)
        .map(|time| time.to_utc())
        .ok()
        .or_else(|| {
            DateTime::parse_from_rfc2822(text)
                .map(|time| time.to_utc())
                .ok()
        })
        .or_else(|| {
            let expanded = match candidate.len() {
                4 if candidate.bytes().all(|b| b.is_ascii_digit()) => {
                    Some(format!("{candidate}-01-01"))
                }
                7 if candidate.as_bytes()[4] == b'-' => Some(format!("{candidate}-01")),
                _ => None,
            };
            NaiveDate::parse_from_str(expanded.as_deref().unwrap_or(candidate), "%Y-%m-%d")
                .ok()
                .map(|date| date.and_time(NaiveTime::MIN).and_utc())
        })
        .or_else(|| {
            parse_iso_date_with_rollover(candidate)
                .ok()
                .map(|date| date.and_time(NaiveTime::MIN).and_utc())
        })
        .or_else(|| {
            candidate
                .parse::<NaiveDateTime>()
                .ok()
                .and_then(|local| Local.from_local_datetime(&local).earliest())
                .map(|time| time.to_utc())
        })?;
    DateTime::from_timestamp_millis(date.timestamp_millis())
}

fn normalize_cursor_text(input: &str) -> Option<String> {
    let mut normalized = if let Some((date, time)) = input.split_once(' ')
        && date.len() == 10
        && date.as_bytes().get(4) == Some(&b'-')
        && date.as_bytes().get(7) == Some(&b'-')
    {
        format!("{date}T{time}")
    } else {
        input.to_owned()
    };
    if let Some((date, time)) = normalized.split_once(['T', 't'])
        && let Some((minutes, suffix)) = time.split_at_checked(5)
        && minutes.as_bytes().get(2) == Some(&b':')
        && (suffix.is_empty() || suffix.starts_with(['Z', 'z', '+', '-']))
    {
        normalized = format!("{date}T{minutes}:00{suffix}");
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 5 {
        let sign_idx = bytes.len() - 5;
        if matches!(bytes[sign_idx], b'+' | b'-')
            && bytes[sign_idx + 1..].iter().all(u8::is_ascii_digit)
        {
            normalized.insert(bytes.len() - 2, ':');
        }
    }
    (normalized != input).then_some(normalized)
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
    let participant = validation::participant(&body.map_err(|err| app.body_error(err))?.value)?;
    let thread = app
        .store
        .get_or_create(user.0, participant)
        .await
        .map_err(|error| {
            app.service_error(
                error,
                "message.error.threadCreateFailed",
                "Failed to create thread",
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
    let data = app
        .store
        .list_threads(user.0, page)
        .await
        .map_err(|error| {
            app.internal(
                "message.error.listThreadsFailed",
                "Failed to list threads",
                &error,
            )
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
    let (body, attachments) = validation::send(&body.map_err(|err| app.body_error(err))?.value)?;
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
    let unread = app.store.unread(user.0).await.map_err(|error| {
        app.internal(
            "message.error.unreadCountFailed",
            "Failed to get unread count",
            &error,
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
    let body = validation::edit(&body.map_err(|err| app.body_error(err))?.value)?;
    let id = validation::stored_id(&id).ok_or_else(|| app.message_not_editable())?;
    app.store
        .edit(id, user.0, body)
        .await
        .map_err(|error| {
            app.service_error(error, "message.error.editFailed", "Failed to edit message")
        })?
        .map(Json)
        .ok_or_else(|| app.message_not_editable())
}

async fn delete_message(
    State(app): State<MessageRoutes>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Error> {
    let id = validation::stored_id(&id).ok_or_else(|| app.message_not_found())?;
    if !app.store.delete(id, user.0).await.map_err(|error| {
        app.internal(
            "message.error.deleteFailed",
            "Failed to delete message",
            &error,
        )
    })? {
        return Err(app.message_not_found());
    }
    Ok(StatusCode::NO_CONTENT)
}
