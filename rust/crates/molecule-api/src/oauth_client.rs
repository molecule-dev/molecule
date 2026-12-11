//! Contracts for clients consuming external OAuth-protected APIs.

use std::collections::BTreeMap;
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use http::{HeaderMap, HeaderValue};
use serde_json::Value;
use url::Url;

use crate::bond::Category;
use crate::http::HttpError;
use crate::oauth::PkceMethod;
use crate::secrets::SecretValue;

pub const OAUTH_CLIENT: Category<dyn OAuthClient> = Category::new("oauth-client");

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum GrantType {
    AuthorizationCode,
    ClientCredentials,
    RefreshToken,
}

impl GrantType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AuthorizationCode => "authorization_code",
            Self::ClientCredentials => "client_credentials",
            Self::RefreshToken => "refresh_token",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ResponseType {
    Code,
    Token,
}

pub struct Config {
    pub id: String,
    pub client_id: String,
    pub client_secret: SecretValue,
    pub authorization_url: Url,
    pub token_url: Url,
    pub revocation_url: Option<Url>,
    pub redirect_uri: Url,
    pub scopes: Vec<String>,
    pub scope_delimiter: Option<String>,
}

#[derive(Debug)]
pub struct Tokens {
    pub access_token: SecretValue,
    pub refresh_token: Option<SecretValue>,
    pub token_type: String,
    pub expires_in: Option<Duration>,
    pub expires_at: Option<DateTime<Utc>>,
    pub scope: Option<String>,
}

#[derive(Default)]
pub struct AuthorizeOptions {
    pub state: Option<String>,
    pub code_challenge: Option<String>,
    pub code_challenge_method: PkceMethod,
    pub additional_params: BTreeMap<String, String>,
}

#[derive(Default)]
pub struct ExchangeOptions {
    pub code_verifier: Option<SecretValue>,
    pub additional_params: BTreeMap<String, String>,
}

#[derive(Clone, Copy, Debug, Default)]
pub enum HttpMethod {
    #[default]
    Get,
    Post,
    Put,
    Patch,
    Delete,
}

impl From<HttpMethod> for http::Method {
    fn from(method: HttpMethod) -> Self {
        match method {
            HttpMethod::Get => Self::GET,
            HttpMethod::Post => Self::POST,
            HttpMethod::Put => Self::PUT,
            HttpMethod::Patch => Self::PATCH,
            HttpMethod::Delete => Self::DELETE,
        }
    }
}

pub enum RequestBody {
    Text(String),
    Json(Value),
}

#[derive(Default)]
pub struct RequestOptions {
    pub method: HttpMethod,
    pub headers: HeaderMap,
    pub body: Option<RequestBody>,
    pub content_type: Option<HeaderValue>,
}

pub enum ResponseBody {
    Text(String),
    Json(Value),
}

#[async_trait]
pub trait OAuthClient: Send + Sync {
    fn authorize_url(&self, config: &Config, options: AuthorizeOptions) -> Result<Url, HttpError>;
    async fn get_token(
        &self,
        config: &Config,
        code: &SecretValue,
        options: ExchangeOptions,
    ) -> Result<Tokens, HttpError>;
    async fn refresh_token(
        &self,
        config: &Config,
        refresh_token: &SecretValue,
    ) -> Result<Tokens, HttpError>;
    async fn request(
        &self,
        tokens: &Tokens,
        url: &Url,
        options: RequestOptions,
    ) -> Result<ResponseBody, HttpError>;
    async fn revoke_token(&self, config: &Config, token: &SecretValue) -> Result<(), HttpError>;
}
