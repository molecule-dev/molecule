//! Push notifications, delivery options, and application-server credentials.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};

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

#[derive(Debug)]
pub enum PushClientError {
    MissingProvider(MissingBond),
    Provider(PushError),
}

impl fmt::Display for PushClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider(_) => formatter.write_str(
                "No push notification provider bonded. Call setProvider() with a PushNotificationProvider implementation (e.g. @molecule/api-push-notifications-web-push).",
            ),
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for PushClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MissingProvider(source) => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}

/// Notification operations delegate to one application's optional push provider.
pub struct PushClient<'a>(&'a Registry);

impl<'a> PushClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn PushProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(PUSH, provider).map(|_| ())
    }

    pub fn provider(&self) -> Option<Arc<dyn PushProvider>> {
        self.0.get(PUSH)
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(PUSH)
    }

    pub fn require_provider(&self) -> Result<Arc<dyn PushProvider>, PushClientError> {
        self.0
            .require(PUSH)
            .map_err(PushClientError::MissingProvider)
    }

    pub fn configure(&self, config: Option<VapidConfig>) -> Result<(), PushClientError> {
        self.require_provider()?
            .configure(config)
            .map_err(PushClientError::Provider)
    }

    pub fn generate_vapid_keys(&self) -> Result<VapidKeys, PushClientError> {
        self.require_provider()?
            .generate_vapid_keys()
            .map_err(PushClientError::Provider)
    }

    pub fn public_key(&self) -> Result<Option<String>, PushClientError> {
        Ok(self.require_provider()?.public_key())
    }

    pub async fn fetch_public_key(&self) -> Result<Option<String>, PushClientError> {
        self.require_provider()?
            .fetch_public_key()
            .await
            .map_err(PushClientError::Provider)
    }

    pub async fn send(
        &self,
        subscription: &Subscription,
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, PushClientError> {
        self.require_provider()?
            .send(subscription, notification, options)
            .await
            .map_err(PushClientError::Provider)
    }

    pub async fn send_many<'s>(
        &self,
        subscriptions: &'s [Subscription],
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<Vec<BatchEntry<'s>>, PushClientError> {
        Ok(self
            .require_provider()?
            .send_many(subscriptions, notification, options)
            .await)
    }
}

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
