use std::{num::NonZeroU32, sync::Arc};

use axum::{
    Extension, Json, Router,
    extract::{Path, RawQuery, Request, State},
    http::{HeaderMap, Method, StatusCode},
    middleware::{self, Next},
    response::Response,
    routing::{get, patch, post},
};
use molecule_api::{
    bond::Registry,
    data_store::Page,
    i18n::{TranslateOptions, translate},
    middleware::{body::JsonBody, validation::query_values},
    resource::Error,
};
use molecule_api_auth::{Auth, AuthenticationError, ResourceUser};
use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

use crate::{
    PropertyStore,
    inputs::{ChildFields, ChildKind, PropertyFields},
    store::{Failure, FilterProperties, Mutation, Record},
};

#[derive(Clone)]
pub struct PropertyResource {
    store: PropertyStore,
    auth: Auth,
    registry: Arc<Registry>,
}

impl PropertyResource {
    pub fn new(store: PropertyStore, auth: Auth, registry: Arc<Registry>) -> Self {
        Self {
            store,
            auth,
            registry,
        }
    }

    pub fn router(&self) -> Router {
        let mut public = Router::new()
            .route("/properties", get(list))
            .route("/properties/{id}", get(read));
        let mut private = Router::new()
            .route("/properties", post(create))
            .route("/properties/{id}", patch(update).delete(delete));
        for (path, kind) in [
            ("/properties/{id}/units", ChildKind::Unit),
            ("/properties/{id}/photos", ChildKind::Photo),
            ("/properties/{id}/amenities", ChildKind::Amenity),
        ] {
            public = public.route(
                path,
                get(move |State(app), Path(id), headers: HeaderMap| {
                    list_children(app, id, headers, kind)
                }),
            );
            private = private.route(
                path,
                post(
                    move |State(app), Path(id), Extension(user), JsonBody { value, .. }| {
                        create_child(app, id, user, value, kind)
                    },
                ),
            );
        }
        public
            .merge(private.route_layer(middleware::from_fn_with_state(
                self.clone(),
                require_owner_session,
            )))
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

    fn failure(&self, error: Failure, operation: (&'static str, &'static str)) -> Error {
        let (status, key, fallback) = match error {
            Failure::Missing => (
                StatusCode::NOT_FOUND,
                "property.error.notFound",
                "Property not found",
            ),
            Failure::Forbidden => (
                StatusCode::FORBIDDEN,
                "property.error.forbidden",
                "You do not have access to this property",
            ),
            Failure::DuplicateAmenity => (
                StatusCode::CONFLICT,
                "property.error.amenityExists",
                "Amenity with this code already exists for this property",
            ),
            Failure::Invalid(invalid) => {
                let (key, fallback) = invalid.localized();
                (StatusCode::BAD_REQUEST, key, fallback)
            }
            Failure::Database => (StatusCode::INTERNAL_SERVER_ERROR, operation.0, operation.1),
        };
        self.error(status, key, fallback)
    }

    fn id(&self, value: &str) -> Result<Uuid, Error> {
        value.parse().map_err(|_| {
            self.error(
                StatusCode::NOT_FOUND,
                "property.error.notFound",
                "Property not found",
            )
        })
    }

    async fn viewer(&self, headers: &HeaderMap) -> Option<Uuid> {
        self.auth
            .verify_session(headers, &Method::GET)
            .await
            .ok()
            .map(|session| session.user_id)
    }
}

async fn require_owner_session(
    State(app): State<PropertyResource>,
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
                "property.error.unauthorized",
                "Unauthorized",
            ),
            AuthenticationError::Unavailable => app.error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "resource.error.unknownError",
                "Something went wrong.",
            ),
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    Ok(next.run(request).await)
}

async fn create(
    State(app): State<PropertyResource>,
    Extension(user): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<(StatusCode, Json<Record>), Error> {
    let operation = ("property.error.createFailed", "Failed to create property");
    let input = PropertyFields::parse(value, true)
        .map_err(|error| app.failure(Failure::Invalid(error), operation))?;
    let property = app
        .store
        .create(user.0, input)
        .await
        .map_err(|error| app.failure(error, operation))?;
    Ok((StatusCode::CREATED, Json(property)))
}

async fn read(
    State(app): State<PropertyResource>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Record>, Error> {
    let id = app.id(&id)?;
    let viewer = app.viewer(&headers).await;
    app.store.read(id, viewer).await.map(Json).map_err(|error| {
        app.failure(
            error,
            ("property.error.readFailed", "Failed to read property"),
        )
    })
}

async fn update(
    State(app): State<PropertyResource>,
    Path(id): Path<String>,
    Extension(user): Extension<ResourceUser>,
    JsonBody { value, .. }: JsonBody<Value>,
) -> Result<Json<Record>, Error> {
    let id = app.id(&id)?;
    let mutation = Mutation::Update(PropertyFields::parse(value, false).map(Box::new));
    app.store
        .change(id, user.0, mutation)
        .await
        .map(Json)
        .map_err(|error| {
            app.failure(
                error,
                ("property.error.updateFailed", "Failed to update property"),
            )
        })
}

async fn delete(
    State(app): State<PropertyResource>,
    Path(id): Path<String>,
    Extension(user): Extension<ResourceUser>,
) -> Result<StatusCode, Error> {
    let id = app.id(&id)?;
    app.store
        .change(id, user.0, Mutation::Delete)
        .await
        .map_err(|error| {
            app.failure(
                error,
                ("property.error.deleteFailed", "Failed to delete property"),
            )
        })?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Listing {
    data: Vec<Record>,
    page: u32,
    per_page: u32,
}

async fn list(
    State(app): State<PropertyResource>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Result<Json<Listing>, Error> {
    let default = NonZeroU32::new(20).expect("default page size is positive");
    let maximum = NonZeroU32::new(100).expect("maximum page size is positive");
    let filters = query_values(query.as_deref().unwrap_or_default());
    let field = |name| filters.get(name).and_then(Value::as_str);
    let first = |name| {
        filters.get(name).and_then(|value| {
            value
                .as_str()
                .or_else(|| value.as_array()?.first()?.as_str())
        })
    };
    let page = Page::from_query(None, first("page"), default, maximum)
        .offset
        .max(1);
    let mut window = Page::from_query(first("perPage"), None, default, maximum);
    window.offset = (page - 1).saturating_mul(window.limit.get());
    let data = app
        .store
        .list(FilterProperties {
            viewer: app.viewer(&headers).await,
            status: field("status"),
            kind: field("type"),
            city: field("city"),
            page: window,
        })
        .await
        .map_err(|error| {
            app.failure(
                error,
                ("property.error.listFailed", "Failed to list properties"),
            )
        })?;
    Ok(Json(Listing {
        data,
        page,
        per_page: window.limit.get(),
    }))
}

async fn list_children(
    app: PropertyResource,
    id: String,
    headers: HeaderMap,
    kind: ChildKind,
) -> Result<Json<Vec<Record>>, Error> {
    let id = app.id(&id)?;
    let viewer = app.viewer(&headers).await;
    let operation = match kind {
        ChildKind::Unit => (
            "property.error.listUnitsFailed",
            "Failed to list property units",
        ),
        ChildKind::Photo => (
            "property.error.listPhotosFailed",
            "Failed to list property photos",
        ),
        ChildKind::Amenity => (
            "property.error.listAmenitiesFailed",
            "Failed to list property amenities",
        ),
    };
    app.store
        .list_children(id, viewer, kind)
        .await
        .map(Json)
        .map_err(|error| app.failure(error, operation))
}

async fn create_child(
    app: PropertyResource,
    id: String,
    user: ResourceUser,
    body: Value,
    kind: ChildKind,
) -> Result<(StatusCode, Json<Record>), Error> {
    let id = app.id(&id)?;
    let operation = match kind {
        ChildKind::Unit => (
            "property.error.createUnitFailed",
            "Failed to create property unit",
        ),
        ChildKind::Photo => (
            "property.error.createPhotoFailed",
            "Failed to create property photo",
        ),
        ChildKind::Amenity => (
            "property.error.createAmenityFailed",
            "Failed to create property amenity",
        ),
    };
    let child = app
        .store
        .create_child(id, user.0, kind, ChildFields::parse(kind, body))
        .await
        .map_err(|error| app.failure(error, operation))?;
    Ok((StatusCode::CREATED, Json(child)))
}
