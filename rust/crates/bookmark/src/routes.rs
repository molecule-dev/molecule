use std::num::NonZeroU32;
use std::sync::Arc;

use axum::extract::{Path, RawQuery, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Extension, Json, Router};
use molecule_api::data_store::{Page, query_integer};
use molecule_api::database::{Database, DatabaseError};
use molecule_api::middleware::body::{BodyRejection, JsonBody};
use molecule_api::resource::Error;
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::store::{BookmarkQuery, BookmarkStore};

/// The bookmark resource scoped to the signed-in user.
pub struct Bookmarks {
    auth: Auth,
    store: Arc<BookmarkStore>,
}

impl Bookmarks {
    /// Create the bookmark schema and prepare the authenticated resource.
    pub async fn new(database: Arc<dyn Database>, auth: Auth) -> Result<Self, DatabaseError> {
        Ok(Self {
            auth,
            store: Arc::new(BookmarkStore::open(database).await?),
        })
    }

    /// Mount the bookmark, status check, and folder routes.
    pub fn router(&self) -> Router {
        Router::new()
            .route("/bookmarks", get(list).post(create))
            .route("/bookmarks/folders", get(folders))
            .route("/bookmarks/check/{resource_type}/{resource_id}", get(check))
            .route("/bookmarks/{resource_type}/{resource_id}", delete(remove))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ))
            .with_state(self.store.clone())
    }
}

struct Create {
    resource_type: String,
    resource_id: String,
    folder: Option<String>,
}

fn invalid(message: impl Into<std::borrow::Cow<'static, str>>) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "bookmark.error.validationFailed",
        message,
    )
}

fn parse_body(body: Result<JsonBody<Value>, BodyRejection>) -> Result<Create, Error> {
    let body = body
        .map_err(|error| match error {
            BodyRejection::TooLarge => Error::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "middleware.error.payloadTooLarge",
                "The request is too large.",
            ),
            _ => invalid("Invalid request"),
        })?
        .value;
    let object = body.as_object().ok_or_else(|| {
        invalid(format!(
            ": Invalid input: expected object, received {}",
            json_type(Some(&body))
        ))
    })?;
    let values = [
        field(object, "resourceType", false),
        field(object, "resourceId", false),
        field(object, "folder", true),
    ];
    match values {
        [Ok(Some(resource_type)), Ok(Some(resource_id)), Ok(folder)] => Ok(Create {
            resource_type,
            resource_id,
            folder,
        }),
        values => Err(invalid(
            values
                .into_iter()
                .filter_map(Result::err)
                .collect::<Vec<_>>()
                .join(", "),
        )),
    }
}

fn field(input: &Map<String, Value>, name: &str, optional: bool) -> Result<Option<String>, String> {
    let value = input.get(name);
    if value.is_none() && optional {
        return Ok(None);
    }
    let Some(text) = value.and_then(Value::as_str) else {
        return Err(format!(
            "{name}: Invalid input: expected string, received {}",
            json_type(value)
        ));
    };
    match text.chars().count() {
        0 => Err(format!(
            "{name}: Too small: expected string to have >=1 characters"
        )),
        256.. => Err(format!(
            "{name}: Too big: expected string to have <=255 characters"
        )),
        _ => Ok(Some(text.to_owned())),
    }
}

fn json_type(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

async fn create(
    State(store): State<Arc<BookmarkStore>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    body: Result<JsonBody<Value>, BodyRejection>,
) -> Result<Response, Error> {
    let body = parse_body(body)?;
    let bookmark = store
        .add(
            user,
            &body.resource_type,
            &body.resource_id,
            body.folder.as_deref(),
        )
        .await
        .map_err(|_| Error::failed("bookmark.error.createFailed", "Failed to add bookmark"))?;
    Ok((StatusCode::CREATED, Json(bookmark)).into_response())
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListQuery {
    resource_type: Option<String>,
    folder: Option<String>,
    limit: Option<String>,
    offset: Option<String>,
}

async fn list(
    State(store): State<Arc<BookmarkStore>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    RawQuery(query): RawQuery,
) -> Result<Response, Error> {
    let query: ListQuery = serde_urlencoded::from_str(query.as_deref().unwrap_or_default())
        .map_err(|_| invalid("Invalid bookmark query"))?;
    let page = Page::from_query(
        query.limit.as_deref(),
        query.offset.as_deref(),
        NonZeroU32::new(20).expect("fixed page size is positive"),
        NonZeroU32::new(500).expect("fixed page size is positive"),
    );
    let result = store
        .list(
            user,
            BookmarkQuery {
                resource_type: query.resource_type.as_deref(),
                folder: query.folder.as_deref(),
                limit: Some(page.limit),
                offset: query_integer(query.offset.as_deref()).unwrap_or(0),
            },
        )
        .await
        .map_err(|_| Error::failed("bookmark.error.listFailed", "Failed to list bookmarks"))?;
    Ok(Json(result).into_response())
}

async fn folders(
    State(store): State<Arc<BookmarkStore>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
) -> Result<Response, Error> {
    let folders = store
        .folders(user)
        .await
        .map_err(|_| Error::failed("bookmark.error.foldersFailed", "Failed to list folders"))?;
    Ok(Json(json!({ "folders": folders })).into_response())
}

async fn check(
    State(store): State<Arc<BookmarkStore>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path((kind, id)): Path<(String, String)>,
) -> Result<Response, Error> {
    let bookmarked = store
        .check(user, &kind, &id)
        .await
        .map_err(|_| Error::failed("bookmark.error.checkFailed", "Failed to check bookmark"))?;
    Ok(Json(json!({ "bookmarked": bookmarked })).into_response())
}

async fn remove(
    State(store): State<Arc<BookmarkStore>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path((kind, id)): Path<(String, String)>,
) -> Result<Response, Error> {
    store
        .remove(user, &kind, &id)
        .await
        .map_err(|_| Error::failed("bookmark.error.deleteFailed", "Failed to remove bookmark"))?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
