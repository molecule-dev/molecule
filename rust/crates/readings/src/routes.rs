//! Axum routes for authenticated sensor ingestion and queries.

use std::sync::Arc;

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use molecule_api::bond::Registry;
use molecule_api::database::DatabaseError;
use molecule_api::i18n::{TranslateOptions, translate};
use molecule_api::middleware::validation::{ValidatedBody, ValidatedQuery};
use molecule_api::resource::Error;
use molecule_api_auth::{Auth, AuthenticationError};
use serde_json::json;
use uuid::Uuid;

use crate::validation::{BulkSchema, QuerySchema, ReadingSchema};
use crate::{Granularity, ReadingStore};

/// Routes mounted under the Molecule API prefix.
#[derive(Clone)]
pub struct Readings {
    auth: Auth,
    store: ReadingStore,
    registry: Arc<Registry>,
}

impl Readings {
    pub fn new(store: ReadingStore, auth: Auth) -> Self {
        Self::with_registry(store, auth, Arc::new(Registry::default()))
    }

    /// Install the resource with the application's configured translator registry.
    pub fn with_registry(store: ReadingStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            auth,
            store,
            registry,
        }
    }

    /// Expose the underlying reading store to application handlers.
    pub fn store(&self) -> &ReadingStore {
        &self.store
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/readings", get(list).post(ingest))
            .route("/readings/", get(list).post(ingest))
            .route("/readings/bulk", post(ingest_bulk))
            .route("/readings/bulk/", post(ingest_bulk))
            .with_state(self.clone())
    }
}

async fn authenticate_readings(
    readings: &Readings,
    headers: &HeaderMap,
    method: &Method,
) -> Result<Uuid, Response> {
    readings
        .auth
        .verify_resource_session(headers, method)
        .await
        .map(|claims| claims.user())
        .map_err(|error| match error {
            AuthenticationError::Unauthorized => {
                let message = translate(
                    &readings.registry,
                    "resource.error.unauthorized",
                    None,
                    TranslateOptions {
                        default_value: Some("Unauthorized."),
                        ..TranslateOptions::default()
                    },
                );
                (StatusCode::UNAUTHORIZED, Json(json!({"error": message}))).into_response()
            }
            AuthenticationError::Unavailable => {
                Error::failed("resource.error.unknownError", "Something went wrong.")
                    .into_response()
            }
        })
}

fn storage_failed(_: DatabaseError) -> Response {
    Error::failed("resource.error.unknownError", "Something went wrong.").into_response()
}

async fn ingest(
    State(readings): State<Readings>,
    headers: HeaderMap,
    method: Method,
    ValidatedBody(reading): ValidatedBody<ReadingSchema>,
) -> Result<Response, Response> {
    let owner = authenticate_readings(&readings, &headers, &method).await?;
    let row = readings
        .store
        .ingest(owner, &reading)
        .await
        .map_err(storage_failed)?;
    Ok((StatusCode::CREATED, Json(row)).into_response())
}

async fn ingest_bulk(
    State(readings): State<Readings>,
    headers: HeaderMap,
    method: Method,
    ValidatedBody(batch): ValidatedBody<BulkSchema>,
) -> Result<Response, Response> {
    let owner = authenticate_readings(&readings, &headers, &method).await?;
    let inserted = readings
        .store
        .ingest_bulk(owner, &batch)
        .await
        .map_err(storage_failed)?;
    Ok((StatusCode::CREATED, Json(json!({"inserted":inserted}))).into_response())
}

async fn list(
    State(readings): State<Readings>,
    headers: HeaderMap,
    method: Method,
    ValidatedQuery((granularity, query)): ValidatedQuery<QuerySchema>,
) -> Result<Response, Response> {
    let owner = authenticate_readings(&readings, &headers, &method).await?;
    if granularity == Granularity::Raw {
        let data = readings
            .store
            .list_raw(owner, &query)
            .await
            .map_err(storage_failed)?;
        return Ok(Json(data).into_response());
    }
    let data = readings
        .store
        .list_aggregated(owner, granularity, &query)
        .await
        .map_err(storage_failed)?;
    Ok(Json(data).into_response())
}
