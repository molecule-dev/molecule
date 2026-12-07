//! Server-side verification of a client token issued by an external identity provider.

use std::{error::Error, fmt};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{
    bond::{Category, MissingBond, Registry},
    http::HttpError,
    secrets::SecretValue,
};

pub const EXTERNAL_AUTH: Category<dyn ExternalAuthProvider> = Category::new("external-auth");

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalUser {
    pub user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum ExternalAuthError {
    MissingProvider(MissingBond),
    MissingConfiguration(&'static str),
    Transport(HttpError),
}

impl From<HttpError> for ExternalAuthError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

impl fmt::Display for ExternalAuthError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider(error) => error.fmt(out),
            Self::MissingConfiguration(name) => {
                write!(out, "Required external auth setting '{name}' is missing.")
            }
            Self::Transport(error) => error.fmt(out),
        }
    }
}

impl Error for ExternalAuthError {}

#[async_trait]
pub trait ExternalAuthProvider: Send + Sync {
    /// A bad, expired, or unverifiable token returns no identity.
    async fn verify_user_token(
        &self,
        token: &SecretValue,
    ) -> Result<Option<ExternalUser>, ExternalAuthError>;
}

pub async fn verify_user_token(
    registry: &Registry,
    token: &SecretValue,
) -> Result<Option<ExternalUser>, ExternalAuthError> {
    registry
        .require(EXTERNAL_AUTH)
        .map_err(ExternalAuthError::MissingProvider)?
        .verify_user_token(token)
        .await
}
