use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use chrono::{SecondsFormat, Utc};
use molecule_api::activity::{ACTIVITY, ActivityEvent, ActivitySink, ActivityStatus, ActivityType};
use molecule_api::bond::Registry;
use molecule_api::email::{EmailTransport, Message, SendFuture, SendResult};
use serde_json::json;
use uuid::Uuid;

/// Intercept test mail or tee a real delivery into an explicitly configured sink.
pub struct Capture {
    sink: Sink,
    delivery: Option<Arc<dyn EmailTransport>>,
    failed_capture_count: AtomicU64,
}

enum Sink {
    Registry(Arc<Registry>),
    Fixed(Arc<dyn ActivitySink>),
}

impl Capture {
    pub fn new(registry: Arc<Registry>, delivery: Option<Arc<dyn EmailTransport>>) -> Self {
        Self {
            sink: Sink::Registry(registry),
            delivery,
            failed_capture_count: AtomicU64::default(),
        }
    }

    /// Capture into an injected sink without requiring ownership of the application registry.
    pub fn with_sink(
        sink: Arc<dyn ActivitySink>,
        delivery: Option<Arc<dyn EmailTransport>>,
    ) -> Self {
        Self {
            sink: Sink::Fixed(sink),
            delivery,
            failed_capture_count: AtomicU64::default(),
        }
    }

    /// The number of sink failures since this transport was created.
    pub fn failed_capture_count(&self) -> u64 {
        self.failed_capture_count.load(Ordering::Relaxed)
    }
}

impl EmailTransport for Capture {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        Box::pin(async move {
            let id = Uuid::new_v4().to_string();
            let accepted = message
                .to
                .as_slice()
                .iter()
                .map(|address| address.as_str().to_owned())
                .collect::<Vec<_>>();
            let sink = match &self.sink {
                Sink::Registry(registry) => registry.get(ACTIVITY),
                Sink::Fixed(sink) => Some(Arc::clone(sink)),
            };
            let event = sink.map(|sink| {
                let event = ActivityEvent {
                    id: id.clone(),
                    category: ActivityType::Email,
                    status: ActivityStatus::Captured,
                    recipient: accepted.first().cloned(),
                    summary: Some(message.subject.clone()),
                    payload: serde_json::to_value(&message).ok(),
                    result: None,
                    timestamp: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
                };
                (sink, event)
            });
            let result = if let Some(delivery) = &self.delivery {
                delivery.send_mail(message).await
            } else {
                Ok(SendResult {
                    accepted,
                    rejected: Vec::new(),
                    message_id: Some(format!("captured-{id}")),
                    response: None,
                })
            };
            if let Some((sink, mut event)) = event {
                match &result {
                    Ok(result) => {
                        if self.delivery.is_some() {
                            event.status = ActivityStatus::Sent;
                        }
                        event.result = serde_json::to_value(result).ok();
                    }
                    Err(_) => {
                        event.status = ActivityStatus::Failed;
                        event.result = Some(json!({ "error": "Email delivery failed" }));
                    }
                }
                // The delivery outcome survives sink failures. Report the count without recording payloads in logs.
                if sink.record(event).await.is_err() {
                    self.failed_capture_count.fetch_add(1, Ordering::Relaxed);
                }
            }
            result
        })
    }
}
