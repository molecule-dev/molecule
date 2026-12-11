//! Provider contracts and data types for in-app notifications.

mod client;

use std::collections::BTreeMap;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::bond::Category;
use crate::database::DatabaseError;

pub use client::{NotificationClient, NotificationError};

/// Application notification center provider category.
pub const NOTIFICATION_CENTER: Category<dyn NotificationCenter> =
    Category::new("notification-center");

/// Delivery channels that a notification may record.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Channel {
    InApp,
    Email,
    Push,
    Sms,
}

/// Notification content supplied by application code.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CreateNotification {
    #[serde(rename = "type")]
    pub kind: String,
    pub title: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channels: Option<Vec<Channel>>,
}

/// A notification and its target owner for batch creation.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkNotification {
    pub user_id: Uuid,
    pub notification: CreateNotification,
}

/// Persisted notification returned by the provider.
#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub id: Uuid,
    pub user_id: Uuid,
    #[serde(rename = "type")]
    pub kind: String,
    pub title: String,
    pub body: String,
    pub read: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Map<String, Value>>,
    pub created_at: String,
}

/// Requested list limits and optional notification filters.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct NotificationQuery {
    /// Zero returns the filtered total without notification items.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    pub offset: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read: Option<bool>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

/// Owner-scoped page and count of all matching notifications.
#[derive(Debug, Deserialize, Serialize)]
pub struct NotificationPage {
    pub items: Vec<Notification>,
    pub total: u64,
    pub offset: u32,
    pub limit: u32,
}

/// Owner preferences and per-channel overrides.
#[derive(Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Preferences {
    pub email: bool,
    pub push: bool,
    pub sms: bool,
    pub channels: BTreeMap<String, bool>,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            email: true,
            push: true,
            sms: false,
            channels: BTreeMap::new(),
        }
    }
}

/// Partial update to notification preferences. Present channels replace the map.
#[derive(Debug, Default, Deserialize, Serialize)]
pub struct PreferencePatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub push: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sms: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channels: Option<BTreeMap<String, bool>>,
}

/// Swappable contract for notification creation, owner-scoped management, and preferences.
#[async_trait]
pub trait NotificationCenter: Send + Sync {
    async fn send(
        &self,
        user: Uuid,
        notification: CreateNotification,
    ) -> Result<Notification, DatabaseError>;
    async fn send_bulk(
        &self,
        notifications: Vec<BulkNotification>,
    ) -> Result<Vec<Notification>, DatabaseError>;
    async fn get_all(
        &self,
        user: Uuid,
        options: NotificationQuery,
    ) -> Result<NotificationPage, DatabaseError>;
    async fn unread_count(&self, user: Uuid) -> Result<u64, DatabaseError>;
    async fn mark_read(&self, user: Uuid, notification: Uuid) -> Result<bool, DatabaseError>;
    async fn mark_all_read(&self, user: Uuid) -> Result<(), DatabaseError>;
    async fn delete(&self, user: Uuid, notification: Uuid) -> Result<bool, DatabaseError>;
    async fn get_preferences(&self, user: Uuid) -> Result<Preferences, DatabaseError>;
    async fn set_preferences(
        &self,
        user: Uuid,
        patch: PreferencePatch,
    ) -> Result<(), DatabaseError>;
}
