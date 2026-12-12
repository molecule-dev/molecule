//! Owner-scoped application projects and atomic configuration updates.

mod model;
mod store;

use std::sync::Arc;

use axum::{
    Extension, Json, Router,
    extract::{Path, Request, State},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use molecule_api::{
    analytics::{ANALYTICS, Event},
    bond::Registry,
    i18n::{TranslateOptions, translate},
    middleware::body::{BodyRejection, JsonBody},
    resource::Error,
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde_json::{Value, json};
use uuid::Uuid;

pub use model::{BrandingSource, BrandingSpec, Project, ProjectType, SandboxStatus};
pub use store::{Dialect, ProjectStore};

use model::{NewProject, Patch};

#[derive(Clone)]
pub struct Projects {
    store: ProjectStore,
    auth: Auth,
    registry: Arc<Registry>,
}

impl Projects {
    pub fn new(store: ProjectStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/projects", get(list).post(create))
            .route("/projects/{id}", get(get_one).patch(update).delete(remove))
            .route_layer(middleware::from_fn_with_state(self.clone(), authenticate))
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

    fn forbidden(&self) -> Error {
        self.error(
            StatusCode::FORBIDDEN,
            "project.error.forbidden",
            "Access denied",
        )
    }

    fn internal(&self, key: &'static str, fallback: &'static str) -> Error {
        self.error(StatusCode::INTERNAL_SERVER_ERROR, key, fallback)
    }

    fn invalid_type(&self) -> Error {
        self.error(StatusCode::BAD_REQUEST,"project.error.invalidType",
            "Unsupported projectType; expected one of: api, app, full-stack, static, status-page, status-page-edge")
    }

    fn track(&self, event: Event) {
        if let Some(analytics) = self.registry.get(ANALYTICS) {
            tokio::spawn(async move {
                let _ = analytics.track(event).await;
            });
        }
    }
}

async fn authenticate(
    State(app): State<Projects>,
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
                "user.error.unauthorized",
                "Unauthorized",
            ),
            AuthenticationError::Unavailable => {
                app.internal("resource.error.unknownError", "Something went wrong.")
            }
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    let mut response = next.run(request).await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    Ok(response)
}

async fn list(
    State(app): State<Projects>,
    Extension(user): Extension<ResourceUser>,
) -> Result<Json<Vec<Project>>, Error> {
    app.store
        .list(user.0)
        .await
        .map(Json)
        .map_err(|_| app.internal("project.error.listFailed", "Failed to list projects"))
}

async fn create(
    State(app): State<Projects>,
    Extension(user): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Project>), Error> {
    let absent = |value: &Value| value.is_null() || value.as_str() == Some("");
    if absent(&value["name"]) || absent(&value["projectType"]) {
        return Err(app.error(
            StatusCode::BAD_REQUEST,
            "project.error.nameAndTypeRequired",
            "Name and project type are required",
        ));
    }
    if serde_json::from_value::<ProjectType>(value["projectType"].clone()).is_err() {
        return Err(app.invalid_type());
    }
    let input: NewProject = serde_json::from_value(value).map_err(|_| {
        app.error(
            StatusCode::BAD_REQUEST,
            "project.error.nameAndTypeRequired",
            "Name and project type are required",
        )
    })?;
    let properties = [
        ("projectType".to_owned(), json!(input.project_type)),
        ("framework".to_owned(), json!(input.framework)),
        ("template".to_owned(), json!(input.template)),
        (
            "packages".to_owned(),
            json!(
                input
                    .packages
                    .iter()
                    .take(10)
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(",")
            ),
        ),
    ]
    .into_iter()
    .collect();
    let created = app
        .store
        .create(user.0, input)
        .await
        .map_err(|_| app.internal("project.error.createFailed", "Failed to create project"))?;
    app.track(Event {
        name: "project.created".to_owned(),
        user_id: Some(user.0.to_string()),
        properties: Some(properties),
        ..Event::default()
    });
    Ok((StatusCode::CREATED, Json(created)))
}

async fn get_one(
    State(app): State<Projects>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<Json<Project>, Error> {
    let id = id.parse().map_err(|_| app.forbidden())?;
    app.store
        .get(user.0, id)
        .await
        .map_err(|_| app.forbidden())?
        .map(Json)
        .ok_or_else(|| app.forbidden())
}

async fn update(
    State(app): State<Projects>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
    body: Result<JsonBody<Patch>, BodyRejection>,
) -> Result<Json<Project>, Response> {
    let id = id.parse().map_err(|_| app.forbidden().into_response())?;
    let patch = match body {
        Ok(body) => body.value,
        Err(error) => {
            if app.store.get(user.0, id).await.ok().flatten().is_none() {
                return Err(app.forbidden().into_response());
            }
            return Err(match error {
                BodyRejection::InvalidField { field, .. } if field == "projectType" => {
                    app.invalid_type().into_response()
                }
                other => other.into_response(),
            });
        }
    };
    app.store
        .update(user.0, id, patch)
        .await
        .map_err(|_| {
            app.internal("project.error.updateFailed", "Failed to update project")
                .into_response()
        })?
        .map(Json)
        .ok_or_else(|| app.forbidden().into_response())
}

async fn remove(
    State(app): State<Projects>,
    Extension(user): Extension<ResourceUser>,
    Path(id): Path<String>,
) -> Result<StatusCode, Error> {
    let id: Uuid = id.parse().map_err(|_| app.forbidden())?;
    let found = app
        .store
        .remove(user.0, id)
        .await
        .map_err(|_| app.internal("project.error.deleteFailed", "Failed to delete project"))?;
    if !found {
        return Err(app.forbidden());
    }
    app.track(Event {
        name: "project.deleted".to_owned(),
        user_id: Some(user.0.to_string()),
        properties: Some([("projectId".to_owned(), json!(id))].into_iter().collect()),
        ..Event::default()
    });
    Ok(StatusCode::NO_CONTENT)
}
