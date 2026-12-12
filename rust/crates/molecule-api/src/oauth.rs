//! Server-side OAuth authorization-code provider contracts.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::Category;
use crate::http::HttpError;

pub const OAUTH: Category<dyn OAuthProvider> = Category::new("oauth");

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum PkceMethod {
    #[default]
    S256,
    Plain,
}

impl PkceMethod {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::S256 => "S256",
            Self::Plain => "plain",
        }
    }
}

pub struct AuthorizeParams<'a> {
    pub redirect_uri: Option<&'a str>,
    pub state: &'a str,
    pub code_challenge: Option<&'a str>,
    pub code_challenge_method: PkceMethod,
}

pub struct VerifyParams<'a> {
    pub code: &'a str,
    pub code_verifier: Option<&'a str>,
    pub redirect_uri: Option<&'a str>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthUserProps {
    pub username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bio: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// A provider must establish mailbox ownership before setting this field to true.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email_verified: Option<bool>,
    pub oauth_server: String,
    pub oauth_id: String,
    pub oauth_data: Map<String, Value>,
}

#[async_trait]
pub trait OAuthProvider: Send + Sync {
    fn server_name(&self) -> &'static str;

    /// Build the public redirect. The caller owns generating and checking session state and PKCE.
    fn authorize_url(&self, _params: AuthorizeParams<'_>) -> Result<Option<String>, HttpError> {
        Ok(None)
    }

    /// Return `None` when the external service rejects the supplied authorization code.
    async fn verify(&self, params: VerifyParams<'_>) -> Result<Option<OAuthUserProps>, HttpError>;
}
