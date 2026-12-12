use std::num::NonZeroU32;
use std::sync::Arc;

use axum::extract::{Path, RawQuery, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use molecule_api::bond::Registry;
use molecule_api::data_store::{Page, query_integer};
use molecule_api::database::{Database, DatabaseError};
use molecule_api::resource::Error;
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{Follow, FollowPage, Follows};

type RequestBonds = Option<Extension<Arc<Registry>>>;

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
    fn validate(&self, bonds: Option<&Registry>) -> Result<(), Error> {
        if self.kind.is_empty() || self.target.is_empty() {
            return Err(Error::new(
                StatusCode::BAD_REQUEST,
                "follow.error.missingTarget",
                "Target type and ID are required",
            )
            .localized(bonds));
        }
        Ok(())
    }
}

struct Paging {
    page: Page,
    requested_offset: i64,
}

impl Paging {
    fn parse(query: Option<&str>) -> Self {
        let mut limit = None;
        let mut offset = None;
        for (key, value) in url::form_urlencoded::parse(query.unwrap_or_default().as_bytes()) {
            match key.as_ref() {
                "limit" => {
                    limit.get_or_insert(value);
                }
                "offset" => {
                    offset.get_or_insert(value);
                }
                _ => {}
            }
        }
        Self {
            page: Page::from_query(
                limit.as_deref(),
                offset.as_deref(),
                NonZeroU32::new(20).expect("fixed page size is positive"),
                NonZeroU32::new(500).expect("fixed page size is positive"),
            ),
            requested_offset: query_integer(offset.as_deref()).unwrap_or(0),
        }
    }

    fn response(&self, mut page: FollowPage) -> Json<FollowPage> {
        // The database sees a safe nonnegative offset, while the client sees its request value.
        page.offset = self.requested_offset;
        Json(page)
    }
}

async fn create(
    State(store): State<Arc<Follows>>,
    bonds: RequestBonds,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(target): Path<Target>,
) -> Result<(StatusCode, Json<Follow>), Error> {
    let bonds = bonds.as_deref().map(Arc::as_ref);
    target.validate(bonds)?;
    let follow = store
        .follow(user, &target.kind, &target.target)
        .await
        .map_err(|_| {
            Error::failed("follow.error.createFailed", "Failed to follow").localized(bonds)
        })?;
    Ok((StatusCode::CREATED, Json(follow)))
}

async fn remove(
    State(store): State<Arc<Follows>>,
    bonds: RequestBonds,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(target): Path<Target>,
) -> Result<StatusCode, Error> {
    let bonds = bonds.as_deref().map(Arc::as_ref);
    target.validate(bonds)?;
    store
        .unfollow(user, &target.kind, &target.target)
        .await
        .map_err(|_| {
            Error::failed("follow.error.deleteFailed", "Failed to unfollow").localized(bonds)
        })?;
    Ok(StatusCode::NO_CONTENT)
}

async fn check(
    State(store): State<Arc<Follows>>,
    bonds: RequestBonds,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    Path(target): Path<Target>,
) -> Result<Json<Value>, Error> {
    let bonds = bonds.as_deref().map(Arc::as_ref);
    target.validate(bonds)?;
    let following = store
        .is_following(Some(user), &target.kind, &target.target)
        .await
        .map_err(|_| {
            Error::failed("follow.error.checkFailed", "Failed to check follow status")
                .localized(bonds)
        })?;
    Ok(Json(json!({ "following": following })))
}

async fn followers(
    State(store): State<Arc<Follows>>,
    bonds: RequestBonds,
    Path(target): Path<Target>,
    RawQuery(query): RawQuery,
) -> Result<Json<FollowPage>, Error> {
    let bonds = bonds.as_deref().map(Arc::as_ref);
    target.validate(bonds)?;
    let paging = Paging::parse(query.as_deref());
    store
        .followers(&target.kind, &target.target, paging.page)
        .await
        .map(|page| paging.response(page))
        .map_err(|_| {
            Error::failed("follow.error.listFailed", "Failed to list followers").localized(bonds)
        })
}

async fn following(
    State(store): State<Arc<Follows>>,
    bonds: RequestBonds,
    Extension(ResourceUser(user)): Extension<ResourceUser>,
    RawQuery(query): RawQuery,
) -> Result<Json<FollowPage>, Error> {
    let paging = Paging::parse(query.as_deref());
    store
        .following(user, paging.page)
        .await
        .map(|page| paging.response(page))
        .map_err(|_| {
            Error::failed("follow.error.followingFailed", "Failed to list following")
                .localized(bonds.as_deref().map(Arc::as_ref))
        })
}
