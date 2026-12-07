//! Bond contract for authenticated field encryption and bounded streaming encryption.

use std::fmt;

use async_trait::async_trait;
use tokio::io::{AsyncRead, AsyncWrite};

use crate::bond::Category;
use crate::secrets::SecretValue;

pub const ENCRYPTION: Category<dyn EncryptionProvider> = Category::new("encryption");
pub const ENCRYPTED_STREAM_FORMAT: &str = "mol-aead-chunked-v2";
pub const ENCRYPTION_STREAM_ERROR_NAME: &str = "EncryptionStreamError";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EncryptionError {
    InvalidKey,
    DuplicateVersion,
    MissingKey,
    InvalidCiphertext,
    UnknownVersion(u16),
    Authentication,
    WrongOldKey,
    VersionExhausted,
    Internal,
}

impl fmt::Display for EncryptionError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownVersion(version) => {
                write!(out, "no encryption key is configured for version {version}")
            }
            error => out.write_str(match error {
                Self::InvalidKey => {
                    "expected a 256-bit encryption key encoded in 64 hexadecimal characters"
                }
                Self::DuplicateVersion => "a prior encryption key uses the current key version",
                Self::MissingKey => "ENCRYPTION_KEY is required for AES encryption",
                Self::InvalidCiphertext => "invalid ciphertext format",
                Self::Authentication => "ciphertext authentication failed",
                Self::WrongOldKey => "old key does not match the current encryption key",
                Self::VersionExhausted => {
                    "no encryption key version is available after the highest configured version"
                }
                Self::Internal => "encryption operation failed",
                Self::UnknownVersion(_) => unreachable!(),
            }),
        }
    }
}

impl std::error::Error for EncryptionError {}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StreamError {
    BadHeader,
    UnknownKeyVersion,
    UnknownKey,
    Auth,
    Truncated,
    Overflow,
    Internal,
}

impl StreamError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::BadHeader => "bad-header",
            Self::UnknownKeyVersion => "unknown-key-version",
            Self::UnknownKey => "unknown-key",
            Self::Auth => "auth",
            Self::Truncated => "truncated",
            Self::Overflow => "overflow",
            Self::Internal => "internal",
        }
    }
}

impl fmt::Display for StreamError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(out, "{ENCRYPTION_STREAM_ERROR_NAME} ({})", self.code())
    }
}

impl std::error::Error for StreamError {}

#[derive(Clone, Copy, Debug, Default)]
pub struct StreamOptions<'a> {
    pub context: Option<&'a str>,
    pub chunk_bytes: Option<usize>,
}

pub type StreamReader<'a> = dyn AsyncRead + Unpin + Send + 'a;
pub type StreamWriter<'a> = dyn AsyncWrite + Unpin + Send + 'a;

#[async_trait]
pub trait StreamEncryption: Send + Sync {
    async fn encrypt_stream(
        &self,
        input: &mut StreamReader<'_>,
        output: &mut StreamWriter<'_>,
        options: StreamOptions<'_>,
    ) -> Result<(), StreamError>;

    /// Only authenticated records reach `output`. Commit the output after this method succeeds.
    async fn decrypt_stream(
        &self,
        input: &mut StreamReader<'_>,
        output: &mut StreamWriter<'_>,
        context: Option<&str>,
    ) -> Result<(), StreamError>;
}

#[async_trait]
pub trait EncryptionProvider: Send + Sync {
    async fn encrypt(
        &self,
        plaintext: &str,
        context: Option<&str>,
    ) -> Result<String, EncryptionError>;
    async fn decrypt(
        &self,
        ciphertext: &str,
        context: Option<&str>,
    ) -> Result<String, EncryptionError>;
    async fn hash(&self, data: &str) -> Result<String, EncryptionError>;
    async fn verify(&self, data: &str, hash: &str) -> Result<bool, EncryptionError>;
    async fn rotate_key(&self, old: &SecretValue, new: &SecretValue)
    -> Result<(), EncryptionError>;

    fn stream(&self) -> Option<&dyn StreamEncryption> {
        None
    }
}
