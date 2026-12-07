//! Contracts for inspecting outbound side effects without changing delivery.

use std::future::Future;
use std::pin::Pin;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::bond::Category;

/// The optional application activity sink category.
pub const ACTIVITY: Category<dyn ActivitySink> = Category::new("activity");

/// The category of side effect described by an event.
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityType {
    Email,
    Sms,
    Push,
    Webhook,
    Channel,
}

/// How the outbound operation ended.
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityStatus {
    Captured,
    Sent,
    Delivered,
    Failed,
}

/// A captured action directed to an explicitly bonded sink.
/// The event may carry personal information or one-time credentials and is
/// intentionally excluded from debug formatting.
#[derive(Serialize, Deserialize)]
pub struct ActivityEvent {
    pub id: String,
    #[serde(rename = "type")]
    pub category: ActivityType,
    pub status: ActivityStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipient: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    pub timestamp: String,
}

/// Information safe to report when an activity sink cannot record an event.
#[derive(Debug)]
pub struct ActivityUnavailable;

/// One sink call. The delivery that produced the event has its own outcome.
pub type ActivityFuture<'a> =
    Pin<Box<dyn Future<Output = Result<(), ActivityUnavailable>> + Send + 'a>>;

/// An application sink for capture providers.
pub trait ActivitySink: Send + Sync {
    fn record(&self, event: ActivityEvent) -> ActivityFuture<'_>;
}
