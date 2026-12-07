//! Provider-neutral lifecycle for a branch staging environment.

use std::collections::BTreeMap;
use std::fmt;
use std::num::NonZeroU16;
use std::ops::RangeInclusive;
use std::path::PathBuf;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::Category;

/// Application category for a staging deployment driver.
pub const STAGING: Category<dyn Driver> = Category::new("staging");

/// Maximum default branch-derived slug length.
pub const DEFAULT_SLUG_LENGTH: usize = 40;

/// Produce the same branch slug used by the TypeScript staging CLI.
pub fn branch_to_slug(branch: &str, max_length: usize) -> String {
    if max_length == 0 {
        return String::new();
    }
    let lower = branch.to_lowercase();
    let branch = lower.strip_prefix("refs/heads/").unwrap_or(&lower);
    let mut slug = String::with_capacity(branch.len().min(max_length));
    for ch in branch.chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            slug.push(ch);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
        if slug.len() == max_length {
            break;
        }
    }
    slug.truncate(max_length);
    if slug.ends_with('-') {
        slug.pop();
    }
    slug
}

/// A checked DNS and filesystem component for a deployment's canonical identity.
#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(try_from = "String", into = "String")]
pub struct Slug(String);

impl Slug {
    pub fn from_branch(branch: &str) -> Result<Self, StagingError> {
        Self::try_from(branch_to_slug(branch, DEFAULT_SLUG_LENGTH))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for Slug {
    type Error = StagingError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        if value.is_empty()
            || value.len() > 63
            || value.starts_with('-')
            || value.ends_with('-')
            || !value
                .bytes()
                .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
        {
            return Err(StagingError::InvalidSlug);
        }
        Ok(Self(value))
    }
}

impl From<Slug> for String {
    fn from(value: Slug) -> Self {
        value.0
    }
}

impl fmt::Display for Slug {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

/// Supported kinds of deployment descriptor.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Staging,
    Preview,
    Development,
    Production,
}

/// Stable identity, public URL metadata, and driver details of one environment.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Environment {
    pub slug: Slug,
    pub branch: String,
    #[serde(rename = "type")]
    pub kind: Kind,
    pub name: String,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_url: Option<String>,
    pub driver: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver_meta: Option<Map<String, Value>>,
}

/// Project path, port range, and explicit runtime environment overrides for a driver.
pub struct Config {
    pub name: String,
    pub project_path: PathBuf,
    pub port_range: Option<RangeInclusive<NonZeroU16>>,
    pub env_overrides: BTreeMap<String, String>,
}

/// URLs for the deployed services.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct Urls {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
}

/// One service's reported status and measured probe duration.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceHealth {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
}

/// Aggregated staging health result.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Health {
    pub healthy: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api: Option<ServiceHealth>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<ServiceHealth>,
}

/// Which staging service to inspect.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Service {
    Api,
    App,
    #[default]
    All,
}

/// Log stream selection and recent-line budget.
#[derive(Clone, Copy, Debug, Default)]
pub struct LogOptions {
    pub service: Service,
    pub tail: Option<u32>,
    pub follow: bool,
}

/// Collected staging logs for the chosen service.
#[derive(Clone, Deserialize, Serialize)]
pub struct Logs {
    pub lines: Vec<String>,
    pub service: Service,
}

/// Prerequisites that a driver checks before deployment.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Prerequisites {
    pub met: bool,
    pub missing: Vec<String>,
}

/// Safe classifications for staging lifecycle failures.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StagingError {
    InvalidSlug,
    InvalidConfiguration,
    Unavailable,
    OperationFailed,
    NotFound,
}

impl fmt::Display for StagingError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidSlug => "invalid staging environment slug",
            Self::InvalidConfiguration => "invalid staging driver configuration",
            Self::Unavailable => "staging driver unavailable",
            Self::OperationFailed => "staging driver operation failed",
            Self::NotFound => "staging environment not found",
        })
    }
}

impl std::error::Error for StagingError {}

/// A staging lifecycle implementation bonded into one runtime registry.
#[async_trait]
pub trait Driver: Send + Sync {
    fn name(&self) -> &str;
    async fn check_prerequisites(&self) -> Result<Prerequisites, StagingError>;
    async fn up(&self, env: &Environment, config: &Config) -> Result<Urls, StagingError>;
    async fn down(&self, env: &Environment, config: &Config) -> Result<(), StagingError>;
    async fn health(&self, env: &Environment, config: &Config) -> Result<Health, StagingError>;
    async fn logs(
        &self,
        env: &Environment,
        config: &Config,
        options: LogOptions,
    ) -> Result<Logs, StagingError>;
    async fn list(&self, config: &Config) -> Result<Vec<Environment>, StagingError>;
}
