//! Provider contracts and typed events for application analytics.

use std::fmt;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::Category;
use crate::http::HttpError;

mod client;
mod failures;

pub use client::{AnalyticsClient, ClientError};
pub use failures::{BondFailure, BondFailures};

/// Application analytics provider category.
pub const ANALYTICS: Category<dyn Analytics> = Category::new("analytics");

/// Attributes attached to an analytics record.
pub type Properties = Map<String, Value>;

/// An identified user and optional profile attributes.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub traits: Option<Properties>,
}

/// A custom analytics event with optional explicit identity and time.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub properties: Option<Properties>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anonymous_id: Option<String>,
}

/// A recorded page view with optional explicit identity.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageView {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anonymous_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub referrer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub properties: Option<Properties>,
}

/// Analytics failure classes safe to report without event content.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AnalyticsError {
    GroupUnsupported,
    Transport(HttpError),
}

impl fmt::Display for AnalyticsError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::GroupUnsupported => {
                formatter.write_str("analytics provider does not support groups")
            }
            Self::Transport(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for AnalyticsError {}

/// Swappable analytics operations. Reset and flush default to no-ops.
#[async_trait]
pub trait Analytics: Send + Sync {
    async fn identify(&self, user: User) -> Result<(), AnalyticsError>;
    async fn track(&self, event: Event) -> Result<(), AnalyticsError>;
    async fn page(&self, page: PageView) -> Result<(), AnalyticsError>;

    async fn group(&self, _id: &str, _traits: Option<Properties>) -> Result<(), AnalyticsError> {
        Err(AnalyticsError::GroupUnsupported)
    }

    async fn reset(&self) -> Result<(), AnalyticsError> {
        Ok(())
    }

    async fn flush(&self) -> Result<(), AnalyticsError> {
        Ok(())
    }
}
