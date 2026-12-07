use std::num::NonZeroU32;
use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use molecule_api::data_store::Page;
use molecule_api::database::{Database, DatabaseError};
use molecule_api::resource::Error;
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{Follow, FollowPage, Follows};

/// Authenticated follow management and the public follower list.
pub struct FollowResource {
    auth: Auth,
    store: Arc<Follows>,
}

impl FollowResource {
    /// Configure the follow store and bind it to the application's auth session policy.
    pub async fn new(database: Arc<dyn Database>, auth: Auth) -> Result<Self, DatabaseError> {
        Ok(Self {
            auth,
            store: Arc::new(Follows::open(database).await?),
        })
    }

    /// Return the store for server-side counts and batched follow-state lookups.
    pub fn store(&self) -> &Follows {
        &self.store
    }

    /// Mount the follow routes below the application's API prefix.
    pub fn router(&self) -> Router {
        Router::new()
            .route("/follow/{kind}/{target}", post(create).delete(remove))
            .route("/follow/check/{kind}/{target}", get(check))
            .route("/following", get(following))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_resource,
            ))
            .route("/{kind}/{target}/followers", get(followers))
            .with_state(self.store.clone())
    }
}

#[derive(Deserialize)]
struct Target {
    kind: String,
    target: String,
}

impl Target {
    fn validate(&self) -> Result<(), Error> {
        if self.kind.is_empty() || self.target.is_empty() {
            return Err(Error::new(
                StatusCode::BAD_REQUEST,
                "follow.error.missingTarget",
                "Target type and ID are required",
            ));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct Paging {
    limit: Option<String>,
    offset: Option<String>,
}

impl Paging {
    fn page(&self) -> Page {
        Page::from_query(
            self.limit.as_deref(),
            self.offset.as_deref(),
            NonZeroU32::new(20).expect("fixed page size is positive"),
            NonZeroU32::new(500).expect("fixed page size is positive"),
        )
    }
}

async fn create(
    State(store): State<Arc<Follows>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(target): Path<Target>,
) -> Result<(StatusCode, Json<Follow>), Error> {
    target.validate()?;
    let follow = store
        .follow(user, &target.kind, &target.target)
        .await
        .map_err(|_| Error::failed("follow.error.createFailed", "Failed to follow"))?;
    Ok((StatusCode::CREATED, Json(follow)))
}

async fn remove(
    State(store): State<Arc<Follows>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(target): Path<Target>,
) -> Result<StatusCode, Error> {
    target.validate()?;
    store
        .unfollow(user, &target.kind, &target.target)
        .await
        .map_err(|_| Error::failed("follow.error.deleteFailed", "Failed to unfollow"))?;
    Ok(StatusCode::NO_CONTENT)
}

async fn check(
    State(store): State<Arc<Follows>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(target): Path<Target>,
) -> Result<Json<Value>, Error> {
    target.validate()?;
    let following = store
        .is_following(Some(user), &target.kind, &target.target)
        .await
        .map_err(|_| Error::failed("follow.error.checkFailed", "Failed to check follow status"))?;
    Ok(Json(json!({ "following": following })))
}

async fn followers(
    State(store): State<Arc<Follows>>,
    Path(target): Path<Target>,
    Query(paging): Query<Paging>,
) -> Result<Json<FollowPage>, Error> {
    target.validate()?;
    store
        .followers(&target.kind, &target.target, paging.page())
        .await
        .map(Json)
        .map_err(|_| Error::failed("follow.error.listFailed", "Failed to list followers"))
}

async fn following(
    State(store): State<Arc<Follows>>,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Query(paging): Query<Paging>,
) -> Result<Json<FollowPage>, Error> {
    store
        .following(user, paging.page())
        .await
        .map(Json)
        .map_err(|_| Error::failed("follow.error.followingFailed", "Failed to list following"))
}
