use std::sync::Arc;

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use molecule_api::{
    bond::Registry,
    permissions::{Context, PERMISSIONS},
    resource::Error,
};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{Auth, AuthenticationError};

/// Authenticated owner installed in an Axum request's extensions.
#[derive(Clone, Copy)]
pub struct ResourceUser(pub Uuid);

/// Additional claims verified by the session provider for this active user.
#[derive(Clone)]
pub struct VerifiedResourceClaims {
    user: Uuid,
    values: Arc<Map<String, Value>>,
}

impl VerifiedResourceClaims {
    pub fn get(&self, user: Uuid, name: &str) -> Option<&Value> {
        if self.user == user {
            self.values.get(name)
        } else {
            None
        }
    }
}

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
        .verified_credential(request.headers(), request.method())
        .await
        .map_err(|error| match error {
            AuthenticationError::Unauthorized => Error::unauthorized(),
            AuthenticationError::Unavailable => {
                Error::failed("resource.error.unknownError", "Something went wrong.")
            }
        })?;
    let user = session.claims.user_id;
    request.extensions_mut().insert(ResourceUser(user));
    request.extensions_mut().insert(VerifiedResourceClaims {
        user,
        values: Arc::new(session.claims.additional),
    });
    Ok(next.run(request).await)
}
