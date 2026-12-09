use std::sync::{Arc, Weak};

use async_trait::async_trait;
use chrono::Utc;
use http::HeaderMap;
use molecule_api::activity::{self, ActivitySink, ActivityType};
use molecule_api::bond::Registry;
use molecule_api::channel::{
    ChannelError, ChannelProvider, Features, InboundMessage, OutboundMessage, SendResult,
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::event::{Event, delivery_status};

/// A channel that captures outgoing messages and can delegate delivery to a bonded provider.
pub struct ChannelCapture {
    sink: CaptureSink,
    delivery: Option<Arc<dyn ChannelProvider>>,
}

enum CaptureSink {
    Fixed(Arc<dyn ActivitySink>),
    Bonded(Weak<Registry>),
}

impl ChannelCapture {
    pub fn new(sink: Arc<dyn ActivitySink>, delivery: Option<Arc<dyn ChannelProvider>>) -> Self {
        Self {
            sink: CaptureSink::Fixed(sink),
            delivery,
        }
    }

    /// Use the application's current activity sink for each outgoing message.
    pub fn from_registry(
        registry: &Arc<Registry>,
        delivery: Option<Arc<dyn ChannelProvider>>,
    ) -> Self {
        Self {
            sink: CaptureSink::Bonded(Arc::downgrade(registry)),
            delivery,
        }
    }
}

#[async_trait]
impl ChannelProvider for ChannelCapture {
    fn name(&self) -> &str {
        self.delivery
            .as_ref()
            .map_or("capture", |delivery| delivery.name())
    }

    async fn send(
        &self,
        recipient: &str,
        message: &OutboundMessage,
    ) -> Result<SendResult, ChannelError> {
        let id = Uuid::new_v4().to_string();
        let result = if let Some(delivery) = &self.delivery {
            delivery.send(recipient, message).await
        } else {
            Ok(SendResult {
                message_id: format!("captured-{id}"),
                delivered_at: Utc::now(),
            })
        };
        let event = Event {
            id,
            category: ActivityType::Channel,
            recipient: recipient.to_owned(),
            summary: message.text().map(str::to_owned),
            payload: json!({"to":recipient, "message":message}),
        };
        let status = delivery_status(self.delivery.is_some());
        match &self.sink {
            CaptureSink::Fixed(sink) => event.record(sink.as_ref(), status, &result).await,
            CaptureSink::Bonded(registry) => {
                if let Some(registry) = registry.upgrade() {
                    activity::record(&registry, event.into_activity(status, &result)).await;
                }
            }
        }
        result
    }

    fn verify_webhook_signature(&self, headers: &HeaderMap, body: &[u8]) -> bool {
        self.delivery
            .as_ref()
            .is_some_and(|delivery| delivery.verify_webhook_signature(headers, body))
    }

    fn parse_inbound(&self, payload: Value) -> Result<InboundMessage, ChannelError> {
        if let Some(delivery) = &self.delivery {
            return delivery.parse_inbound(payload);
        }
        Ok(InboundMessage {
            from: String::new(),
            channel: self.name().to_owned(),
            text: None,
            attachments: Vec::new(),
            payload: Some(payload),
            thread_id: None,
            received_at: Utc::now(),
        })
    }

    fn features(&self) -> Features {
        self.delivery.as_ref().map_or(
            Features {
                text: true,
                buttons: true,
                attachments: true,
                threads: true,
                signed_webhooks: false,
            },
            |delivery| delivery.features(),
        )
    }
}
