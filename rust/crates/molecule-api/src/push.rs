//! Push notifications, delivery options, and application-server credentials.

use std::collections::BTreeMap;
use std::fmt;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::Category;

pub const PUSH: Category<dyn PushProvider> = Category::new("push-notifications");

#[derive(Deserialize, Serialize)]
pub struct Subscription {
    pub endpoint: String,
    pub keys: SubscriptionKeys,
}

#[derive(Deserialize, Serialize)]
pub struct SubscriptionKeys {
    pub p256dh: String,
    pub auth: String,
}

#[derive(Deserialize, Serialize)]
pub struct Notification {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<NotificationOptions>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actions: Option<Vec<Action>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub require_interaction: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub silent: Option<bool>,
}

#[derive(Deserialize, Serialize)]
pub struct Action {
    pub action: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Urgency {
    VeryLow,
    Low,
    Normal,
    High,
}

#[derive(Default, Deserialize, Serialize)]
pub struct SendOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttl: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub urgency: Option<Urgency>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendResult {
    pub status_code: u16,
    pub headers: BTreeMap<String, String>,
    pub body: String,
}

pub struct BatchEntry<'a> {
    pub subscription: &'a Subscription,
    pub outcome: Result<SendResult, PushError>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VapidConfig {
    pub email: String,
    pub public_key: String,
    pub private_key: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VapidKeys {
    pub public_key: String,
    pub private_key: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PushError {
    InvalidInput,
    Unavailable,
    Unsupported,
    Rejected(u16),
}

impl PushError {
    pub fn subscription_gone(self) -> bool {
        matches!(self, Self::Rejected(404 | 410))
    }
}

impl fmt::Display for PushError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput => formatter.write_str("invalid push notification input"),
            Self::Unavailable => formatter.write_str("push provider unavailable"),
            Self::Unsupported => formatter.write_str("push provider operation unsupported"),
            Self::Rejected(status) => {
                write!(formatter, "push service rejected notification ({status})")
            }
        }
    }
}

impl std::error::Error for PushError {}

#[async_trait]
pub trait PushProvider: Send + Sync {
    fn configure(&self, config: Option<VapidConfig>) -> Result<(), PushError>;
    fn generate_vapid_keys(&self) -> Result<VapidKeys, PushError>;
    fn public_key(&self) -> Option<String>;
    async fn send(
        &self,
        subscription: &Subscription,
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, PushError>;

    async fn fetch_public_key(&self) -> Result<Option<String>, PushError> {
        Ok(self.public_key())
    }

    async fn send_many<'a>(
        &self,
        subscriptions: &'a [Subscription],
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Vec<BatchEntry<'a>> {
        let mut results = Vec::with_capacity(subscriptions.len());
        for subscription in subscriptions {
            results.push(BatchEntry {
                subscription,
                outcome: self.send(subscription, notification, options).await,
            });
        }
        results
    }
}
