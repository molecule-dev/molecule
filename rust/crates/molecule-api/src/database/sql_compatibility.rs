//! SQL feature declarations used when a project selects a database provider.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SqlFeature {
    FkReferentialAction,
    PartialIndex,
    UniquePartialIndex,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SqlSupport {
    Native,
    Translated,
    Unsupported,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct SqlCapability {
    pub support: SqlSupport,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl SqlCapability {
    pub fn native(note: impl Into<String>) -> Self {
        Self {
            support: SqlSupport::Native,
            note: Some(note.into()),
        }
    }
}

/// An omitted feature has no capability declaration.
pub type SqlCapabilities = BTreeMap<SqlFeature, SqlCapability>;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct SqlRequirement {
    pub feature: SqlFeature,
    pub detail: String,
    pub statement: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SqlCompatibilityIssueKind {
    Unsupported,
    MissingCapability,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct SqlCompatibilityIssue {
    pub kind: SqlCompatibilityIssueKind,
    pub feature: SqlFeature,
    pub detail: String,
    pub statement: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub message: String,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct SqlCompatibilityOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}
