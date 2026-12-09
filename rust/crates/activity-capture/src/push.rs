use std::collections::BTreeMap;
use std::sync::Arc;

use async_trait::async_trait;
use molecule_api::activity::{ActivitySink, ActivityType};
use molecule_api::bond::Registry;
use molecule_api::push::{
    Notification, PushError, PushProvider, SendOptions, SendResult, Subscription, VapidConfig,
    VapidKeys,
};
use serde_json::json;
use url::Url;
use uuid::Uuid;

use crate::event::{CaptureSink, Event, delivery_status};

/// Capture notification outcomes without recording subscription credentials or capability URLs.
pub struct PushCapture {
    sink: CaptureSink,
    delivery: Option<Arc<dyn PushProvider>>,
}

impl PushCapture {
    pub fn new(sink: Arc<dyn ActivitySink>, delivery: Option<Arc<dyn PushProvider>>) -> Self {
        Self {
            sink: CaptureSink::Fixed(sink),
            delivery,
        }
    }

    pub fn from_registry(
        registry: &Arc<Registry>,
        delivery: Option<Arc<dyn PushProvider>>,
    ) -> Self {
        Self {
            sink: CaptureSink::application(registry),
            delivery,
        }
    }
}

#[async_trait]
impl PushProvider for PushCapture {
    fn configure(&self, config: Option<VapidConfig>) -> Result<(), PushError> {
        self.delivery
            .as_ref()
            .map_or(Ok(()), |delivery| delivery.configure(config))
    }

    fn generate_vapid_keys(&self) -> Result<VapidKeys, PushError> {
        self.delivery
            .as_ref()
            .ok_or(PushError::Unsupported)?
            .generate_vapid_keys()
    }

    fn public_key(&self) -> Option<String> {
        self.delivery
            .as_ref()
            .and_then(|delivery| delivery.public_key())
            .or_else(|| {
                std::env::var("VAPID_PUBLIC_KEY")
                    .ok()
                    .filter(|key| !key.is_empty())
            })
    }

    async fn fetch_public_key(&self) -> Result<Option<String>, PushError> {
        if let Some(delivery) = &self.delivery {
            if let Some(key) = delivery.fetch_public_key().await? {
                return Ok(Some(key));
            }
        }
        Ok(self.public_key())
    }

    async fn send(
        &self,
        subscription: &Subscription,
        notification: &Notification,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, PushError> {
        let result = if let Some(delivery) = &self.delivery {
            delivery
                .send(subscription, notification, options)
                .await
                .and_then(|result| {
                    if (200..300).contains(&result.status_code) {
                        Ok(result)
                    } else {
                        Err(PushError::Rejected(result.status_code))
                    }
                })
        } else {
            Ok(SendResult {
                status_code: 201,
                headers: BTreeMap::new(),
                body: String::new(),
            })
        };
        let recipient = Url::parse(&subscription.endpoint)
            .ok()
            .filter(|url| matches!(url.scheme(), "https" | "http"))
            .map_or_else(String::new, |url| url.origin().ascii_serialization());
        let mut payload = json!({"subscription":{"endpoint":recipient}, "payload": notification});
        if let Some(options) = options {
            payload["options"] = json!(options);
        }
        let outcome = result.as_ref().map(|response| {
            if self.delivery.is_some() {
                json!({"statusCode":response.status_code})
            } else {
                json!(response)
            }
        });
        Event {
            id: Uuid::new_v4().to_string(),
            category: ActivityType::Push,
            recipient,
            summary: Some(notification.title.clone()),
            payload,
        }
        .record(
            &self.sink,
            delivery_status(self.delivery.is_some()),
            &outcome,
        )
        .await;
        result
    }
}
