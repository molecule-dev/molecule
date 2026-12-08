//! Data portability, consent, and erasure contracts.

mod client;

use std::fmt;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::Category;

pub use client::{ComplianceClient, ComplianceClientError};

pub const COMPLIANCE: Category<dyn ComplianceProvider> = Category::new("compliance");

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    #[default]
    Json,
    Csv,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DataCategory {
    Profile,
    Activity,
    Preferences,
    Communications,
    Billing,
    Analytics,
    Content,
    Authentication,
}

impl DataCategory {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Profile => "profile",
            Self::Activity => "activity",
            Self::Preferences => "preferences",
            Self::Communications => "communications",
            Self::Billing => "billing",
            Self::Analytics => "analytics",
            Self::Content => "content",
            Self::Authentication => "authentication",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LegalBasis {
    #[default]
    Consent,
    Contract,
    LegalObligation,
    VitalInterests,
    PublicTask,
    LegitimateInterests,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeletionStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
    Partial,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ComplianceConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retention_days: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_purge: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub categories: Option<Vec<DataCategory>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserDataExport {
    pub user_id: String,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub exported_at: DateTime<Utc>,
    pub format: ExportFormat,
    pub data: Map<String, Value>,
    pub categories: Vec<DataCategory>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DeletionOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub categories: Option<Vec<DataCategory>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retain_legal_obligations: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletionResult {
    pub user_id: String,
    pub status: DeletionStatus,
    pub deleted_categories: Vec<DataCategory>,
    pub retained_categories: Vec<DataCategory>,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub requested_at: DateTime<Utc>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::timestamp::serialize_optional_iso_millis"
    )]
    pub completed_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsentEntry {
    pub purpose: String,
    pub granted: bool,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub updated_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legal_basis: Option<LegalBasis>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsentRecord {
    pub user_id: String,
    pub consents: Vec<ConsentEntry>,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsentUpdate {
    pub purpose: String,
    pub granted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legal_basis: Option<LegalBasis>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessingLogEntry {
    pub id: String,
    pub user_id: String,
    pub activity: String,
    pub category: DataCategory,
    pub legal_basis: LegalBasis,
    pub processor: String,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub timestamp: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Map<String, Value>>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ComplianceError {
    Unavailable,
    InvalidSubject,
}

impl fmt::Display for ComplianceError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Unavailable => "compliance operation is unavailable",
            Self::InvalidSubject => "compliance subject is invalid",
        })
    }
}

impl std::error::Error for ComplianceError {}

#[async_trait]
pub trait ComplianceProvider: Send + Sync {
    async fn export_user_data(
        &self,
        user: &str,
        format: ExportFormat,
    ) -> Result<UserDataExport, ComplianceError>;
    async fn delete_user_data(
        &self,
        user: &str,
        options: DeletionOptions,
    ) -> Result<DeletionResult, ComplianceError>;
    async fn get_consent(&self, user: &str) -> Result<ConsentRecord, ComplianceError>;
    async fn set_consent(&self, user: &str, consent: ConsentUpdate) -> Result<(), ComplianceError>;
    async fn get_data_processing_log(
        &self,
        user: &str,
    ) -> Result<Vec<ProcessingLogEntry>, ComplianceError>;
}
