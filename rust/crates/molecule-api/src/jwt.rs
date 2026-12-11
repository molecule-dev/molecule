//! Typed JSON Web Token signing and verification through an explicit bond.

mod session;

pub use session::{
    AsyncJwtProvider, decode_session, set_async_provider, sign_session, verify_session,
};

use std::{fmt, str::FromStr, sync::Arc, time::Duration};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::{AlreadyBonded, Category, Registry};
use crate::config::ConfigProvider;

pub const JWT: Category<dyn JwtProvider> = Category::new("jwt");
pub const DEFAULT_EXPIRES_IN: Duration = Duration::from_secs(7 * 24 * 60 * 60);
pub const DEFAULT_REFRESH_WINDOW: Duration = Duration::from_secs(60 * 60);

/// Read the default JWT lifetime in whole seconds, with the seven-day fallback.
pub fn configured_expiry(config: &dyn ConfigProvider) -> Result<Duration, JwtError> {
    configured_seconds(config, "JWT_EXPIRES_TIME", DEFAULT_EXPIRES_IN)
}

/// Read the JWT refresh window in whole seconds, with the one-hour fallback.
pub fn configured_refresh_window(config: &dyn ConfigProvider) -> Result<Duration, JwtError> {
    configured_seconds(config, "JWT_REFRESH_TIME", DEFAULT_REFRESH_WINDOW)
}

fn configured_seconds(
    config: &dyn ConfigProvider,
    key: &str,
    default: Duration,
) -> Result<Duration, JwtError> {
    let Some(value) = config.get(key) else {
        return Ok(default);
    };
    let seconds = value.expose().trim();
    if seconds.is_empty() {
        return Ok(default);
    }
    match seconds.parse::<u32>() {
        Ok(0) => Ok(default),
        Ok(seconds) => Ok(Duration::from_secs(u64::from(seconds))),
        Err(_) => Err(JwtError::InvalidClaims),
    }
}

pub type Claims = Map<String, Value>;

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub enum Algorithm {
    HS256,
    HS384,
    HS512,
    #[default]
    RS256,
    RS384,
    RS512,
    ES256,
    ES384,
    ES512,
    PS256,
    PS384,
    PS512,
}

impl FromStr for Algorithm {
    type Err = JwtError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "HS256" => Ok(Self::HS256),
            "HS384" => Ok(Self::HS384),
            "HS512" => Ok(Self::HS512),
            "RS256" => Ok(Self::RS256),
            "RS384" => Ok(Self::RS384),
            "RS512" => Ok(Self::RS512),
            "ES256" => Ok(Self::ES256),
            "ES384" => Ok(Self::ES384),
            "ES512" => Ok(Self::ES512),
            "PS256" => Ok(Self::PS256),
            "PS384" => Ok(Self::PS384),
            "PS512" => Ok(Self::PS512),
            _ => Err(JwtError::UnsupportedAlgorithm),
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct SignOptions {
    pub expires_in: Option<Duration>,
    pub not_before: Option<Duration>,
    pub audience: Option<Vec<String>>,
    pub issuer: Option<String>,
    pub subject: Option<String>,
    pub jwt_id: Option<String>,
    pub key_id: Option<String>,
    pub token_type: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct VerifyOptions {
    /// Restrict verification further within the algorithm chosen by the provider's key.
    pub algorithms: Option<Vec<Algorithm>>,
    pub audience: Option<Vec<String>>,
    pub issuer: Option<Vec<String>>,
    pub subject: Option<String>,
    pub max_age: Option<Duration>,
    pub clock_tolerance: Duration,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Header {
    #[serde(rename = "alg")]
    pub algorithm: Algorithm,
    #[serde(rename = "kid", skip_serializing_if = "Option::is_none")]
    pub key_id: Option<String>,
    #[serde(rename = "typ", skip_serializing_if = "Option::is_none")]
    pub token_type: Option<String>,
}

/// Claims obtained after the provider has validated the signature and time bounds.
pub struct VerifiedToken {
    pub header: Header,
    pub claims: Claims,
}

/// Unauthenticated metadata for diagnostics or choosing an already trusted key.
pub struct UnverifiedToken {
    pub header: Header,
    pub claims: Claims,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum JwtError {
    MissingProvider,
    AsyncRequired,
    InvalidKey,
    UnsupportedAlgorithm,
    InvalidClaims,
    InvalidToken,
    Expired,
    TooEarly,
}

impl fmt::Display for JwtError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::MissingProvider => "JWT provider is not configured",
            Self::AsyncRequired => {
                "the active JWT provider requires asynchronous session operations"
            }
            Self::InvalidKey => "JWT key does not satisfy the selected algorithm",
            Self::UnsupportedAlgorithm => "JWT signature algorithm is unavailable",
            Self::InvalidClaims => "JWT claims or claim restrictions are invalid",
            Self::InvalidToken => "JWT could not be verified",
            Self::Expired => "JWT has expired",
            Self::TooEarly => "JWT is not yet valid",
        })
    }
}

impl std::error::Error for JwtError {}

#[async_trait]
pub trait JwtProvider: Send + Sync {
    fn sign(&self, payload: Claims, options: SignOptions) -> Result<String, JwtError>;
    fn verify(&self, token: &str, options: VerifyOptions) -> Result<VerifiedToken, JwtError>;
    fn decode_unverified(&self, token: &str) -> Result<UnverifiedToken, JwtError>;

    async fn sign_session(
        &self,
        payload: Claims,
        options: SignOptions,
    ) -> Result<String, JwtError> {
        self.sign(payload, options)
    }

    async fn verify_session(
        &self,
        token: &str,
        options: VerifyOptions,
    ) -> Result<VerifiedToken, JwtError> {
        self.verify(token, options)
    }
}

pub fn set_provider(
    registry: &Registry,
    provider: Arc<dyn JwtProvider>,
) -> Result<(), AlreadyBonded> {
    registry.register(JWT, provider).map(|_| ())
}

pub fn get_provider(registry: &Registry) -> Result<Arc<dyn JwtProvider>, JwtError> {
    registry.require(JWT).map_err(|_| JwtError::MissingProvider)
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.is_bonded(JWT)
}

pub fn sign(
    registry: &Registry,
    payload: Claims,
    options: SignOptions,
) -> Result<String, JwtError> {
    get_provider(registry)?.sign(payload, options)
}

pub fn verify(
    registry: &Registry,
    token: &str,
    options: VerifyOptions,
) -> Result<VerifiedToken, JwtError> {
    get_provider(registry)?.verify(token, options)
}

pub fn decode_unverified(registry: &Registry, token: &str) -> Result<UnverifiedToken, JwtError> {
    get_provider(registry)?.decode_unverified(token)
}
