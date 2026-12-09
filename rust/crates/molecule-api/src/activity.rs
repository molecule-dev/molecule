//! Contracts for inspecting outbound side effects without changing delivery.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::bond::{AlreadyBonded, Category, Registry};
use crate::logger::{Entry, Level, Logger};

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

pub fn set_sink(registry: &Registry, sink: Arc<dyn ActivitySink>) -> Result<(), AlreadyBonded> {
    registry.register(ACTIVITY, sink).map(|_| ())
}

pub fn get_sink(registry: &Registry) -> Option<Arc<dyn ActivitySink>> {
    registry.get(ACTIVITY)
}

pub fn has_sink(registry: &Registry) -> bool {
    registry.is_bonded(ACTIVITY)
}

/// Forward a record to this application's sink without affecting the operation it describes.
pub async fn record(registry: &Arc<Registry>, event: ActivityEvent) {
    let category = event.category;
    if let Some(sink) = get_sink(registry)
        && sink.record(event).await.is_err()
    {
        let fields = Map::from_iter([("eventType".to_owned(), json!(category))]);
        registry.logger().emit(Entry {
            level: Level::Warn,
            message: "Activity sink failed to record event",
            fields: &fields,
        });
    }
}
