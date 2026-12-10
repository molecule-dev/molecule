//! Axum routes for authenticated sensor ingestion and queries.

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use molecule_api::database::DatabaseError;
use molecule_api::middleware::validation::{ValidatedBody, ValidatedQuery};
use molecule_api::resource::Error;
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use serde_json::json;

use crate::validation::{BulkSchema, QuerySchema, ReadingSchema};
use crate::{Granularity, ReadingStore};

/// Routes mounted under the Molecule API prefix.
pub struct Readings {
    auth: Auth,
    store: ReadingStore,
}

impl Readings {
    pub fn new(store: ReadingStore, auth: Auth) -> Self {
        Self { auth, store }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/readings", get(list).post(ingest))
            .route("/readings/", get(list).post(ingest))
            .route("/readings/bulk", post(ingest_bulk))
            .route("/readings/bulk/", post(ingest_bulk))
            .route_layer(middleware::from_fn_with_state(
                self.auth.clone(),
                authenticate_readings,
            ))
            .with_state(self.store.clone())
    }
}

async fn authenticate_readings(state: State<Auth>, request: Request, next: Next) -> Response {
    match authenticate_resource(state, request, next).await {
        Ok(response) => response,
        Err(error) => {
            let response = error.into_response();
            if response.status() == StatusCode::UNAUTHORIZED {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({"error":"Unauthorized."})),
                )
                    .into_response();
            }
            response
        }
    }
}

fn storage_failed(_: DatabaseError) -> Response {
    Error::failed("resource.error.unknownError", "Something went wrong.").into_response()
}

async fn ingest(
    State(store): State<ReadingStore>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    ValidatedBody(reading): ValidatedBody<ReadingSchema>,
) -> Result<Response, Response> {
    let row = store
        .ingest(owner, &reading)
        .await
        .map_err(storage_failed)?;
    Ok((StatusCode::CREATED, Json(row)).into_response())
}

async fn ingest_bulk(
    State(store): State<ReadingStore>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    ValidatedBody(readings): ValidatedBody<BulkSchema>,
) -> Result<Response, Response> {
    let inserted = store
        .ingest_bulk(owner, &readings)
        .await
        .map_err(storage_failed)?;
    Ok((StatusCode::CREATED, Json(json!({"inserted":inserted}))).into_response())
}

async fn list(
    State(store): State<ReadingStore>,
    Extension(ResourceUser(owner)): Extension<ResourceUser>,
    ValidatedQuery((granularity, query)): ValidatedQuery<QuerySchema>,
) -> Result<Response, Response> {
    if granularity == Granularity::Raw {
        let data = store
            .list_raw(owner, &query)
            .await
            .map_err(storage_failed)?;
        return Ok(Json(data).into_response());
    }
    let data = store
        .list_aggregated(owner, granularity, &query)
        .await
        .map_err(storage_failed)?;
    Ok(Json(data).into_response())
}
