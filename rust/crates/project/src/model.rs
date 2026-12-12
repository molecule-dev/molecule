use std::collections::BTreeMap;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum ProjectType {
    Api,
    App,
    FullStack,
    Static,
    StatusPage,
    StatusPageEdge,
}

impl ProjectType {
    pub(crate) const fn wire(self) -> &'static str {
        match self {
            Self::Api => "api",
            Self::App => "app",
            Self::FullStack => "full-stack",
            Self::Static => "static",
            Self::StatusPage => "status-page",
            Self::StatusPageEdge => "status-page-edge",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum SandboxStatus {
    Creating,
    Queued,
    Running,
    Sleeping,
    Stopped,
}

impl SandboxStatus {
    pub(crate) const fn wire(self) -> &'static str {
        match self {
            Self::Creating => "creating",
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Sleeping => "sleeping",
            Self::Stopped => "stopped",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BrandingSource {
    User,
    Random,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrandingSpec {
    pub app_name: String,
    pub brand_color: String,
    pub app_description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub website_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logo_size: Option<u32>,
    pub source: BrandingSource,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: Uuid,
    pub user_id: Uuid,
    pub name: String,
    pub slug: String,
    pub project_type: ProjectType,
    pub framework: Option<String>,
    pub packages: Vec<String>,
    pub template_slug: Option<String>,
    pub branding_spec: Option<BrandingSpec>,
    pub env_vars: BTreeMap<String, String>,
    pub sandbox_id: Option<String>,
    pub sandbox_status: SandboxStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub production_region: Option<String>,
    #[serde(serialize_with = "optional_date")]
    pub last_active_at: Option<DateTime<Utc>>,
    pub settings: Map<String, Value>,
    #[serde(serialize_with = "date")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "date")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NewProject {
    pub name: String,
    pub project_type: ProjectType,
    pub framework: Option<String>,
    #[serde(default)]
    pub packages: Vec<String>,
    pub template: Option<String>,
    pub production_region: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Patch {
    #[serde(default, deserialize_with = "present")]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub settings: Option<Map<String, Value>>,
    #[serde(default, deserialize_with = "present")]
    pub env_vars: Option<BTreeMap<String, String>>,
    #[serde(default, deserialize_with = "present")]
    pub sandbox_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub sandbox_status: Option<SandboxStatus>,
    #[serde(default, deserialize_with = "present")]
    pub framework: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub packages: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present")]
    pub project_type: Option<ProjectType>,
    #[serde(default, deserialize_with = "present")]
    pub template_slug: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub branding_spec: Option<Option<BrandingSpec>>,
}

fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

fn date<S: serde::Serializer>(value: &DateTime<Utc>, output: S) -> Result<S::Ok, S::Error> {
    output.serialize_str(&value.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn optional_date<S: serde::Serializer>(
    value: &Option<DateTime<Utc>>,
    output: S,
) -> Result<S::Ok, S::Error> {
    match value {
        Some(value) => date(value, output),
        None => output.serialize_none(),
    }
}
