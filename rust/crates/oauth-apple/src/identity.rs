use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use http::{Method, header::ACCEPT};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header};
use molecule_api::{
    analytics::{BondFailure, BondFailures},
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_http::{ServiceClient, accepted, json, send};
use openssl::{bn::BigNum, rsa::Rsa};
use serde::Deserialize;
use serde_json::{Map, Value};
use tokio::sync::Mutex;

use crate::{APPLE_ISSUER, AppleOAuth, Result};

pub const JWKS_CACHE_TTL: Duration = Duration::from_secs(3600);
const ROTATION_COOLDOWN: Duration = Duration::from_secs(30);
const MAX_TOKEN_BYTES: usize = 16 * 1024;

#[derive(Clone, Deserialize)]
pub struct AppleJwk {
    pub kty: String,
    pub kid: String,
    pub n: String,
    pub e: String,
    pub alg: Option<String>,
    #[serde(rename = "use")]
    pub purpose: Option<String>,
}

impl AppleJwk {
    fn valid_for_identity(&self) -> bool {
        self.kty == "RSA"
            && self.alg.as_deref().is_none_or(|value| value == "RS256")
            && self.purpose.as_deref().is_none_or(|value| value == "sig")
    }
}

/// Convert Apple's public RSA JWK to a PEM public key.
pub fn jwk_to_pem(jwk: &AppleJwk) -> Result<String> {
    if !jwk.valid_for_identity() {
        return Err(HttpError::InvalidResponse);
    }
    let modulus = decode_component(&jwk.n)?;
    let exponent = decode_component(&jwk.e)?;
    let key =
        Rsa::from_public_components(modulus, exponent).map_err(|_| HttpError::InvalidResponse)?;
    let pem = key
        .public_key_to_pem()
        .map_err(|_| HttpError::InvalidResponse)?;
    String::from_utf8(pem).map_err(|_| HttpError::InvalidResponse)
}

fn decode_component(value: &str) -> Result<BigNum> {
    let bytes = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| HttpError::InvalidResponse)?;
    BigNum::from_slice(&bytes).map_err(|_| HttpError::InvalidResponse)
}

#[derive(Deserialize)]
struct KeyDocument {
    keys: Vec<AppleJwk>,
}

#[derive(Default)]
struct KeyCache {
    keys: BTreeMap<String, AppleJwk>,
    expires: Option<Instant>,
    retry_rotation: Option<Instant>,
}

pub(crate) struct AppleKeys {
    http: ServiceClient,
    cache: Mutex<KeyCache>,
}

impl AppleKeys {
    pub(crate) fn new(http: ServiceClient) -> Self {
        Self {
            http,
            cache: Mutex::default(),
        }
    }

    pub(crate) async fn clear(&self) {
        *self.cache.lock().await = KeyCache::default();
    }

    async fn fetch(&self, failures: Option<&BondFailures>) -> Result<BTreeMap<String, AppleJwk>> {
        let track_jwks = |error_name: &'static str, message: &'static str| {
            if let Some(failures) = failures {
                failures.track(BondFailure {
                    bond: "oauth-apple",
                    operation: "getJwks",
                    error_name,
                    message: Some(message),
                    detail: None,
                });
            }
        };
        let request = self
            .http
            .request(Method::GET, &["auth", "keys"])
            .inspect_err(|_| track_jwks("SigningKeyRequestError", "Signing key request failed"))?
            .header(ACCEPT, "application/json");
        let response = send(request)
            .await
            .inspect_err(|_| track_jwks("SigningKeyRequestError", "Signing key request failed"))?;
        let accepted_response = accepted(response)
            .inspect_err(|_| track_jwks("SigningKeyRequestError", "Signing key request failed"))?;
        let document: KeyDocument = json(accepted_response)
            .await
            .inspect_err(|_| track_jwks("SigningKeyRequestError", "Signing key request failed"))?;
        let keys = document
            .keys
            .into_iter()
            .filter(|key| !key.kid.is_empty() && key.valid_for_identity())
            .map(|key| (key.kid.clone(), key))
            .collect::<BTreeMap<_, _>>();
        if keys.is_empty() {
            track_jwks("Error", "Signing key response has no keys");
            return Err(HttpError::InvalidResponse);
        }
        Ok(keys)
    }

    async fn snapshot(
        &self,
        force_refresh: bool,
        expected_kid: Option<&str>,
        failures: Option<&BondFailures>,
    ) -> Result<BTreeMap<String, AppleJwk>> {
        let mut cache = self.cache.lock().await;
        let now = Instant::now();
        let current = cache.expires.is_some_and(|expires| expires > now);
        let miss = expected_kid.is_some_and(|kid| !cache.keys.contains_key(kid));
        let may_rotate = cache.retry_rotation.is_none_or(|next| next <= now);
        if !current || may_rotate && (force_refresh || miss) {
            if current {
                cache.retry_rotation = Some(now + ROTATION_COOLDOWN);
            }
            cache.keys = self.fetch(failures).await?;
            cache.expires = Some(Instant::now() + JWKS_CACHE_TTL);
        }
        Ok(cache.keys.clone())
    }

    pub(crate) async fn verify(
        &self,
        token: &SecretValue,
        audience: &str,
        failures: Option<&BondFailures>,
    ) -> Result<Map<String, Value>> {
        let track_verify = || {
            if let Some(failures) = failures {
                failures.track(BondFailure {
                    bond: "oauth-apple",
                    operation: "verifyIdToken",
                    error_name: "Error",
                    message: Some("ID token validation failed"),
                    detail: None,
                });
            }
        };
        let token = token.expose();
        if token.is_empty() || token.len() > MAX_TOKEN_BYTES {
            track_verify();
            return Err(HttpError::InvalidRequest);
        }
        let header = decode_header(token).map_err(|_| {
            track_verify();
            HttpError::InvalidRequest
        })?;
        let kid = header
            .kid
            .as_deref()
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                track_verify();
                HttpError::InvalidRequest
            })?;
        if header.alg != Algorithm::RS256 {
            track_verify();
            return Err(HttpError::InvalidRequest);
        }
        // JWKS fetch errors are already tracked under `getJwks`; do not double-track as `verifyIdToken`.
        let keys = self.snapshot(false, Some(kid), failures).await?;
        let jwk = keys.get(kid).ok_or_else(|| {
            track_verify();
            HttpError::InvalidRequest
        })?;
        let key = DecodingKey::from_rsa_components(&jwk.n, &jwk.e).map_err(|_| {
            track_verify();
            HttpError::InvalidResponse
        })?;
        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_audience(&[audience]);
        validation.set_issuer(&[APPLE_ISSUER]);
        validation.set_required_spec_claims(&["exp", "aud", "sub", "iss"]);
        validation.leeway = 0;
        validation.validate_nbf = true;
        let mut claims = decode::<Map<String, Value>>(token, &key, &validation)
            .map_err(|_| {
                track_verify();
                HttpError::InvalidRequest
            })?
            .claims;
        if claims
            .get("sub")
            .and_then(Value::as_str)
            .is_none_or(|value| value.trim().is_empty())
            || claims
                .get("iat")
                .and_then(Value::as_f64)
                .is_none_or(|value| !value.is_finite())
        {
            track_verify();
            return Err(HttpError::InvalidRequest);
        }
        for key in [
            "access_token",
            "refresh_token",
            "id_token",
            "authorization_code",
            "client_secret",
        ] {
            claims.remove(key);
        }
        Ok(claims)
    }
}

impl AppleOAuth {
    /// Read cached public Apple signing keys, allowing one bounded refresh on rotation.
    pub async fn get_apple_jwks(
        &self,
        refresh_on_miss: bool,
    ) -> Result<BTreeMap<String, AppleJwk>> {
        self.keys
            .snapshot(refresh_on_miss, None, self.failures.as_deref())
            .await
    }
}
