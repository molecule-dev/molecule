use std::sync::Arc;

use async_trait::async_trait;
use molecule_api::activity::{ActivitySink, ActivityStatus, ActivityType};
use molecule_api::bond::Registry;
use molecule_api::sms::{DeliveryStatus, SendOptions, SendResult, SmsError, SmsProvider, Status};
use serde_json::json;
use uuid::Uuid;

use crate::event::{CaptureSink, Event, delivery_status};

/// Capture individual SMS delivery outcomes, including logical failures in a batch.
pub struct SmsCapture {
    sink: CaptureSink,
    delivery: Option<Arc<dyn SmsProvider>>,
}

impl SmsCapture {
    pub fn new(sink: Arc<dyn ActivitySink>, delivery: Option<Arc<dyn SmsProvider>>) -> Self {
        Self {
            sink: CaptureSink::Fixed(sink),
            delivery,
        }
    }

    pub fn from_registry(registry: &Arc<Registry>, delivery: Option<Arc<dyn SmsProvider>>) -> Self {
        Self {
            sink: CaptureSink::application(registry),
            delivery,
        }
    }
}

#[async_trait]
impl SmsProvider for SmsCapture {
    async fn send(
        &self,
        to: &str,
        message: &str,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, SmsError> {
        let id = Uuid::new_v4().to_string();
        let result = if let Some(delivery) = &self.delivery {
            delivery.send(to, message, options).await
        } else {
            Ok(SendResult {
                id: format!("captured-{id}"),
                status: Status::Sent,
                to: to.to_owned(),
            })
        };
        let status = if result
            .as_ref()
            .is_ok_and(|result| result.status == Status::Failed)
        {
            ActivityStatus::Failed
        } else {
            delivery_status(self.delivery.is_some())
        };
        let mut payload = json!({"to":to, "message":message});
        if let Some(options) = options {
            payload["options"] = json!(options);
        }
        Event {
            id,
            category: ActivityType::Sms,
            recipient: to.to_owned(),
            summary: Some(message.to_owned()),
            payload,
        }
        .record(&self.sink, status, &result)
        .await;
        result
    }

    async fn status(&self, id: &str) -> Result<DeliveryStatus, SmsError> {
        if let Some(delivery) = &self.delivery {
            delivery.status(id).await
        } else {
            Ok(DeliveryStatus {
                id: id.to_owned(),
                status: Status::Sent,
                delivered_at: None,
                error: None,
            })
        }
    }
}
