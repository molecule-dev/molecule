//! Typed JSON Web Token signing and verification through an explicit bond.

mod session;

pub use session::{
    AsyncJwtProvider, decode_session, set_async_provider, sign_session, sign_sync, verify_session,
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

/// Read `JWT_ALGORITHM` strictly, defaulting to `RS256` when unset or empty.
pub fn configured_algorithm(config: &dyn ConfigProvider) -> Result<Algorithm, JwtError> {
    match config.get("JWT_ALGORITHM") {
        Some(value) if !value.expose().trim().is_empty() => value.expose().trim().parse(),
        _ => Ok(Algorithm::RS256),
    }
}

/// Resolve `JWT_ALGORITHM` with TypeScript's resilient fallback to `RS256` on invalid values.
pub fn resolve_algorithm(value: Option<&str>) -> Algorithm {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .and_then(|value| value.parse().ok())
        .unwrap_or(Algorithm::RS256)
}

/// Parse a `jsonwebtoken` / `ms`-style timespan (e.g. `"60"`, `"-5"`, `"15m"`, `"1h"`, `"7d"`)
/// into whole signed seconds.
pub fn parse_timespan(input: &str) -> Result<i64, JwtError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(JwtError::InvalidClaims);
    }
    if let Ok(seconds) = trimmed.parse::<i64>() {
        return Ok(seconds);
    }
    let split = trimmed
        .find(|ch: char| ch.is_ascii_alphabetic() || ch.is_ascii_whitespace())
        .ok_or(JwtError::InvalidClaims)?;
    let number: f64 = trimmed[..split]
        .trim()
        .parse()
        .map_err(|_| JwtError::InvalidClaims)?;
    if !number.is_finite() {
        return Err(JwtError::InvalidClaims);
    }
    let unit = trimmed[split..].trim().to_ascii_lowercase();
    let multiplier = match unit.as_str() {
        "ms" | "msec" | "msecs" | "millisecond" | "milliseconds" => 0.001,
        "s" | "sec" | "secs" | "second" | "seconds" => 1.0,
        "m" | "min" | "mins" | "minute" | "minutes" => 60.0,
        "h" | "hr" | "hrs" | "hour" | "hours" => 3_600.0,
        "d" | "day" | "days" => 86_400.0,
        "w" | "week" | "weeks" => 604_800.0,
        "y" | "yr" | "yrs" | "year" | "years" => 31_557_600.0,
        _ => return Err(JwtError::InvalidClaims),
    };
    let seconds = (number * multiplier).trunc();
    if !seconds.is_finite() || seconds < (i64::MIN as f64) || seconds > (i64::MAX as f64) {
        return Err(JwtError::InvalidClaims);
    }
    Ok(seconds as i64)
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
    /// Signed offset in seconds from `iat` (supports zero and negative values such as `-5`).
    pub expires_in_seconds: Option<i64>,
    pub not_before: Option<Duration>,
    /// Signed offset in seconds from `iat` for `nbf`.
    pub not_before_seconds: Option<i64>,
    pub audience: Option<Vec<String>>,
    pub issuer: Option<String>,
    pub subject: Option<String>,
    pub jwt_id: Option<String>,
    pub key_id: Option<String>,
    pub token_type: Option<String>,
    /// Omit the automatically generated `iat` claim when `true`.
    pub no_timestamp: bool,
    /// Additional custom JOSE header fields serialized alongside `alg`, `kid`, and `typ`.
    pub extra_headers: Map<String, Value>,
}

impl SignOptions {
    pub fn with_expires_in_str(mut self, value: &str) -> Result<Self, JwtError> {
        self.expires_in_seconds = Some(parse_timespan(value)?);
        Ok(self)
    }

    pub fn with_not_before_str(mut self, value: &str) -> Result<Self, JwtError> {
        self.not_before_seconds = Some(parse_timespan(value)?);
        Ok(self)
    }
}

#[derive(Clone, Debug, Default)]
pub struct VerifyOptions {
    /// Restrict verification further within the algorithm chosen by the provider's key.
    pub algorithms: Option<Vec<Algorithm>>,
    pub audience: Option<Vec<String>>,
    pub issuer: Option<Vec<String>>,
    pub subject: Option<String>,
    pub jwt_id: Option<String>,
    pub nonce: Option<String>,
    pub max_age: Option<Duration>,
    pub clock_tolerance: Duration,
}

impl VerifyOptions {
    pub fn with_max_age_str(mut self, value: &str) -> Result<Self, JwtError> {
        let seconds = parse_timespan(value)?;
        if seconds < 0 {
            return Err(JwtError::InvalidClaims);
        }
        self.max_age = Some(Duration::from_secs(seconds as u64));
        Ok(self)
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Header {
    #[serde(rename = "alg")]
    pub algorithm: Algorithm,
    #[serde(rename = "kid", skip_serializing_if = "Option::is_none")]
    pub key_id: Option<String>,
    #[serde(rename = "typ", skip_serializing_if = "Option::is_none")]
    pub token_type: Option<String>,
    #[serde(flatten, default, skip_serializing_if = "Map::is_empty")]
    pub extra: Map<String, Value>,
}

/// Claims obtained after the provider has validated the signature and time bounds.
#[derive(Clone, Debug, PartialEq)]
pub struct VerifiedToken {
    pub header: Header,
    pub claims: Claims,
}

/// Unauthenticated metadata for diagnostics or choosing an already trusted key.
#[derive(Clone, Debug, PartialEq)]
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

/// Declare that an application expects a JWT provider bond before startup validation.
pub fn expect_jwt_bond(registry: &Registry) {
    registry.expect_bond(JWT);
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
