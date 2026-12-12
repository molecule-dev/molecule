use std::fmt::Display;
use std::sync::{Arc, Weak};

use chrono::{SecondsFormat, Utc};
use molecule_api::activity::{self, ActivityEvent, ActivitySink, ActivityStatus, ActivityType};
use molecule_api::bond::Registry;
use serde::Serialize;
use serde_json::{Value, json};

pub(crate) enum CaptureSink {
    Fixed(Arc<dyn ActivitySink>),
    Application(Weak<Registry>),
}

impl CaptureSink {
    pub(crate) fn application(registry: &Arc<Registry>) -> Self {
        Self::Application(Arc::downgrade(registry))
    }
}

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
        sink: &CaptureSink,
        successful: ActivityStatus,
        result: &Result<T, E>,
    ) {
        let event = self.into_activity(successful, result);
        match sink {
            CaptureSink::Fixed(sink) => {
                let _ = sink.record(event).await;
            }
            CaptureSink::Application(registry) => {
                if let Some(registry) = registry.upgrade() {
                    activity::record(&registry, event).await;
                }
            }
        }
    }

    fn into_activity<T: Serialize, E: Display>(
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
