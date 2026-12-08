//! Authenticated activity feeds, resource timelines, and per-user seen markers.

mod store;

use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{MatchedPath, Path, Query, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    middleware::body::{BodyRejection, JsonBody},
    resource::Error,
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub use store::{Activity, ActivityStore, Dialect};

use store::{Listing, NewActivity};

const TIMELINE: &str = "/activities/{resource_type}/{resource_id}";

#[derive(Clone)]
pub struct ActivityFeeds {
    store: ActivityStore,
    auth: Auth,
    registry: Arc<Registry>,
}

impl ActivityFeeds {
    pub fn new(store: ActivityStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/activities", post(create))
            .route("/activities/feed", get(feed))
            .route("/activities/unseen", get(unseen))
            .route("/activities/seen", post(mark_seen))
            .route(TIMELINE, get(timeline))
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
            .with_state(self.clone())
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

    fn failed(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }
}

async fn authenticate(
    State(app): State<ActivityFeeds>,
    mut request: Request,
    next: Next,
) -> Result<Response, Error> {
    let session = app
        .auth
        .verify_session(request.headers(), request.method())
        .await
        .map_err(|error| {
            if error == AuthenticationError::Unavailable {
                return app.failed("resource.error.unknownError", "Something went wrong.");
            }
            let timeline = request
                .extensions()
                .get::<MatchedPath>()
                .is_some_and(|path| path.as_str().ends_with(TIMELINE));
            if timeline {
                app.error(
                    StatusCode::UNAUTHORIZED,
                    "auth.unauthorized",
                    "Unauthorized",
                )
            } else {
                app.error(
                    StatusCode::UNAUTHORIZED,
                    "resource.error.unauthorized",
                    "Unauthorized.",
                )
            }
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    Ok(next.run(request).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Filters {
    resource_type: Option<String>,
    action: Option<String>,
    limit: Option<String>,
    offset: Option<String>,
}

impl Filters {
    fn page(&self) -> Page {
        Page::from_query(
            self.limit.as_deref(),
            self.offset.as_deref(),
            NonZeroU32::new(20).expect("nonzero activity page size"),
            NonZeroU32::new(500).expect("nonzero maximum activity page size"),
        )
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Seen {
    up_to_id: Uuid,
}

#[derive(Serialize)]
struct Count {
    count: u64,
}

fn parsed<T>(body: Result<JsonBody<T>, BodyRejection>) -> Result<T, Response> {
    body.map(|body| body.value).map_err(|error| match error {
        BodyRejection::InvalidField { field, .. } => {
            invalid(format!("{field}: Invalid activity feed input")).into_response()
        }
        other => other.into_response(),
    })
}

fn invalid(message: String) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "activityFeed.error.validationFailed",
        message,
    )
}

async fn create(
    State(app): State<ActivityFeeds>,
    Extension(actor): Extension<ResourceUser>,
    body: Result<JsonBody<NewActivity>, BodyRejection>,
) -> Result<(StatusCode, Json<Activity>), Response> {
    let data = parsed(body)?;
    let invalid_fields = [
        ("action", &data.action),
        ("resourceType", &data.resource_type),
        ("resourceId", &data.resource_id),
    ]
    .into_iter()
    .filter_map(|(field, value)| match value.encode_utf16().count() {
        0 => Some(format!(
            "{field}: Too small: expected string to have >=1 characters"
        )),
        1..=255 => None,
        _ => Some(format!(
            "{field}: Too big: expected string to have <=255 characters"
        )),
    })
    .collect::<Vec<_>>();
    if !invalid_fields.is_empty() {
        return Err(invalid(invalid_fields.join(", ")).into_response());
    }
    app.store
        .create(actor.0, data)
        .await
        .map(|row| (StatusCode::CREATED, Json(row)))
        .map_err(|_| {
            app.failed("activityFeed.error.logFailed", "Failed to log activity")
                .into_response()
        })
}

async fn feed(
    State(app): State<ActivityFeeds>,
    Query(filters): Query<Filters>,
) -> Result<Json<Listing>, Error> {
    app.store
        .list(
            filters.page(),
            filters.resource_type.as_deref(),
            None,
            filters.action.as_deref(),
        )
        .await
        .map(Json)
        .map_err(|_| {
            app.failed(
                "activityFeed.error.feedFailed",
                "Failed to get activity feed",
            )
        })
}

async fn timeline(
    State(app): State<ActivityFeeds>,
    Path((resource_type, resource_id)): Path<(String, String)>,
    Query(filters): Query<Filters>,
) -> Result<Json<Listing>, Error> {
    app.store
        .list(
            filters.page(),
            Some(&resource_type),
            Some(&resource_id),
            None,
        )
        .await
        .map(Json)
        .map_err(|_| {
            app.failed(
                "activityFeed.error.timelineFailed",
                "Failed to get timeline",
            )
        })
}

async fn mark_seen(
    State(app): State<ActivityFeeds>,
    Extension(actor): Extension<ResourceUser>,
    body: Result<JsonBody<Seen>, BodyRejection>,
) -> Result<StatusCode, Response> {
    app.store
        .mark_seen(actor.0, parsed(body)?.up_to_id)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(|_| {
            app.failed(
                "activityFeed.error.markSeenFailed",
                "Failed to mark activities as seen",
            )
            .into_response()
        })
}

async fn unseen(
    State(app): State<ActivityFeeds>,
    Extension(actor): Extension<ResourceUser>,
) -> Result<Json<Count>, Error> {
    app.store
        .unseen(actor.0)
        .await
        .map(|count| Json(Count { count }))
        .map_err(|_| {
            app.failed(
                "activityFeed.error.unseenFailed",
                "Failed to get unseen count",
            )
        })
}
