//! Authenticated catalog of selectable AI models from active named providers.

use std::collections::BTreeSet;
use std::sync::Arc;

use axum::extract::State;
use axum::middleware;
use axum::routing::get;
use axum::{Extension, Json, Router};
use chrono::Utc;
use molecule_api::ai::AI;
use molecule_api::bond::Registry;
use molecule_api_auth::{Auth, ResourceUser, authenticate_resource};
use molecule_api_catalogs::models::{self, Model};
use serde::Serialize;

#[derive(Serialize)]
struct ModelList {
    models: Vec<Model>,
}

/// Mount the `/ai/models` route. The app supplies actual configured AI providers.
pub fn router(auth: Auth, bonds: Arc<Registry>) -> Router {
    Router::new()
        .route("/ai/models", get(list))
        .route_layer(middleware::from_fn_with_state(auth, authenticate_resource))
        .with_state(bonds)
}

async fn list(
    State(bonds): State<Arc<Registry>>,
    Extension(_user): Extension<ResourceUser>,
) -> Json<ModelList> {
    let active = bonds.named(AI);
    let names = active.keys().map(String::as_str).collect::<BTreeSet<_>>();
    let at = Utc::now();
    Json(ModelList {
        models: models::available(&names)
            .map(|model| model.effective_at(at))
            .collect(),
    })
}
