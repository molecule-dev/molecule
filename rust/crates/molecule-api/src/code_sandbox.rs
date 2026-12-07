//! Passive sandbox inventory used by reconciliation and ownership checks.

use std::{collections::BTreeMap, error::Error, fmt};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::{bond::Category, http::HttpError, timestamp::serialize_optional_iso_millis};

pub const SANDBOX_INVENTORY: Category<dyn SandboxInventory> = Category::new("code-sandbox");

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Creating,
    Running,
    Sleeping,
    Stopped,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Port {
    pub sandbox_port: u16,
    pub host: String,
    pub port: u16,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Descriptor {
    pub id: String,
    pub project_id: Option<String>,
    pub status: Status,
    pub labels: BTreeMap<String, String>,
    #[serde(serialize_with = "serialize_optional_iso_millis")]
    pub created_at: Option<DateTime<Utc>>,
    #[serde(serialize_with = "serialize_optional_iso_millis")]
    pub started_at: Option<DateTime<Utc>>,
    pub template_ref: Option<String>,
    pub volume_name: Option<String>,
    pub ports: Vec<Port>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
    pub statuses: Option<Vec<Status>>,
    pub project_id: Option<String>,
}

impl Query {
    pub fn matches(&self, sandbox: &Descriptor) -> bool {
        self.statuses
            .as_ref()
            .is_none_or(|states| states.contains(&sandbox.status))
            && self
                .project_id
                .as_ref()
                .is_none_or(|id| sandbox.project_id.as_ref() == Some(id))
            && self
                .labels
                .iter()
                .all(|(key, value)| sandbox.labels.get(key) == Some(value))
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SandboxError {
    MissingCredential,
    InvalidConfiguration,
    MissingVolumeMount,
    RepeatedPage,
    Transport(HttpError),
}

impl From<HttpError> for SandboxError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

impl fmt::Display for SandboxError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingCredential => out.write_str("Sandbox provider API key is required."),
            Self::InvalidConfiguration => out.write_str("Invalid sandbox configuration."),
            Self::MissingVolumeMount => {
                out.write_str("An explicit mount path is required for a sandbox volume.")
            }
            Self::RepeatedPage => {
                out.write_str("The provider returned a repeated sandbox inventory cursor.")
            }
            Self::Transport(error) => error.fmt(out),
        }
    }
}

impl Error for SandboxError {}

#[async_trait]
pub trait SandboxInventory: Send + Sync {
    fn name(&self) -> &'static str;
    async fn describe(&self, id: &str) -> Result<Option<Descriptor>, SandboxError>;
    async fn find(&self, query: &Query) -> Result<Vec<Descriptor>, SandboxError>;
}
