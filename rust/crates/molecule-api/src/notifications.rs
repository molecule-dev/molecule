//! Concurrent delivery through named notification channels.

use std::{error::Error, fmt};

use async_trait::async_trait;
use chrono::{SecondsFormat, Utc};
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{
    bond::{Category, Registry},
    i18n::{TranslateOptions, translate},
    logger::{Console, Entry, LOGGER, Level},
};

pub const NOTIFICATIONS: Category<dyn NotificationProvider> = Category::new("notifications");

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Notification {
    pub subject: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<String>,
}

impl Delivery {
    pub fn sent() -> Self {
        Self {
            success: true,
            error: None,
            channel: None,
            sent_at: None,
        }
    }

    pub fn failed(reason: impl Into<String>) -> Self {
        Self {
            success: false,
            error: Some(reason.into()),
            channel: None,
            sent_at: None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeliveryError {
    pub message: String,
}

impl fmt::Display for DeliveryError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(&self.message)
    }
}

impl Error for DeliveryError {}

#[async_trait]
pub trait NotificationProvider: Send + Sync {
    fn name(&self) -> &'static str;
    async fn send(&self, notification: &Notification) -> Result<Delivery, DeliveryError>;
}

/// Attempt all currently bonded sends together and return results in registration order.
pub async fn notify_all(registry: &Registry, notification: &Notification) -> Vec<Delivery> {
    let providers = registry.named_in_order(NOTIFICATIONS);
    let logger = registry.get(LOGGER);
    let logger = logger.as_deref().unwrap_or(&Console);
    if providers.is_empty() {
        let message = translate(
            registry,
            "notifications.warn.noProviders",
            None,
            TranslateOptions {
                default_value: Some("No notification providers configured. Notification not sent."),
                ..TranslateOptions::default()
            },
        );
        logger.emit(Entry {
            level: Level::Warn,
            message: &message,
            fields: &Map::new(),
        });
        return Vec::new();
    }

    let sent_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    join_all(providers.into_iter().map(|(channel, provider)| {
        let sent_at = &sent_at;
        async move {
            let (mut delivery, level) = match provider.send(notification).await {
                Ok(delivery) => (delivery, Level::Warn),
                Err(error) => (Delivery::failed(error.message), Level::Error),
            };
            if !delivery.success {
                logger.emit(Entry {
                    level,
                    message: "Notification delivery failed.",
                    fields: &Map::from_iter([(
                        "channel".to_owned(),
                        Value::String(channel.clone()),
                    )]),
                });
            }
            delivery.channel = Some(channel);
            delivery.sent_at = Some(sent_at.clone());
            delivery
        }
    }))
    .await
}
