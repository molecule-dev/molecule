//! Authenticated activity feeds, resource timelines, and per-user seen markers.

mod store;
mod validation;

use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{MatchedPath, Path, RawQuery, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::Response,
    routing::{get, post},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    middleware::validation::{ValidatedBody, ValidationOptions, query_values},
    resource::Error,
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::Serialize;
use serde_json::{Map, Value};

pub use store::{Activity, ActivityStore, Dialect, Listing, NewActivity};

pub use validation::{CreateActivitySchema, MarkSeenSchema};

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
            .layer(Extension(ValidationOptions {
                body: Some(Arc::new(validation::issues)),
                ..ValidationOptions::default()
            }))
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

fn page(filters: &Map<String, Value>) -> Page {
    let first = |key| {
        let value = filters.get(key)?;
        value
            .as_str()
            .or_else(|| value.as_array()?.first()?.as_str())
    };
    Page::from_query(
        first("limit"),
        first("offset"),
        NonZeroU32::new(20).expect("nonzero activity page size"),
        NonZeroU32::new(500).expect("nonzero maximum activity page size"),
    )
}

#[derive(Serialize)]
struct Count {
    count: u64,
}

async fn create(
    State(app): State<ActivityFeeds>,
    Extension(actor): Extension<ResourceUser>,
    ValidatedBody(data): ValidatedBody<CreateActivitySchema>,
) -> Result<(StatusCode, Json<Activity>), Error> {
    app.store
        .log_activity(actor.0, data)
        .await
        .map(|row| (StatusCode::CREATED, Json(row)))
        .map_err(|_| app.failed("activityFeed.error.logFailed", "Failed to log activity"))
}

async fn feed(
    State(app): State<ActivityFeeds>,
    RawQuery(query): RawQuery,
) -> Result<Json<Listing>, Error> {
    let filters = query_values(query.as_deref().unwrap_or_default());
    let failed = || {
        app.failed(
            "activityFeed.error.feedFailed",
            "Failed to get activity feed",
        )
    };
    let filter = |key| {
        filters
            .get(key)
            .map(|value| value.as_str().ok_or_else(failed))
            .transpose()
    };
    app.store
        .get_feed(page(&filters), filter("resourceType")?, filter("action")?)
        .await
        .map(Json)
        .map_err(|_| failed())
}

async fn timeline(
    State(app): State<ActivityFeeds>,
    Path((resource_type, resource_id)): Path<(String, String)>,
    RawQuery(query): RawQuery,
) -> Result<Json<Listing>, Error> {
    let filters = query_values(query.as_deref().unwrap_or_default());
    app.store
        .get_timeline(page(&filters), &resource_type, &resource_id)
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
    ValidatedBody(up_to_id): ValidatedBody<MarkSeenSchema>,
) -> Result<StatusCode, Error> {
    app.store
        .mark_seen(actor.0, &up_to_id)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(|_| {
            app.failed(
                "activityFeed.error.markSeenFailed",
                "Failed to mark activities as seen",
            )
        })
}

async fn unseen(
    State(app): State<ActivityFeeds>,
    Extension(actor): Extension<ResourceUser>,
) -> Result<Json<Count>, Error> {
    app.store
        .get_unseen_count(actor.0)
        .await
        .map(|count| Json(Count { count }))
        .map_err(|_| {
            app.failed(
                "activityFeed.error.unseenFailed",
                "Failed to get unseen count",
            )
        })
}
