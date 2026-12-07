use std::num::NonZeroU32;
use std::sync::Arc;

use axum::extract::{Path, RawQuery, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Extension, Json, Router};
use molecule_api::data_store::Page;
use molecule_api::database::{Database, DatabaseError};
use molecule_api::middleware::body::{BodyRejection, JsonBody};
use molecule_api::resource::Error;
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::json;

use crate::store::Store;

/// The bookmark resource scoped to the signed-in user.
pub struct Bookmarks {
    auth: Auth,
    store: Arc<Store>,
}

impl Bookmarks {
    /// Create the bookmark schema and prepare the authenticated resource.
    pub async fn new(database: Arc<dyn Database>, auth: Auth) -> Result<Self, DatabaseError> {
        Ok(Self {
            auth,
            store: Arc::new(Store::open(database).await?),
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Create {
    resource_type: String,
    resource_id: String,
    #[serde(default, deserialize_with = "present")]
    folder: Option<String>,
}

fn present<'de, D: serde::Deserializer<'de>>(value: D) -> Result<Option<String>, D::Error> {
    Ok(Some(String::deserialize(value)?))
}

fn invalid(message: impl Into<std::borrow::Cow<'static, str>>) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "bookmark.error.validationFailed",
        message,
    )
}

fn parse_body(body: Result<JsonBody<Create>, BodyRejection>) -> Result<Create, Error> {
    let body = body
        .map_err(|error| match error {
            BodyRejection::TooLarge => Error::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "middleware.error.payloadTooLarge",
                "The request is too large.",
            ),
            BodyRejection::InvalidField { field, .. } => invalid(format!("{field}: Invalid value")),
            _ => invalid("Invalid request"),
        })?
        .value;
    let errors = [
        ("resourceType", Some(body.resource_type.as_str())),
        ("resourceId", Some(body.resource_id.as_str())),
        ("folder", body.folder.as_deref()),
    ]
    .into_iter()
    .filter_map(|(field, value)| {
        let length = value?.encode_utf16().count();
        if length == 0 {
            return Some(format!(
                "{field}: Too small: expected string to have >=1 characters"
            ));
        }
        if length > 255 {
            return Some(format!(
                "{field}: Too big: expected string to have <=255 characters"
            ));
        }
        None
    })
    .collect::<Vec<_>>();
    if !errors.is_empty() {
        return Err(invalid(errors.join(", ")));
    }
    Ok(body)
}

async fn create(
    State(store): State<Arc<Store>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    body: Result<JsonBody<Create>, BodyRejection>,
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
    State(store): State<Arc<Store>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    RawQuery(query): RawQuery,
) -> Result<Response, Error> {
    let query: ListQuery = serde_urlencoded::from_str(query.as_deref().unwrap_or_default())
        .map_err(|_| invalid("Invalid bookmark query"))?;
    let limit = integer(query.limit.as_deref())
        .filter(|limit| *limit != 0)
        .unwrap_or(20);
    let page = Page {
        limit: NonZeroU32::new(limit.clamp(1, 500) as u32).expect("positive page size"),
        offset: integer(query.offset.as_deref())
            .unwrap_or_default()
            .clamp(0, i64::from(u32::MAX)) as u32,
    };
    let result = store
        .list(
            user,
            query
                .resource_type
                .as_deref()
                .filter(|value| !value.is_empty()),
            query.folder.as_deref().filter(|value| !value.is_empty()),
            page,
        )
        .await
        .map_err(|_| Error::failed("bookmark.error.listFailed", "Failed to list bookmarks"))?;
    Ok(Json(result).into_response())
}

fn integer(value: Option<&str>) -> Option<i64> {
    let value = value?.trim_start();
    let sign = usize::from(value.starts_with(['+', '-']));
    let length = value.as_bytes()[sign..]
        .iter()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    if length == 0 {
        return None;
    }
    let end = sign + length;
    value[..end].parse().ok().or_else(|| {
        if value.starts_with('-') {
            Some(i64::MIN)
        } else {
            Some(i64::MAX)
        }
    })
}

async fn folders(
    State(store): State<Arc<Store>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
) -> Result<Response, Error> {
    let folders = store
        .folders(user)
        .await
        .map_err(|_| Error::failed("bookmark.error.foldersFailed", "Failed to list folders"))?;
    Ok(Json(json!({ "folders": folders })).into_response())
}

async fn check(
    State(store): State<Arc<Store>>,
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
    State(store): State<Arc<Store>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path((kind, id)): Path<(String, String)>,
) -> Result<Response, Error> {
    store
        .remove(user, &kind, &id)
        .await
        .map_err(|_| Error::failed("bookmark.error.deleteFailed", "Failed to remove bookmark"))?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
