use std::sync::Arc;

use chrono::{DateTime, Utc};
use molecule_api::{
    activity::{ActivityEvent, ActivityFuture, ActivitySink, ActivityStatus, ActivityType},
    logger::{Entry, Level, Log},
};
use serde_json::{Map, Value};

/// Record an activity outcome via the bonded logger. Raw payloads, recipients,
/// and summaries can carry credentials or personal information.
pub struct ConsoleActivity {
    log: Arc<Log>,
}

impl ConsoleActivity {
    pub fn new(log: Arc<Log>) -> Self {
        Self { log }
    }
}

impl ActivitySink for ConsoleActivity {
    fn record(&self, event: ActivityEvent) -> ActivityFuture<'_> {
        Box::pin(async move {
            let category = activity_type(event.category);
            let status = activity_status(event.status);
            let mut fields = Map::from_iter([
                ("type".to_owned(), Value::from(category)),
                ("status".to_owned(), Value::from(status)),
            ]);
            if let Ok(timestamp) = DateTime::parse_from_rfc3339(&event.timestamp) {
                fields.insert(
                    "timestamp".into(),
                    Value::from(timestamp.with_timezone(&Utc).to_rfc3339()),
                );
            }
            self.log.emit(Entry {
                level: Level::Info,
                message: &format!("[activity] {category} {status}"),
                fields: &fields,
            });
            Ok(())
        })
    }
}

fn activity_type(category: ActivityType) -> &'static str {
    match category {
        ActivityType::Email => "email",
        ActivityType::Sms => "sms",
        ActivityType::Push => "push",
        ActivityType::Webhook => "webhook",
        ActivityType::Channel => "channel",
    }
}

fn activity_status(status: ActivityStatus) -> &'static str {
    match status {
        ActivityStatus::Captured => "captured",
        ActivityStatus::Sent => "sent",
        ActivityStatus::Delivered => "delivered",
        ActivityStatus::Failed => "failed",
    }
}
