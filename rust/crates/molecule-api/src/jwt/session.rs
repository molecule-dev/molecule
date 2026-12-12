use std::sync::Arc;

use async_trait::async_trait;

use super::{
    Claims, JwtError, JwtProvider, SignOptions, UnverifiedToken, VerifiedToken, VerifyOptions,
    get_provider, set_provider,
};
use crate::bond::{AlreadyBonded, Registry};

/// A session signer backed by an asynchronous runtime or key service.
#[async_trait]
pub trait AsyncJwtProvider: Send + Sync {
    async fn sign_async(&self, payload: Claims, options: SignOptions) -> Result<String, JwtError>;
    async fn verify_async(
        &self,
        token: &str,
        options: VerifyOptions,
    ) -> Result<VerifiedToken, JwtError>;
    fn decode_unverified(&self, token: &str) -> Result<UnverifiedToken, JwtError>;
}

/// Bond an asynchronous provider in the same application slot as synchronous signers.
pub fn set_async_provider(
    registry: &Registry,
    provider: Arc<dyn AsyncJwtProvider>,
) -> Result<(), AlreadyBonded> {
    set_provider(registry, Arc::new(AsyncAdapter(provider)))
}

/// Sign synchronously through the bonded JWT provider (mirrors `@molecule/api-jwt/session` `signSync`).
pub fn sign_sync(
    registry: &Registry,
    payload: Claims,
    options: SignOptions,
) -> Result<String, JwtError> {
    get_provider(registry)?.sign(payload, options)
}

pub async fn sign_session(
    registry: &Registry,
    payload: Claims,
    options: SignOptions,
) -> Result<String, JwtError> {
    get_provider(registry)?.sign_session(payload, options).await
}

pub async fn verify_session(
    registry: &Registry,
    token: &str,
    options: VerifyOptions,
) -> Result<VerifiedToken, JwtError> {
    get_provider(registry)?.verify_session(token, options).await
}

/// Inspect session claims without authenticating the token.
pub async fn decode_session(registry: &Registry, token: &str) -> Result<UnverifiedToken, JwtError> {
    get_provider(registry)?.decode_unverified(token)
}

struct AsyncAdapter(Arc<dyn AsyncJwtProvider>);

#[async_trait]
impl JwtProvider for AsyncAdapter {
    fn sign(&self, _payload: Claims, _options: SignOptions) -> Result<String, JwtError> {
        Err(JwtError::AsyncRequired)
    }

    fn verify(&self, _token: &str, _options: VerifyOptions) -> Result<VerifiedToken, JwtError> {
        Err(JwtError::AsyncRequired)
    }

    fn decode_unverified(&self, token: &str) -> Result<UnverifiedToken, JwtError> {
        self.0.decode_unverified(token)
    }

    async fn sign_session(
        &self,
        payload: Claims,
        options: SignOptions,
    ) -> Result<String, JwtError> {
        self.0.sign_async(payload, options).await
    }

    async fn verify_session(
        &self,
        token: &str,
        options: VerifyOptions,
    ) -> Result<VerifiedToken, JwtError> {
        self.0.verify_async(token, options).await
    }
}
