use std::time::Duration;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use molecule_api::{
    jwt::{
        Algorithm, Claims, JwtError, JwtProvider, SignOptions, UnverifiedToken, VerifiedToken,
        VerifyOptions,
    },
    secrets::SecretValue,
};

use crate::{JsonWebToken, token_size};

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
        self.0.sign(payload, options)
    }

    fn verify(&self, token: &str, options: VerifyOptions) -> Result<VerifiedToken, JwtError> {
        let verified = self.0.verify(token, options)?;
        let token_type = verified
            .header
            .token_type
            .as_deref()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !matches!(token_type.as_str(), "jwt" | "application/jwt") {
            return Err(JwtError::InvalidToken);
        }
        if !verified.claims.contains_key("iat") {
            return Err(JwtError::InvalidClaims);
        }
        Ok(verified)
    }

    fn decode_unverified(&self, token: &str) -> Result<UnverifiedToken, JwtError> {
        self.0.decode_unverified(token)
    }
}
