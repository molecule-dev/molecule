use std::time::Duration;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use molecule_api::{
    jwt::{
        Algorithm, Claims, JwtError, JwtProvider, SignOptions, UnverifiedToken, VerifiedToken,
        VerifyOptions,
    },
    secrets::SecretValue,
};
use serde_json::Value;

use crate::{JsonWebToken, NumericDates, token_size};

const MAX_EXPIRY_SECONDS: u64 = (1 << 53) - 1;

/// HS256 session tokens compatible with the Web Crypto provider.
pub struct WebCryptoJwt(JsonWebToken);

impl WebCryptoJwt {
    pub fn new(secret: &SecretValue, expires_in_seconds: Option<u64>) -> Result<Self, JwtError> {
        let mut provider = JsonWebToken::hmac(Algorithm::HS256, secret.expose().as_bytes())?;
        if let Some(seconds) = expires_in_seconds {
            if !(1..=MAX_EXPIRY_SECONDS).contains(&seconds) {
                return Err(JwtError::InvalidClaims);
            }
            provider = provider.with_expiry(Duration::from_secs(seconds))?;
        }
        Ok(Self(provider))
    }

    /// Decode only the JSON payload for inspection. The claims remain unauthenticated.
    pub fn decode_claims(&self, token: &str) -> Option<Claims> {
        token_size(token).ok()?;
        let (_, payload_and_signature) = token.split_once('.')?;
        let (payload, signature) = payload_and_signature.split_once('.')?;
        if payload.is_empty() || signature.contains('.') {
            return None;
        }
        let bytes = URL_SAFE_NO_PAD.decode(payload).ok()?;
        serde_json::from_slice(&bytes).ok()
    }
}

impl JwtProvider for WebCryptoJwt {
    fn sign(&self, mut payload: Claims, mut options: SignOptions) -> Result<String, JwtError> {
        if options
            .token_type
            .as_deref()
            .is_some_and(|kind| kind != "JWT")
        {
            return Err(JwtError::InvalidClaims);
        }
        options.token_type = Some("JWT".to_owned());
        payload.remove("iat");
        payload.remove("exp");
        self.0
            .sign_with_dates(payload, options, NumericDates::JsonNumbers)
    }

    fn verify(&self, token: &str, options: VerifyOptions) -> Result<VerifiedToken, JwtError> {
        let verified = self
            .0
            .verify_with_dates(token, options, NumericDates::JsonNumbers)?;
        let token_type = verified
            .header
            .token_type
            .as_deref()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !matches!(token_type.as_str(), "jwt" | "application/jwt") {
            return Err(JwtError::InvalidToken);
        }
        Ok(verified)
    }

    fn decode_unverified(&self, token: &str) -> Result<UnverifiedToken, JwtError> {
        self.0.decode_unverified(token)
    }
}

pub(super) fn validate_numeric_dates(claims: &Claims) -> Result<(), JwtError> {
    let _ = required_date(claims, "iat")?;
    let _ = required_date(claims, "exp")?;
    let _ = optional_date(claims, "nbf")?;
    Ok(())
}

pub(super) fn validate_times(claims: &Claims, options: &VerifyOptions) -> Result<(), JwtError> {
    let now = Utc::now().timestamp() as f64;
    let tolerance = options
        .clock_tolerance
        .min(Duration::from_secs(300))
        .as_secs_f64();
    let issued = required_date(claims, "iat")?;
    let expires = required_date(claims, "exp")?;
    if optional_date(claims, "nbf")?.is_some_and(|not_before| not_before > now + tolerance) {
        return Err(JwtError::TooEarly);
    }
    if expires <= now - tolerance {
        return Err(JwtError::Expired);
    }
    if let Some(max_age) = options.max_age {
        let age = now - issued;
        if age < -tolerance {
            return Err(JwtError::TooEarly);
        }
        if age >= max_age.as_secs_f64() + tolerance {
            return Err(JwtError::Expired);
        }
    }
    Ok(())
}

fn required_date(claims: &Claims, key: &str) -> Result<f64, JwtError> {
    optional_date(claims, key)?.ok_or(JwtError::InvalidClaims)
}

fn optional_date(claims: &Claims, key: &str) -> Result<Option<f64>, JwtError> {
    claims
        .get(key)
        .map(|value| {
            Value::as_f64(value)
                .filter(|date| date.is_finite())
                .ok_or(JwtError::InvalidClaims)
        })
        .transpose()
}
