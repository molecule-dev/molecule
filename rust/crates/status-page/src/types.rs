use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum ProbeMethod {
    #[default]
    Get,
    Head,
    Post,
}

impl ProbeMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Head => "HEAD",
            Self::Post => "POST",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceInput {
    pub name: String,
    #[serde(deserialize_with = "probe_url")]
    pub url: String,
    #[serde(default)]
    pub method: ProbeMethod,
    #[serde(default = "default_expected")]
    pub expected_status: i32,
    #[serde(default = "default_timeout")]
    pub timeout_ms: i32,
    #[serde(default = "default_interval")]
    pub interval_ms: i32,
    pub group_name: Option<String>,
    #[serde(default = "enabled")]
    pub enabled: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ServicePatch {
    pub name: Option<String>,
    pub url: Option<String>,
    pub method: Option<ProbeMethod>,
    pub expected_status: Option<i32>,
    pub timeout_ms: Option<i32>,
    pub interval_ms: Option<i32>,
    pub group_name: Option<String>,
    pub enabled: Option<bool>,
}

impl ServicePatch {
    /// The HTTP schema carries service defaults through its partial update schema.
    pub(crate) fn with_http_defaults(mut self) -> Self {
        self.method.get_or_insert_with(ProbeMethod::default);
        self.expected_status.get_or_insert_with(default_expected);
        self.timeout_ms.get_or_insert_with(default_timeout);
        self.interval_ms.get_or_insert_with(default_interval);
        self.enabled.get_or_insert_with(enabled);
        self
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum IncidentSeverity {
    Minor,
    Major,
    Critical,
}

impl IncidentSeverity {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Minor => "minor",
            Self::Major => "major",
            Self::Critical => "critical",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum IncidentStatus {
    Investigating,
    Identified,
    Monitoring,
    Resolved,
}

impl IncidentStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Investigating => "investigating",
            Self::Identified => "identified",
            Self::Monitoring => "monitoring",
            Self::Resolved => "resolved",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncidentInput {
    pub service_id: Uuid,
    pub title: String,
    pub description: Option<String>,
    pub severity: IncidentSeverity,
    pub status: IncidentStatus,
    #[serde(default)]
    pub auto_detected: bool,
    pub started_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct IncidentPatch {
    pub title: Option<String>,
    pub description: Option<String>,
    pub severity: Option<IncidentSeverity>,
    pub status: Option<IncidentStatus>,
    pub resolved_at: Option<DateTime<Utc>>,
}

pub(crate) fn valid_url(value: &str) -> bool {
    url::Url::parse(value).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
    })
}

fn probe_url<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    if valid_url(&value) {
        Ok(value)
    } else {
        Err(serde::de::Error::custom("Invalid URL"))
    }
}

const fn default_expected() -> i32 {
    200
}
const fn default_timeout() -> i32 {
    10_000
}
const fn default_interval() -> i32 {
    60_000
}
const fn enabled() -> bool {
    true
}
