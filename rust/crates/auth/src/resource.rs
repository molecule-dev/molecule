use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method};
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
    /// User whose active session supplied these signed claims.
    pub fn user(&self) -> Uuid {
        self.user
    }

    pub fn get(&self, user: Uuid, name: &str) -> Option<&Value> {
        if self.user == user {
            self.values.get(name)
        } else {
            None
        }
    }

    /// Evaluate the shared resource admin claims for the same authenticated user.
    pub fn grants_admin(&self, user: Uuid, permission: &str) -> bool {
        if self.user != user {
            return false;
        }
        let includes = |key, permitted: &[&str]| {
            self.values
                .get(key)
                .and_then(Value::as_array)
                .is_some_and(|values| {
                    values
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|value| permitted.contains(&value))
                })
        };
        self.values.get("isAdmin").and_then(Value::as_bool) == Some(true)
            || self.values.get("role").and_then(Value::as_str) == Some("admin")
            || includes("roles", &["admin"])
            || includes("permissions", &["admin", permission])
    }
}

impl Auth {
    /// Verify a request's session and return claims tied to its active device and user.
    pub async fn verify_resource_session(
        &self,
        headers: &HeaderMap,
        method: &Method,
    ) -> Result<VerifiedResourceClaims, AuthenticationError> {
        let session = self.verified_credential(headers, method).await?;
        Ok(VerifiedResourceClaims {
            user: session.claims.user_id,
            values: Arc::new(session.claims.additional),
        })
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
        .verify_resource_session(request.headers(), request.method())
        .await?;
    request
        .extensions_mut()
        .insert(ResourceUser(session.user()));
    request.extensions_mut().insert(session);
    Ok(next.run(request).await)
}

impl From<AuthenticationError> for Error {
    fn from(error: AuthenticationError) -> Self {
        match error {
            AuthenticationError::Unauthorized => Error::unauthorized(),
            AuthenticationError::Unavailable => {
                Error::failed("resource.error.unknownError", "Something went wrong.")
            }
        }
    }
}
