//! Public reviews and ratings with owner-scoped writes and idempotent helpful votes.

mod model;
mod store;

use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{Path, RawQuery, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::Response,
    routing::{get, post, put},
};
use molecule_api::{
    bond::Registry,
    data_store::{Page, query_integer},
    i18n::{TranslateOptions, translate},
    middleware::{body::JsonBody, validation::query_values},
    resource::Error,
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

pub use model::{
    Rating, RatingStats, Review, ReviewInput, ReviewPage, ReviewPatch, ReviewQuery, Sort,
};
pub use store::Reviews;

#[derive(Clone)]
pub struct ReviewRoutes {
    reviews: Reviews,
    auth: Auth,
    registry: Arc<Registry>,
}

impl ReviewRoutes {
    pub fn new(reviews: Reviews, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            reviews,
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        let writes = Router::new()
            .route("/{resource_type}/{resource_id}/reviews", post(create))
            .route("/reviews/{review_id}", put(update).delete(remove))
            .route("/reviews/{review_id}/helpful", post(helpful))
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate));
        Router::new()
            .route("/{resource_type}/{resource_id}/reviews", get(list))
            .route("/{resource_type}/{resource_id}/reviews/rating", get(rating))
            .route("/reviews/{review_id}", get(read))
            .merge(writes)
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

    fn internal(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }

    fn not_found(&self) -> Error {
        self.error(
            StatusCode::NOT_FOUND,
            "resource.error.notFound",
            "Not found.",
        )
    }

    fn validate_target(&self, fields: &Target) -> Result<(), Error> {
        if ![&fields.resource_type, &fields.resource_id]
            .into_iter()
            .all(|value| (1..=255).contains(&value.encode_utf16().count()))
        {
            return Err(self.error(
                StatusCode::BAD_REQUEST,
                "review.error.missingResource",
                "Resource type and ID are required",
            ));
        }
        Ok(())
    }
}

async fn authenticate(
    State(app): State<ReviewRoutes>,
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
    Ok(next.run(request).await)
}

#[derive(Deserialize)]
struct Target {
    resource_type: String,
    resource_id: String,
}

#[derive(Serialize)]
struct ListResponse {
    data: Vec<Review>,
    total: u64,
    limit: NonZeroU32,
    offset: i64,
}

fn list_query(raw: &str) -> (ReviewQuery, i64) {
    let query = query_values(raw);
    let number = |name: &str| match query.get(name) {
        // Express passes repeated parameters as an array. parseInt sees the first item.
        Some(Value::Array(values)) => values.first().and_then(Value::as_str),
        value => value.and_then(Value::as_str),
    };
    let sort_value = |name: &str| query.get(name).and_then(Value::as_str);
    let offset = number("offset");
    let page = Page::from_query(
        number("limit"),
        offset,
        NonZeroU32::new(20).unwrap(),
        NonZeroU32::new(500).unwrap(),
    );
    (
        ReviewQuery {
            limit: page.limit,
            offset: page.offset,
            sort: match sort_value("sortBy") {
                Some("rating") => Sort::Rating,
                Some("helpful") => Sort::Helpful,
                _ => Sort::Created,
            },
            ascending: sort_value("sortDirection") == Some("asc"),
        },
        query_integer(offset).unwrap_or_default(),
    )
}

async fn create(
    State(app): State<ReviewRoutes>,
    Extension(user): Extension<ResourceUser>,
    Path(target): Path<Target>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Review>), Error> {
    app.validate_target(&target)?;
    let input = ReviewInput::validate(&value).map_err(validation)?;
    let review = app
        .reviews
        .create(&target.resource_type, &target.resource_id, user.0, input)
        .await
        .map_err(|_| app.internal("review.error.createFailed", "Failed to create review"))?;
    Ok((StatusCode::CREATED, Json(review)))
}

async fn list(
    State(app): State<ReviewRoutes>,
    Path(target): Path<Target>,
    RawQuery(query): RawQuery,
) -> Result<Json<ListResponse>, Error> {
    app.validate_target(&target)?;
    let (query, offset) = list_query(query.as_deref().unwrap_or_default());
    let page = app
        .reviews
        .list(&target.resource_type, &target.resource_id, query)
        .await
        .map_err(|_| app.internal("review.error.listFailed", "Failed to list reviews"))?;
    // The public envelope echoes the requested offset while the store reads with safe bounds.
    Ok(Json(ListResponse {
        data: page.data,
        total: page.total,
        limit: page.limit,
        offset,
    }))
}

async fn rating(
    State(app): State<ReviewRoutes>,
    Path(target): Path<Target>,
) -> Result<Json<RatingStats>, Error> {
    app.validate_target(&target)?;
    app.reviews
        .rating(&target.resource_type, &target.resource_id)
        .await
        .map(Json)
        .map_err(|_| {
            app.internal(
                "review.error.ratingFailed",
                "Failed to get rating statistics",
            )
        })
}

async fn read(
    State(app): State<ReviewRoutes>,
    Path(review_id): Path<String>,
) -> Result<Json<Review>, Error> {
    let id = review_id.parse().map_err(|_| app.not_found())?;
    app.reviews
        .get(id)
        .await
        .map_err(|_| app.internal("review.error.readFailed", "Failed to read review"))?
        .map(Json)
        .ok_or_else(|| app.not_found())
}

async fn update(
    State(app): State<ReviewRoutes>,
    Extension(user): Extension<ResourceUser>,
    Path(review_id): Path<String>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<Review>, Error> {
    let patch = ReviewPatch::validate(&value).map_err(validation)?;
    let id = review_id.parse().map_err(|_| app.not_found())?;
    app.reviews
        .update(id, user.0, patch)
        .await
        .map_err(|_| app.internal("review.error.updateFailed", "Failed to update review"))?
        .map(Json)
        .ok_or_else(|| app.not_found())
}

async fn remove(
    State(app): State<ReviewRoutes>,
    Extension(user): Extension<ResourceUser>,
    Path(review_id): Path<String>,
) -> Result<StatusCode, Error> {
    let id = review_id.parse().map_err(|_| app.not_found())?;
    if !app
        .reviews
        .delete(id, user.0)
        .await
        .map_err(|_| app.internal("review.error.deleteFailed", "Failed to delete review"))?
    {
        return Err(app.not_found());
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn helpful(
    State(app): State<ReviewRoutes>,
    Extension(user): Extension<ResourceUser>,
    Path(review_id): Path<String>,
) -> Result<StatusCode, Error> {
    if let Ok(id) = review_id.parse::<Uuid>() {
        app.reviews.mark_helpful(id, user.0).await.map_err(|_| {
            app.internal(
                "review.error.helpfulFailed",
                "Failed to mark review as helpful",
            )
        })?;
    }
    Ok(StatusCode::NO_CONTENT)
}

fn validation(message: String) -> Error {
    Error::new(
        StatusCode::BAD_REQUEST,
        "review.error.validationFailed",
        message,
    )
}
