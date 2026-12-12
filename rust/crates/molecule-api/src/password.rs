//! Application password hashing and comparison contract.

use std::fmt;

use async_trait::async_trait;

use crate::bond::Category;

pub const PASSWORD: Category<dyn PasswordProvider> = Category::new("password");

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PasswordError {
    TooLong,
    InvalidCost,
    InvalidHash,
    Busy,
    WorkFailed,
}

impl fmt::Display for PasswordError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::TooLong => "password exceeds the provider's size limit",
            Self::InvalidCost => "password hash work factor is invalid",
            Self::InvalidHash => "stored password hash is invalid",
            Self::Busy => "password hashing workers are busy",
            Self::WorkFailed => "password operation failed",
        })
    }
}

impl std::error::Error for PasswordError {}

#[async_trait]
pub trait PasswordProvider: Send + Sync {
    /// Hash with the provider's default work factor or a valid explicit cost.
    async fn hash(&self, password: &str, cost: Option<u32>) -> Result<String, PasswordError>;

    /// Check the exact input against a stored hash without exposing credentials in errors.
    async fn compare(&self, password: &str, hash: &str) -> Result<bool, PasswordError>;
}
