//! Named SMS provider types for delivery, batches and status queries.

use std::{fmt, sync::Arc};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::{
    bond::{AlreadyBonded, Category, MissingBond, Registry},
    i18n::{TranslateOptions, translate},
    secrets::ConfigNotConfigured,
};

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
    NotConfigured(ConfigNotConfigured),
    Unavailable,
    UnknownMessage,
    Unsupported,
    Rejected(u16),
}

impl fmt::Display for SmsError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidMessage => "invalid SMS message",
            Self::NotConfigured(error) => return error.fmt(formatter),
            Self::Unavailable => "SMS provider unavailable",
            Self::UnknownMessage => "SMS message not found",
            Self::Unsupported => "SMS operation is unsupported by this provider",
            Self::Rejected(code) => {
                return write!(formatter, "SMS provider rejected delivery ({code})");
            }
        })
    }
}

impl std::error::Error for SmsError {}

#[derive(Debug)]
pub enum SmsClientError {
    MissingProvider {
        message: String,
        source: MissingBond,
    },
    Provider(SmsError),
}

impl fmt::Display for SmsClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider { message, .. } => formatter.write_str(message),
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for SmsClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MissingProvider { source, .. } => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}

/// SMS operations use the active singleton in one application's registry.
pub struct SmsClient<'a>(&'a Registry);

impl<'a> SmsClient<'a> {
    /// Declare that this application expects an SMS provider.
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(SMS);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn SmsProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(SMS, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(SMS)
    }

    pub fn provider(&self) -> Result<Arc<dyn SmsProvider>, SmsClientError> {
        self.0.require(SMS).map_err(|source| SmsClientError::MissingProvider {
            message: translate(
                self.0,
                "sms.error.noProvider",
                None,
                TranslateOptions {
                    default_value: Some(
                        "SMS provider not configured. Bond one first using bond('sms', provider).",
                    ),
                    ..TranslateOptions::default()
                },
            ),
            source,
        })
    }

    pub async fn send(
        &self,
        to: &str,
        message: &str,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, SmsClientError> {
        self.provider()?
            .send(to, message, options)
            .await
            .map_err(SmsClientError::Provider)
    }

    pub async fn send_bulk(&self, messages: &[Message]) -> Result<BatchResult, SmsClientError> {
        self.provider()?
            .send_bulk(messages)
            .await
            .map_err(SmsClientError::Provider)
    }

    pub async fn get_status(&self, message_id: &str) -> Result<DeliveryStatus, SmsClientError> {
        self.provider()?
            .status(message_id)
            .await
            .map_err(SmsClientError::Provider)
    }
}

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
