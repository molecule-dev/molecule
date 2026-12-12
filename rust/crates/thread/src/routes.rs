use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{Path, RawQuery, State},
    http::StatusCode,
    middleware,
    routing::{get, put},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    database::DatabaseError,
    i18n::{TranslateOptions, translate},
    middleware::{body::JsonBody, validation::query_values},
    resource::Error,
};
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{Message, NewThread, Paginated, Thread, ThreadQuery, ThreadStore, ThreadUpdate};

#[derive(Clone)]
pub struct ThreadRoutes {
    store: ThreadStore,
    auth: Auth,
    registry: Arc<Registry>,
}

impl ThreadRoutes {
    pub fn new(store: ThreadStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/threads", get(list).post(create))
            .route("/threads/unread", get(unread))
            .route("/threads/{id}", get(read).patch(update).delete(remove))
            .route("/threads/{id}/messages", get(messages).post(send))
            .route(
                "/threads/messages/{id}",
                put(edit_message).delete(delete_message),
            )
            .route("/threads/{id}/read", axum::routing::post(mark_read))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ))
            .with_state(self.clone())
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

    fn missing(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "resource.error.notFound",
            "Not found.",
        )
    }

    fn closed_or_missing(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "thread.error.closedOrNotFound",
            "Thread is closed or not found",
        )
    }

    fn failed(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }

    fn result<T>(
        &self,
        result: Result<Option<T>, DatabaseError>,
        key: &'static str,
        fallback: &'static str,
    ) -> Result<T, Error> {
        result
            .map_err(|_| self.failed(key, fallback))?
            .ok_or_else(|| self.missing())
    }

    fn removed(
        &self,
        result: Result<bool, DatabaseError>,
        key: &'static str,
        fallback: &'static str,
    ) -> Result<StatusCode, Error> {
        if result.map_err(|_| self.failed(key, fallback))? {
            Ok(StatusCode::NO_CONTENT)
        } else {
            Err(self.missing())
        }
    }
}

async fn create(
    State(app): State<ThreadRoutes>,
    Extension(ResourceUser(creator)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Thread>), Error> {
    let object = object(&value)?;
    let mut issues = Issues::default();
    let title = issues.string(object, "title", 500, true);
    let kind = issues.string(object, "resourceType", 255, false);
    let resource_id = issues.string(object, "resourceId", 255, false);
    issues.finish()?;
    let input = NewThread {
        title: title.expect("validated required title").to_owned(),
        resource_type: kind.map(str::to_owned),
        resource_id: resource_id.map(str::to_owned),
    };
    let thread = app
        .store
        .create(creator, &input)
        .await
        .map_err(|_| app.failed("thread.error.createFailed", "Failed to create thread"))?;
    Ok((StatusCode::CREATED, Json(thread)))
}

fn page_from_query(fields: &Map<String, Value>, default: u32) -> Page {
    let first = |name| {
        fields.get(name).and_then(|value| {
            value
                .as_str()
                .or_else(|| value.as_array()?.first()?.as_str())
        })
    };
    Page::from_query(
        first("limit"),
        first("offset"),
        NonZeroU32::new(default).expect("positive default page size"),
        NonZeroU32::new(500).expect("positive maximum page size"),
    )
}

async fn list(
    State(app): State<ThreadRoutes>,
    Extension(ResourceUser(creator)): Extension<ResourceUser>,
    RawQuery(raw): RawQuery,
) -> Result<Json<Paginated<Thread>>, Error> {
    let filters = query_values(raw.as_deref().unwrap_or_default());
    let page = page_from_query(&filters, 20);
    if ["resourceType", "resourceId"]
        .into_iter()
        .any(|name| filters.get(name).is_some_and(Value::is_array))
    {
        return Ok(Json(Paginated {
            data: Vec::new(),
            total: 0,
            limit: page.limit.get(),
            offset: page.offset,
        }));
    }
    let query = ThreadQuery {
        resource_type: filters
            .get("resourceType")
            .and_then(Value::as_str)
            .map(str::to_owned),
        resource_id: filters
            .get("resourceId")
            .and_then(Value::as_str)
            .map(str::to_owned),
        closed: match filters.get("closed").and_then(Value::as_str) {
            Some("true") => Some(true),
            Some("false") => Some(false),
            _ => None,
        },
        page,
    };
    app.store
        .list(creator, &query)
        .await
        .map(Json)
        .map_err(|_| app.failed("thread.error.listFailed", "Failed to list threads"))
}

async fn read(
    State(app): State<ThreadRoutes>,
    Path(id): Path<String>,
    Extension(ResourceUser(creator)): Extension<ResourceUser>,
) -> Result<Json<Thread>, Error> {
    let id = id.parse().map_err(|_| app.missing())?;
    app.result(
        app.store.read(creator, id).await,
        "thread.error.readFailed",
        "Failed to read thread",
    )
    .map(Json)
}

async fn update(
    State(app): State<ThreadRoutes>,
    Path(id): Path<String>,
    Extension(ResourceUser(creator)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<Thread>, Error> {
    let object = object(&value)?;
    let mut issues = Issues::default();
    let title = issues.string(object, "title", 500, false);
    let closed = issues.boolean(object, "closed");
    issues.finish()?;
    let update = ThreadUpdate {
        title: title.map(str::to_owned),
        closed,
    };
    let id = id.parse().map_err(|_| app.missing())?;
    app.result(
        app.store.update(creator, id, &update).await,
        "thread.error.updateFailed",
        "Failed to update thread",
    )
    .map(Json)
}

async fn remove(
    State(app): State<ThreadRoutes>,
    Path(id): Path<String>,
    Extension(ResourceUser(creator)): Extension<ResourceUser>,
) -> Result<StatusCode, Error> {
    let id = id.parse().map_err(|_| app.missing())?;
    app.removed(
        app.store.delete(creator, id).await,
        "thread.error.deleteFailed",
        "Failed to delete thread",
    )
}

async fn messages(
    State(app): State<ThreadRoutes>,
    Path(id): Path<String>,
    Extension(ResourceUser(creator)): Extension<ResourceUser>,
    RawQuery(raw): RawQuery,
) -> Result<Json<Paginated<Message>>, Error> {
    let id = id.parse().map_err(|_| app.missing())?;
    let page = page_from_query(&query_values(raw.as_deref().unwrap_or_default()), 50);
    app.result(
        app.store.messages(creator, id, page).await,
        "thread.error.messagesFailed",
        "Failed to list messages",
    )
    .map(Json)
}

async fn send(
    State(app): State<ThreadRoutes>,
    Path(id): Path<String>,
    Extension(ResourceUser(creator)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Message>), Error> {
    let text = message_text(&value)?;
    let id = id.parse().map_err(|_| app.closed_or_missing())?;
    let message = app
        .store
        .add_message(creator, id, text)
        .await
        .map_err(|_| app.failed("thread.error.messageFailed", "Failed to create message"))?
        .ok_or_else(|| app.closed_or_missing())?;
    Ok((StatusCode::CREATED, Json(message)))
}

async fn edit_message(
    State(app): State<ThreadRoutes>,
    Path(id): Path<String>,
    Extension(ResourceUser(author)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<Message>, Error> {
    let text = message_text(&value)?;
    let id = id.parse().map_err(|_| app.missing())?;
    app.result(
        app.store.update_message(author, id, text).await,
        "thread.error.updateMessageFailed",
        "Failed to update message",
    )
    .map(Json)
}

async fn delete_message(
    State(app): State<ThreadRoutes>,
    Path(id): Path<String>,
    Extension(ResourceUser(author)): Extension<ResourceUser>,
) -> Result<StatusCode, Error> {
    let id = id.parse().map_err(|_| app.missing())?;
    app.removed(
        app.store.delete_message(author, id).await,
        "thread.error.deleteMessageFailed",
        "Failed to delete message",
    )
}

async fn mark_read(
    State(app): State<ThreadRoutes>,
    Path(id): Path<String>,
    Extension(ResourceUser(creator)): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<StatusCode, Error> {
    let message = value
        .get("lastReadMessageId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            app.error(
                StatusCode::BAD_REQUEST,
                "thread.error.missingMessageId",
                "Message ID is required",
            )
        })?;
    let id = id.parse().map_err(|_| app.missing())?;
    let message = Uuid::parse_str(message).map_err(|_| app.missing())?;
    app.removed(
        app.store.mark_read(creator, id, message).await,
        "thread.error.markReadFailed",
        "Failed to mark thread as read",
    )
}

async fn unread(
    State(app): State<ThreadRoutes>,
    Extension(ResourceUser(creator)): Extension<ResourceUser>,
) -> Result<Json<Value>, Error> {
    let count = app
        .store
        .unread_count(creator)
        .await
        .map_err(|_| app.failed("thread.error.unreadFailed", "Failed to get unread count"))?;
    Ok(Json(json!({"count":count})))
}

fn message_text(value: &Value) -> Result<&str, Error> {
    let mut issues = Issues::default();
    let message = issues.string(object(value)?, "body", 10_000, true);
    issues.finish()?;
    Ok(message.expect("validated required message text"))
}

fn object(value: &Value) -> Result<&Map<String, Value>, Error> {
    value.as_object().ok_or_else(|| {
        invalid(format!(
            ": Invalid input: expected object, received {}",
            kind(value)
        ))
    })
}

fn invalid(message: String) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "thread.error.validationFailed",
        message,
    )
}

#[derive(Default)]
struct Issues(Vec<String>);

impl Issues {
    fn string<'a>(
        &mut self,
        object: &'a Map<String, Value>,
        name: &str,
        maximum: usize,
        required: bool,
    ) -> Option<&'a str> {
        match object.get(name) {
            None if !required => None,
            Some(Value::String(value)) => {
                if value.is_empty() {
                    self.0.push(format!(
                        "{name}: Too small: expected string to have >=1 characters"
                    ));
                } else if value.encode_utf16().count() > maximum {
                    self.0.push(format!(
                        "{name}: Too big: expected string to have <={maximum} characters"
                    ));
                }
                Some(value)
            }
            value => {
                self.0.push(format!(
                    "{name}: Invalid input: expected string, received {}",
                    value.map_or("undefined", kind),
                ));
                None
            }
        }
    }

    fn boolean(&mut self, object: &Map<String, Value>, name: &str) -> Option<bool> {
        match object.get(name) {
            None => None,
            Some(Value::Bool(value)) => Some(*value),
            Some(value) => {
                self.0.push(format!(
                    "{name}: Invalid input: expected boolean, received {}",
                    kind(value)
                ));
                None
            }
        }
    }

    fn finish(self) -> Result<(), Error> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(invalid(self.0.join(", ")))
        }
    }
}

fn kind(value: &Value) -> &'static str {
    match value {
        Value::Array(_) => "array",
        Value::Bool(_) => "boolean",
        Value::Null => "null",
        Value::Number(_) => "number",
        Value::Object(_) => "object",
        Value::String(_) => "string",
    }
}
