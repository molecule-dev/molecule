use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use uuid::Uuid;

use crate::{Badge, Reputation, Score};

impl Reputation {
    /// Reputation and awarded badges are public profile information.
    pub fn router(&self) -> Router {
        Router::new()
            .route("/users/{id}/reputation", get(score))
            .route("/users/{id}/badges", get(badges))
            .with_state(self.clone())
    }
}

#[derive(Clone, Copy)]
struct Failure(StatusCode, &'static str, &'static str);

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"errorKey":self.1,"error":self.2}))).into_response()
    }
}

fn user_id(id: &str, failure: Failure) -> Result<Uuid, Failure> {
    if id.is_empty() {
        return Err(Failure(
            StatusCode::BAD_REQUEST,
            "reputation.error.missingUserId",
            "userId is required",
        ));
    }
    id.parse().map_err(|_| failure)
}

async fn score(
    State(reputation): State<Reputation>,
    Path(id): Path<String>,
) -> Result<Json<Score>, Failure> {
    let failure = Failure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "reputation.error.readFailed",
        "Failed to read reputation",
    );
    reputation
        .score(user_id(&id, failure)?)
        .await
        .map(Json)
        .map_err(|_| failure)
}

async fn badges(
    State(reputation): State<Reputation>,
    Path(id): Path<String>,
) -> Result<Json<Vec<Badge>>, Failure> {
    let failure = Failure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "reputation.error.badgesFailed",
        "Failed to list badges",
    );
    reputation
        .list_badges(user_id(&id, failure)?)
        .await
        .map(Json)
        .map_err(|_| failure)
}
