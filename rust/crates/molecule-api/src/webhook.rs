//! Registration and delivery contracts for outbound webhook providers.

mod client;

pub use client::{WebhookClient, WebhookClientError};

use std::collections::BTreeMap;
use std::fmt;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::bond::Category;

pub const WEBHOOK: Category<dyn WebhookProvider> = Category::new("webhook");

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrationOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_count: Option<u16>,
}

/// A registered webhook. The signing secret is deliberately excluded from `Debug` output.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Registration {
    pub id: String,
    pub url: String,
    pub events: Vec<String>,
    pub secret: String,
    pub active: bool,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryResult {
    pub webhook_id: String,
    pub delivery_id: String,
    pub status: u16,
    pub success: bool,
    pub duration: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub id: String,
    pub webhook_id: String,
    pub event: String,
    pub payload: Value,
    pub status: u16,
    pub success: bool,
    pub duration: u64,
    #[serde(serialize_with = "crate::timestamp::serialize_iso_millis")]
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
pub struct Page {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
}

/// Error categories containing no endpoint URL or signing credential.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WebhookError {
    InvalidInput,
    Unavailable,
    MissingDelivery,
}

impl fmt::Display for WebhookError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidInput => "invalid webhook input",
            Self::Unavailable => "webhook provider unavailable",
            Self::MissingDelivery => "webhook delivery not found",
        })
    }
}

impl std::error::Error for WebhookError {}

#[async_trait]
pub trait WebhookProvider: Send + Sync {
    async fn register(
        &self,
        url: &str,
        events: Vec<String>,
        options: RegistrationOptions,
    ) -> Result<Registration, WebhookError>;
    async fn unregister(&self, webhook_id: &str) -> Result<(), WebhookError>;
    async fn dispatch(
        &self,
        event: &str,
        payload: &Value,
    ) -> Result<Vec<DeliveryResult>, WebhookError>;
    async fn list(&self) -> Result<Vec<Registration>, WebhookError>;
    async fn delivery_log(
        &self,
        webhook_id: &str,
        page: Page,
    ) -> Result<Vec<Delivery>, WebhookError>;
    async fn retry(&self, delivery_id: &str) -> Result<DeliveryResult, WebhookError>;
}
