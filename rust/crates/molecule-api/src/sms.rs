//! Named SMS provider types for delivery, batches and status queries.

use std::fmt;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::bond::Category;

pub const SMS: Category<dyn SmsProvider> = Category::new("sms");

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::timestamp::serialize_optional_iso_millis"
    )]
    pub scheduled_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callback_url: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Queued,
    Sent,
    Delivered,
    Failed,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct SendResult {
    pub id: String,
    pub status: Status,
    pub to: String,
}

#[derive(Deserialize, Serialize)]
pub struct Message {
    pub to: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<SendOptions>,
}

#[derive(Deserialize, Serialize)]
pub struct BatchResult {
    pub results: Vec<SendResult>,
    pub total: usize,
    pub successful: usize,
    pub failed: usize,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryStatus {
    pub id: String,
    pub status: Status,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "crate::timestamp::serialize_optional_iso_millis"
    )]
    pub delivered_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SmsError {
    InvalidMessage,
    Unavailable,
    UnknownMessage,
}

impl fmt::Display for SmsError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidMessage => "invalid SMS message",
            Self::Unavailable => "SMS provider unavailable",
            Self::UnknownMessage => "SMS message not found",
        })
    }
}

impl std::error::Error for SmsError {}

#[async_trait]
pub trait SmsProvider: Send + Sync {
    async fn send(
        &self,
        to: &str,
        message: &str,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, SmsError>;
    async fn status(&self, id: &str) -> Result<DeliveryStatus, SmsError>;

    async fn send_bulk(&self, messages: &[Message]) -> Result<BatchResult, SmsError> {
        let total = messages.len();
        let mut results = Vec::with_capacity(total);
        let mut failed = 0;
        for item in messages {
            let result = self
                .send(&item.to, &item.message, item.options.as_ref())
                .await
                .unwrap_or_else(|_| SendResult {
                    id: String::new(),
                    status: Status::Failed,
                    to: item.to.clone(),
                });
            failed += usize::from(result.status == Status::Failed);
            results.push(result);
        }
        Ok(BatchResult {
            results,
            total,
            successful: total - failed,
            failed,
        })
    }
}
