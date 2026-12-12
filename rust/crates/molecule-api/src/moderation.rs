//! Content scoring and report management contracts.

mod providers;

pub use providers::{MissingModerationProvider, ModerationProviders};

use std::fmt;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::bond::Category;
use crate::http::HttpError;

pub const CONTENT_CLASSIFIER: Category<dyn Classifier> = Category::new("content-classifier");
pub const CONTENT_MODERATION: Category<dyn ContentModeration> = Category::new("content-moderation");

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub categories: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub threshold: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageOptions {
    #[serde(flatten)]
    pub moderation: Options,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub threshold: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_categories: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_reasoning: Option<bool>,
}

/// Common category names. Classifiers can return their own category names.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ModerationCategory {
    Hate,
    Violence,
    Sexual,
    SelfHarm,
    Harassment,
    Dangerous,
    Spam,
    Custom,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct CategoryResult {
    pub category: String,
    pub flagged: bool,
    pub score: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ModerationResult {
    pub flagged: bool,
    pub categories: Vec<CategoryResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ModerationError {
    pub kind: HttpError,
    pub error_key: Option<String>,
    /// Provider-supplied retry delay, rounded up to whole seconds.
    pub retry_after_seconds: Option<u64>,
}

impl From<HttpError> for ModerationError {
    fn from(kind: HttpError) -> Self {
        Self {
            kind,
            error_key: None,
            retry_after_seconds: None,
        }
    }
}

impl fmt::Display for ModerationError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.kind.fmt(out)
    }
}

impl std::error::Error for ModerationError {}

#[async_trait]
pub trait Classifier: Send + Sync {
    fn name(&self) -> &'static str;
    async fn check(
        &self,
        text: &str,
        options: &Options,
    ) -> Result<ModerationResult, ModerationError>;

    async fn check_image(
        &self,
        _image: &[u8],
        _mime_type: Option<&str>,
        _options: &Options,
    ) -> Result<ModerationResult, ModerationError> {
        Err(HttpError::Unavailable.into())
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ReportStatus {
    Pending,
    Reviewing,
    Resolved,
    Dismissed,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ResolutionAction {
    Approve,
    Reject,
    Dismiss,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateReport {
    pub resource_type: String,
    pub resource_id: String,
    pub reporter_id: String,
    pub reason: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub id: String,
    #[serde(flatten)]
    pub submission: CreateReport,
    pub status: ReportStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_by: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolution {
    pub action: ResolutionAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub resolved_by: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportQuery {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<ReportStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_type: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct PaginationOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PaginatedResult<T> {
    pub data: Vec<T>,
    pub total: u64,
    pub limit: u32,
    pub offset: u32,
}

pub type ReportPage = PaginatedResult<Report>;

#[async_trait]
pub trait ContentModeration: Send + Sync {
    fn name(&self) -> &'static str;
    async fn check(
        &self,
        text: &str,
        options: &Options,
    ) -> Result<ModerationResult, ModerationError>;
    async fn check_image(
        &self,
        image: &[u8],
        mime_type: Option<&str>,
        options: &Options,
    ) -> Result<ModerationResult, ModerationError>;
    async fn report(&self, input: CreateReport) -> Result<Report, ModerationError>;
    async fn reports(&self, options: &ReportQuery) -> Result<ReportPage, ModerationError>;
    async fn resolve_report(&self, id: &str, resolution: Resolution)
    -> Result<(), ModerationError>;
}
