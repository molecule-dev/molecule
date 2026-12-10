//! JWTs with algorithm-pinned keys, bounded inputs, and verified standard claims.

mod es512;
mod keys;
mod webcrypto;

use std::{path::Path, time::Duration};

use chrono::Utc;
use jsonwebtoken::{
    Algorithm as Native, DecodingKey, EncodingKey, Header as NativeHeader, Validation,
    dangerous::insecure_decode,
    decode, decode_header, encode,
    errors::{Error as NativeError, ErrorKind},
};
use molecule_api::{
    config::ConfigProvider,
    jwt::{
        Algorithm, Claims, DEFAULT_EXPIRES_IN, Header, JwtError, JwtProvider, SignOptions,
        UnverifiedToken, VerifiedToken, VerifyOptions, configured_expiry,
    },
    secrets::SecretValue,
};
use rsa::{
    RsaPrivateKey, RsaPublicKey,
    pkcs1::{DecodeRsaPrivateKey, DecodeRsaPublicKey},
    pkcs8::{DecodePrivateKey, DecodePublicKey},
    traits::PublicKeyParts,
};
use serde_json::{Value, json};

pub use keys::RsaKeyPair;
pub use webcrypto::WebCryptoJwt;

const MAX_TOKEN_BYTES: usize = 16 * 1024;
const MAX_KEY_BYTES: usize = 16 * 1024;
const MIN_RSA_BITS: usize = 2048;

pub struct JsonWebToken {
    algorithm: Algorithm,
    keys: KeyMaterial,
    expires_in: Duration,
}

enum KeyMaterial {
    Native {
        signer: Option<EncodingKey>,
        verifier: DecodingKey,
    },
    Es512(Box<es512::Es512>),
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum NumericDates {
    WholeSeconds,
    JsonNumbers,
}

impl JsonWebToken {
    pub fn hmac(algorithm: Algorithm, secret: &[u8]) -> Result<Self, JwtError> {
        let minimum = match algorithm {
            Algorithm::HS256 => 32,
            Algorithm::HS384 => 48,
            Algorithm::HS512 => 64,
            _ => return Err(JwtError::InvalidKey),
        };
        if !(minimum..=MAX_KEY_BYTES).contains(&secret.len()) || secret.starts_with(b"-----BEGIN") {
            return Err(JwtError::InvalidKey);
        }
        Ok(Self {
            algorithm,
            keys: KeyMaterial::Native {
                signer: Some(EncodingKey::from_secret(secret)),
                verifier: DecodingKey::from_secret(secret),
            },
            expires_in: DEFAULT_EXPIRES_IN,
        })
    }

    /// Load an RSA key pair and check that its public key matches the signer.
    /// An omitted public key is derived from the provided private key.
    pub fn rsa(
        algorithm: Algorithm,
        private: Option<&str>,
        public: Option<&str>,
    ) -> Result<Self, JwtError> {
        if !matches!(
            algorithm,
            Algorithm::RS256
                | Algorithm::RS384
                | Algorithm::RS512
                | Algorithm::PS256
                | Algorithm::PS384
                | Algorithm::PS512
        ) {
            return Err(JwtError::InvalidKey);
        }
        if private.is_some_and(|pem| pem.len() > MAX_KEY_BYTES)
            || public.is_some_and(|pem| pem.len() > MAX_KEY_BYTES)
        {
            return Err(JwtError::InvalidKey);
        }
        let private_unescaped = private.and_then(keys::unescape_pem);
        let public_unescaped = public.and_then(keys::unescape_pem);
        let private = private_unescaped
            .as_ref()
            .map(|pem| pem.as_str())
            .or(private);
        let public = public_unescaped.as_ref().map(|pem| pem.as_str()).or(public);
        let signer = private.map(parse_private).transpose()?;
        let mut public = public.map(parse_public).transpose()?;
        if let Some(signer) = &signer {
            let derived = signer.to_public_key();
            if public.as_ref().is_some_and(|public| *public != derived) {
                return Err(JwtError::InvalidKey);
            }
            public = Some(derived);
        }
        let public = public.ok_or(JwtError::InvalidKey)?;
        if public.n().bits() < MIN_RSA_BITS {
            return Err(JwtError::InvalidKey);
        }
        let signer = private
            .map(|value| EncodingKey::from_rsa_pem(value.as_bytes()))
            .transpose()
            .map_err(|_| JwtError::InvalidKey)?;
        Ok(Self {
            algorithm,
            keys: KeyMaterial::Native {
                signer,
                verifier: DecodingKey::from_rsa_raw_components(
                    &public.n().to_bytes_be(),
                    &public.e().to_bytes_be(),
                ),
            },
            expires_in: DEFAULT_EXPIRES_IN,
        })
    }

    /// Resolve a configured RSA signer from inline PEM or `JWT_KEYS_DIR/{NODE_ENV}`.
    /// An omitted public key is derived, and invalid explicit configuration fails startup.
    pub fn configured_rsa(config: &dyn ConfigProvider) -> Result<Option<Self>, JwtError> {
        Self::configured_key_source(config, false)
    }

    /// Resolve the configured RSA or elliptic-curve signer from inline or mounted PEM keys.
    /// Elliptic-curve configuration requires a matching public key.
    pub fn configured_asymmetric(config: &dyn ConfigProvider) -> Result<Option<Self>, JwtError> {
        Self::configured_key_source(config, true)
    }

    fn configured_key_source(
        config: &dyn ConfigProvider,
        elliptic_curves: bool,
    ) -> Result<Option<Self>, JwtError> {
        let private = config
            .get("JWT_PRIVATE_KEY")
            .filter(|key| !key.expose().is_empty());
        let public = config
            .get("JWT_PUBLIC_KEY")
            .filter(|key| !key.expose().is_empty());
        let directory = config
            .get("JWT_KEYS_DIR")
            .filter(|path| !path.expose().is_empty());
        if private.is_none() && directory.is_none() {
            return if public.is_some() {
                Err(JwtError::InvalidKey)
            } else {
                Ok(None)
            };
        }
        let algorithm = config
            .get("JWT_ALGORITHM")
            .filter(|value| !value.expose().is_empty())
            .map(|value| value.expose().parse())
            .transpose()?
            .unwrap_or(Algorithm::RS256);
        let expiry = configured_expiry(config)?;
        let public = public.as_ref().map(SecretValue::expose);
        if let Some(private) = private {
            return Self::configured_pem(algorithm, private.expose(), public, elliptic_curves)?
                .with_expiry(expiry)
                .map(Some);
        }
        let directory = directory.ok_or(JwtError::InvalidKey)?;
        let profile = config.get("NODE_ENV");
        let profile = profile
            .as_ref()
            .map(SecretValue::expose)
            .filter(|name| !name.is_empty())
            .unwrap_or("development");
        keys::configured_signer(
            Path::new(directory.expose()),
            profile,
            algorithm,
            public,
            elliptic_curves,
        )?
        .with_expiry(expiry)
        .map(Some)
    }

    fn configured_pem(
        algorithm: Algorithm,
        private: &str,
        public: Option<&str>,
        elliptic_curves: bool,
    ) -> Result<Self, JwtError> {
        if elliptic_curves
            && matches!(
                algorithm,
                Algorithm::ES256 | Algorithm::ES384 | Algorithm::ES512
            )
        {
            return Self::ec(
                algorithm,
                Some(private),
                public.ok_or(JwtError::InvalidKey)?,
            );
        }
        Self::rsa(algorithm, Some(private), public)
    }

    /// Build an in-memory RSA signer for an explicitly requested local fixture.
    pub fn generate_local_rsa(algorithm: Algorithm) -> Result<Self, JwtError> {
        let pair = RsaKeyPair::generate()?;
        Self::rsa(algorithm, Some(pair.private_pem()), None)
    }

    /// Open a pinned elliptic curve key pair. Validate key agreement through a signed probe.
    pub fn ec(algorithm: Algorithm, private: Option<&str>, public: &str) -> Result<Self, JwtError> {
        if !matches!(
            algorithm,
            Algorithm::ES256 | Algorithm::ES384 | Algorithm::ES512
        ) {
            return Err(JwtError::UnsupportedAlgorithm);
        }
        if public.len() > MAX_KEY_BYTES || private.is_some_and(|value| value.len() > MAX_KEY_BYTES)
        {
            return Err(JwtError::InvalidKey);
        }
        if algorithm == Algorithm::ES512 {
            return Ok(Self {
                algorithm,
                keys: KeyMaterial::Es512(Box::new(es512::Es512::from_pem(private, public)?)),
                expires_in: DEFAULT_EXPIRES_IN,
            });
        }
        let signer = private
            .map(|value| EncodingKey::from_ec_pem(value.as_bytes()))
            .transpose()
            .map_err(|_| JwtError::InvalidKey)?;
        let verifier =
            DecodingKey::from_ec_pem(public.as_bytes()).map_err(|_| JwtError::InvalidKey)?;
        let provider = Self {
            algorithm,
            keys: KeyMaterial::Native { signer, verifier },
            expires_in: DEFAULT_EXPIRES_IN,
        };
        if private.is_some() {
            let probe = provider
                .sign(Claims::new(), SignOptions::default())
                .map_err(|_| JwtError::InvalidKey)?;
            provider
                .verify(&probe, VerifyOptions::default())
                .map_err(|_| JwtError::InvalidKey)?;
        }
        Ok(provider)
    }

    pub fn with_expiry(mut self, expires_in: Duration) -> Result<Self, JwtError> {
        if expires_in.as_secs() == 0 {
            return Err(JwtError::InvalidClaims);
        }
        self.expires_in = expires_in;
        Ok(self)
    }

    fn sign_with_dates(
        &self,
        mut payload: Claims,
        options: SignOptions,
        dates: NumericDates,
    ) -> Result<String, JwtError> {
        if let Some(key_id) = options.key_id.as_deref() {
            require_text(key_id)?;
        }
        if let Some(token_type) = options.token_type.as_deref() {
            require_text(token_type)?;
        }
        let header = Header {
            algorithm: self.algorithm,
            key_id: options.key_id,
            token_type: Some(options.token_type.unwrap_or_else(|| "JWT".to_owned())),
        };
        let issued_at = match payload.get("iat") {
            Some(value) => value.as_u64().ok_or(JwtError::InvalidClaims)?,
            None => Utc::now()
                .timestamp()
                .try_into()
                .map_err(|_| JwtError::InvalidClaims)?,
        };
        payload.insert("iat".to_owned(), json!(issued_at));
        let expiry = options.expires_in.unwrap_or(self.expires_in).as_secs();
        if payload.contains_key("exp") {
            if options.expires_in.is_some() {
                return Err(JwtError::InvalidClaims);
            }
        } else if expiry > 0 {
            let expires_at = issued_at
                .checked_add(expiry)
                .ok_or(JwtError::InvalidClaims)?;
            payload.insert("exp".to_owned(), json!(expires_at));
        }
        if let Some(offset) = options.not_before {
            let not_before = issued_at
                .checked_add(offset.as_secs())
                .ok_or(JwtError::InvalidClaims)?;
            insert_claim(&mut payload, "nbf", json!(not_before))?;
        }
        for (key, value) in [
            ("iss", options.issuer),
            ("sub", options.subject),
            ("jti", options.jwt_id),
        ] {
            if let Some(value) = value {
                insert_claim(&mut payload, key, Value::String(value))?;
            }
        }
        if let Some(audience) = options.audience {
            require_names(&audience)?;
            let value = if audience.len() == 1 {
                json!(audience[0])
            } else {
                json!(audience)
            };
            insert_claim(&mut payload, "aud", value)?;
        }
        match dates {
            NumericDates::WholeSeconds => {
                validate_claims(&payload)?;
            }
            NumericDates::JsonNumbers => {
                webcrypto::validate_numeric_dates(&payload)?;
            }
        }
        let token = match &self.keys {
            KeyMaterial::Native { signer, .. } => {
                let signer = signer.as_ref().ok_or(JwtError::InvalidKey)?;
                let mut native_header = NativeHeader::new(native(self.algorithm)?);
                native_header.kid = header.key_id;
                native_header.typ = header.token_type;
                encode(&native_header, &payload, signer).map_err(|_| JwtError::InvalidKey)?
            }
            KeyMaterial::Es512(keys) => keys.sign(&header, &payload)?,
        };
        token_size(&token)?;
        Ok(token)
    }

    fn verify_with_dates(
        &self,
        token: &str,
        options: VerifyOptions,
        dates: NumericDates,
    ) -> Result<VerifiedToken, JwtError> {
        token_size(token)?;
        if let Some(algorithms) = &options.algorithms {
            if algorithms.is_empty() {
                return Err(JwtError::InvalidClaims);
            }
            if !algorithms.contains(&self.algorithm) {
                return Err(JwtError::InvalidToken);
            }
        }
        let verifier = match &self.keys {
            KeyMaterial::Native { verifier, .. } => verifier,
            KeyMaterial::Es512(keys) => return keys.verify(token, &options),
        };
        let header = decode_header(token).map_err(|_| JwtError::InvalidToken)?;
        let algorithm = native(self.algorithm)?;
        if header.alg != algorithm
            || header.crit.is_some()
            || header.enc.is_some()
            || header.zip.is_some()
        {
            return Err(JwtError::InvalidToken);
        }
        let mut validation = Validation::new(algorithm);
        validation.leeway = options.clock_tolerance.as_secs().min(300);
        let whole_seconds = dates == NumericDates::WholeSeconds;
        validation.validate_exp = whole_seconds;
        validation.validate_nbf = whole_seconds;
        if !whole_seconds {
            // The Web Crypto provider checks the authenticated JSON timestamps below.
            validation.required_spec_claims.remove("exp");
        }
        validation.validate_aud = options.audience.is_some();
        if let Some(expected) = options.audience.as_deref() {
            require_names(expected)?;
            validation.set_audience(expected);
            validation.required_spec_claims.insert("aud".to_owned());
        }
        if let Some(expected) = options.issuer.as_deref() {
            require_names(expected)?;
            validation.set_issuer(expected);
            validation.required_spec_claims.insert("iss".to_owned());
        }
        if let Some(expected) = options.subject.as_deref() {
            require_text(expected)?;
            validation.sub = Some(expected.to_owned());
            validation.required_spec_claims.insert("sub".to_owned());
        }
        let verified =
            decode::<Claims>(token, verifier, &validation).map_err(verification_error)?;
        match dates {
            NumericDates::WholeSeconds => validate_token_times(&verified.claims, &options)?,
            NumericDates::JsonNumbers => webcrypto::validate_times(&verified.claims, &options)?,
        }
        Ok(VerifiedToken {
            header: convert_header(self.algorithm, verified.header),
            claims: verified.claims,
        })
    }
}

impl JwtProvider for JsonWebToken {
    fn sign(&self, payload: Claims, options: SignOptions) -> Result<String, JwtError> {
        self.sign_with_dates(payload, options, NumericDates::WholeSeconds)
    }

    fn verify(&self, token: &str, options: VerifyOptions) -> Result<VerifiedToken, JwtError> {
        self.verify_with_dates(token, options, NumericDates::WholeSeconds)
    }

    fn decode_unverified(&self, token: &str) -> Result<UnverifiedToken, JwtError> {
        token_size(token)?;
        let Ok(decoded) = insecure_decode::<Claims>(token) else {
            return es512::decode_unverified(token);
        };
        let algorithm = algorithm_from_native(decoded.header.alg)?;
        Ok(UnverifiedToken {
            header: convert_header(algorithm, decoded.header),
            claims: decoded.claims,
        })
    }
}

fn parse_private(pem: &str) -> Result<RsaPrivateKey, JwtError> {
    RsaPrivateKey::from_pkcs8_pem(pem)
        .or_else(|_| RsaPrivateKey::from_pkcs1_pem(pem))
        .map_err(|_| JwtError::InvalidKey)
}

fn parse_public(pem: &str) -> Result<RsaPublicKey, JwtError> {
    RsaPublicKey::from_public_key_pem(pem)
        .or_else(|_| RsaPublicKey::from_pkcs1_pem(pem))
        .map_err(|_| JwtError::InvalidKey)
}

fn token_size(token: &str) -> Result<(), JwtError> {
    if token.is_empty() || token.len() > MAX_TOKEN_BYTES {
        return Err(JwtError::InvalidToken);
    }
    Ok(())
}

fn insert_claim(payload: &mut Claims, key: &str, value: Value) -> Result<(), JwtError> {
    if payload.insert(key.to_owned(), value).is_some() {
        return Err(JwtError::InvalidClaims);
    }
    Ok(())
}

fn require_text(text: &str) -> Result<(), JwtError> {
    if text.trim().is_empty() {
        return Err(JwtError::InvalidClaims);
    }
    Ok(())
}

fn require_names(values: &[String]) -> Result<(), JwtError> {
    if values.is_empty() || values.iter().any(|value| require_text(value).is_err()) {
        return Err(JwtError::InvalidClaims);
    }
    Ok(())
}

fn validate_claims(payload: &Claims) -> Result<u64, JwtError> {
    let expiry = payload
        .get("exp")
        .and_then(Value::as_u64)
        .ok_or(JwtError::InvalidClaims)?;
    for key in ["iat", "nbf"] {
        if let Some(value) = payload.get(key) {
            if value.as_u64().is_none_or(|value| value >= expiry) {
                return Err(JwtError::InvalidClaims);
            }
        }
    }
    for key in ["iss", "sub", "jti"] {
        if let Some(value) = payload.get(key) {
            require_text(value.as_str().ok_or(JwtError::InvalidClaims)?)?;
        }
    }
    if let Some(audience) = payload.get("aud") {
        match audience {
            Value::String(audience) => require_text(audience)?,
            Value::Array(items) if !items.is_empty() => {
                for item in items {
                    require_text(item.as_str().ok_or(JwtError::InvalidClaims)?)?;
                }
            }
            _ => return Err(JwtError::InvalidClaims),
        }
    }
    Ok(expiry)
}

fn validate_token_times(payload: &Claims, options: &VerifyOptions) -> Result<(), JwtError> {
    let expiry = validate_claims(payload)?;
    let now = u64::try_from(Utc::now().timestamp()).map_err(|_| JwtError::InvalidClaims)?;
    let leeway = options.clock_tolerance.as_secs().min(300);
    if now >= expiry.saturating_add(leeway) {
        return Err(JwtError::Expired);
    }
    if payload
        .get("nbf")
        .and_then(Value::as_u64)
        .is_some_and(|not_before| not_before > now.saturating_add(leeway))
    {
        return Err(JwtError::TooEarly);
    }
    if let Some(max_age) = options.max_age {
        let issued_at = payload
            .get("iat")
            .and_then(Value::as_u64)
            .ok_or(JwtError::InvalidClaims)?;
        if issued_at > now.saturating_add(leeway) {
            return Err(JwtError::TooEarly);
        }
        if now
            >= issued_at
                .saturating_add(max_age.as_secs())
                .saturating_add(leeway)
        {
            return Err(JwtError::Expired);
        }
    }
    Ok(())
}

fn convert_header(algorithm: Algorithm, header: NativeHeader) -> Header {
    Header {
        algorithm,
        key_id: header.kid,
        token_type: header.typ,
    }
}

fn native(algorithm: Algorithm) -> Result<Native, JwtError> {
    Ok(match algorithm {
        Algorithm::HS256 => Native::HS256,
        Algorithm::HS384 => Native::HS384,
        Algorithm::HS512 => Native::HS512,
        Algorithm::RS256 => Native::RS256,
        Algorithm::RS384 => Native::RS384,
        Algorithm::RS512 => Native::RS512,
        Algorithm::ES256 => Native::ES256,
        Algorithm::ES384 => Native::ES384,
        Algorithm::ES512 => return Err(JwtError::UnsupportedAlgorithm),
        Algorithm::PS256 => Native::PS256,
        Algorithm::PS384 => Native::PS384,
        Algorithm::PS512 => Native::PS512,
    })
}

fn algorithm_from_native(algorithm: Native) -> Result<Algorithm, JwtError> {
    Ok(match algorithm {
        Native::HS256 => Algorithm::HS256,
        Native::HS384 => Algorithm::HS384,
        Native::HS512 => Algorithm::HS512,
        Native::RS256 => Algorithm::RS256,
        Native::RS384 => Algorithm::RS384,
        Native::RS512 => Algorithm::RS512,
        Native::ES256 => Algorithm::ES256,
        Native::ES384 => Algorithm::ES384,
        Native::PS256 => Algorithm::PS256,
        Native::PS384 => Algorithm::PS384,
        Native::PS512 => Algorithm::PS512,
        Native::EdDSA => return Err(JwtError::UnsupportedAlgorithm),
    })
}

fn verification_error(error: NativeError) -> JwtError {
    match error.into_kind() {
        ErrorKind::ExpiredSignature => JwtError::Expired,
        ErrorKind::ImmatureSignature => JwtError::TooEarly,
        _ => JwtError::InvalidToken,
    }
}
