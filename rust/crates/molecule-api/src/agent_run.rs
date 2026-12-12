//! Application-scoped agent-runtime contract with separate per-run credentials.

use std::{collections::BTreeMap, fmt, sync::Arc, time::Duration};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::{
    bond::{Category, Registry},
    i18n::{TranslateOptions, translate},
    secrets::SecretValue,
};

pub const AGENT_RUNTIME: Category<dyn Provider> = Category::new("agent-runtime");
pub const DEFAULT_TIMEOUT_MS: u64 = 600_000;
pub const NO_PROVIDER_KEY: &str = "agentRun.error.noProvider";
const NO_PROVIDER: &str = "Agent runtime provider not configured. Bond an agent-runtime provider first (e.g. @molecule/api-agent-runtime-claude-code).";

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Spec {
    pub repo_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    pub instructions: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_hosts: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

impl fmt::Debug for Spec {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AgentRunSpec")
            .field("timeout_ms", &self.timeout_ms)
            .finish_non_exhaustive()
    }
}

impl Spec {
    pub fn repository(&self) -> Result<Url, Error> {
        let url = Url::parse(&self.repo_url).map_err(|_| Error::InvalidRepository)?;
        if url.scheme() != "https"
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(Error::InvalidRepository);
        }
        Ok(url)
    }

    pub fn timeout(&self, config: Config) -> Duration {
        Duration::from_millis(
            self.timeout_ms
                .or(config.timeout_ms)
                .unwrap_or(DEFAULT_TIMEOUT_MS),
        )
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

pub type Credentials = BTreeMap<String, SecretValue>;
pub type LogSink = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Clone, Default)]
pub struct Options {
    pub env: Credentials,
    pub on_log: Option<LogSink>,
    pub cancellation: CancellationToken,
}

impl fmt::Debug for Options {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AgentRunOptions")
            .field("credential_count", &self.env.len())
            .field("cancelled", &self.cancellation.is_cancelled())
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ExitStatus {
    Completed,
    Failed,
    Cancelled,
    Timeout,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_creation_tokens: Option<u64>,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Artifact {
    pub exit_status: ExitStatus,
    pub patch: String,
    pub logs: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compute_ms: Option<u64>,
}

impl fmt::Debug for Artifact {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AgentRunArtifact")
            .field("exit_status", &self.exit_status)
            .field("usage", &self.usage)
            .field("compute_ms", &self.compute_ms)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum Error {
    NotConfigured(String),
    InvalidRepository,
    InvalidConfiguration,
    IsolationUnavailable,
    RuntimeUnavailable,
    CleanupFailed,
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::NotConfigured(message) => message,
            Self::InvalidRepository => "Agent runs require a credential-free HTTPS repository URL.",
            Self::InvalidConfiguration => "The agent runtime configuration is invalid.",
            Self::IsolationUnavailable => "The runtime could not establish sandbox isolation.",
            Self::RuntimeUnavailable => "The agent runtime could not complete the operation.",
            Self::CleanupFailed => "The agent runtime could not verify sandbox cleanup.",
        })
    }
}

impl std::error::Error for Error {}

#[async_trait]
pub trait Provider: Send + Sync {
    fn name(&self) -> &str;

    /// Complete cleanup before returning the credential-redacted artifact.
    async fn run(&self, spec: &Spec, options: Options) -> Result<Artifact, Error>;
}

pub fn set_provider(registry: &Registry, provider: Arc<dyn Provider>) {
    registry.bond(AGENT_RUNTIME, provider);
}

pub fn get_provider(registry: &Registry) -> Option<Arc<dyn Provider>> {
    registry.get(AGENT_RUNTIME)
}

pub fn has_provider(registry: &Registry) -> bool {
    get_provider(registry).is_some()
}

pub fn require_provider(registry: &Registry) -> Result<Arc<dyn Provider>, Error> {
    registry.require(AGENT_RUNTIME).map_err(|_| {
        Error::NotConfigured(translate(
            registry,
            NO_PROVIDER_KEY,
            None,
            TranslateOptions {
                default_value: Some(NO_PROVIDER),
                ..TranslateOptions::default()
            },
        ))
    })
}
