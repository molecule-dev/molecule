//! Structured audit entries and replaceable storage and export providers.

use std::{fmt, num::NonZeroU32};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::Category;

pub const AUDIT: Category<dyn AuditProvider> = Category::new("audit");

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub actor: String,
    pub action: String,
    pub resource: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ip: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_agent: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct AuditRecord {
    pub id: String,
    #[serde(flatten)]
    pub entry: AuditEntry,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub timestamp: DateTime<Utc>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditQuery {
    pub actor: Option<String>,
    pub action: Option<String>,
    pub resource: Option<String>,
    pub resource_id: Option<String>,
    pub start_date: Option<DateTime<Utc>>,
    pub end_date: Option<DateTime<Utc>>,
    pub page: Option<NonZeroU32>,
    pub per_page: Option<NonZeroU32>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaginatedResult<T> {
    pub data: Vec<T>,
    pub total: u64,
    pub page: NonZeroU32,
    pub per_page: NonZeroU32,
    pub total_pages: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Csv,
    Json,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AuditError {
    Unavailable,
    CorruptRecord,
    InvalidOptions,
}

impl fmt::Display for AuditError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Unavailable => "audit storage is unavailable",
            Self::CorruptRecord => "audit storage contains an invalid record",
            Self::InvalidOptions => "audit storage or query options are invalid",
        })
    }
}

impl std::error::Error for AuditError {}

#[async_trait]
pub trait AuditProvider: Send + Sync {
    async fn log(&self, entry: AuditEntry) -> Result<(), AuditError>;
    async fn query(&self, filters: AuditQuery) -> Result<PaginatedResult<AuditRecord>, AuditError>;
    async fn export(
        &self,
        filters: AuditQuery,
        format: ExportFormat,
    ) -> Result<Vec<u8>, AuditError>;
}
