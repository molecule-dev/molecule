use std::fmt::Display;

use chrono::{SecondsFormat, Utc};
use molecule_api::activity::{ActivityEvent, ActivitySink, ActivityStatus, ActivityType};
use serde::Serialize;
use serde_json::{Value, json};

pub(crate) struct Event {
    pub id: String,
    pub category: ActivityType,
    pub recipient: String,
    pub summary: Option<String>,
    pub payload: Value,
}

impl Event {
    pub(crate) async fn record<T: Serialize, E: Display>(
        self,
        sink: &dyn ActivitySink,
        successful: ActivityStatus,
        result: &Result<T, E>,
    ) {
        let _ = sink.record(self.into_activity(successful, result)).await;
    }

    pub(crate) fn into_activity<T: Serialize, E: Display>(
        self,
        successful: ActivityStatus,
        result: &Result<T, E>,
    ) -> ActivityEvent {
        let (status, outcome) = match result {
            Ok(value) => (successful, serde_json::to_value(value).ok()),
            Err(error) => (
                ActivityStatus::Failed,
                Some(json!({"error": error.to_string()})),
            ),
        };
        ActivityEvent {
            id: self.id,
            category: self.category,
            status,
            recipient: Some(self.recipient),
            summary: self.summary,
            payload: Some(self.payload),
            result: outcome,
            timestamp: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        }
    }
}

pub(crate) fn delivery_status(delegated: bool) -> ActivityStatus {
    if delegated {
        ActivityStatus::Sent
    } else {
        ActivityStatus::Captured
    }
}
