use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use molecule_api::{
    bond::Registry,
    permissions::{Context, PERMISSIONS},
    resource::Error,
};
use uuid::Uuid;

use crate::{Auth, AuthenticationError};

/// Authenticated owner installed in an Axum request's extensions.
#[derive(Clone, Copy)]
pub struct ResourceUser(pub Uuid);

/// Resolve a server-bonded `manage` grant for an authenticated resource caller.
pub async fn can_manage_resource(registry: &Registry, user: Uuid, resource: &str) -> bool {
    let Some(provider) = registry.get(PERMISSIONS) else {
        return false;
    };
    provider
        .can(
            &format!("user:{user}"),
            "manage",
            resource,
            Context::default(),
        )
        .await
        .unwrap_or(false)
}

/// Authenticate a resource request and make its trusted owner available to handlers.
pub async fn authenticate_resource(
    State(auth): State<Auth>,
    mut request: Request,
    next: Next,
) -> Result<Response, Error> {
    let session = auth
        .verify_session(request.headers(), request.method())
        .await
        .map_err(|error| match error {
            AuthenticationError::Unauthorized => Error::unauthorized(),
            AuthenticationError::Unavailable => {
                Error::failed("resource.error.unknownError", "Something went wrong.")
            }
        })?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user_id));
    Ok(next.run(request).await)
}
