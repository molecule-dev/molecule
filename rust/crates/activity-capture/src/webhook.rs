use std::sync::Arc;

use async_trait::async_trait;
use chrono::Utc;
use molecule_api::activity::{ActivitySink, ActivityType};
use molecule_api::bond::Registry;
use molecule_api::webhook::{
    Delivery, DeliveryResult, Page, Registration, RegistrationOptions, WebhookError,
    WebhookProvider,
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::event::{CaptureSink, Event, delivery_status};

/// An intercept-only webhook or a recorder that tees a real provider without changing its results.
pub struct WebhookCapture {
    sink: CaptureSink,
    delivery: Option<Arc<dyn WebhookProvider>>,
}

impl WebhookCapture {
    pub fn new(sink: Arc<dyn ActivitySink>, delivery: Option<Arc<dyn WebhookProvider>>) -> Self {
        Self {
            sink: CaptureSink::Fixed(sink),
            delivery,
        }
    }

    pub fn from_registry(
        registry: &Arc<Registry>,
        delivery: Option<Arc<dyn WebhookProvider>>,
    ) -> Self {
        Self {
            sink: CaptureSink::application(registry),
            delivery,
        }
    }
}

#[async_trait]
impl WebhookProvider for WebhookCapture {
    async fn register(
        &self,
        url: &str,
        events: Vec<String>,
        options: RegistrationOptions,
    ) -> Result<Registration, WebhookError> {
        if let Some(delivery) = &self.delivery {
            return delivery.register(url, events, options).await;
        }
        Ok(Registration {
            id: captured(Uuid::new_v4()),
            url: url.to_owned(),
            events,
            secret: options.secret.unwrap_or_default(),
            active: true,
            created_at: Utc::now(),
        })
    }

    async fn unregister(&self, webhook_id: &str) -> Result<(), WebhookError> {
        if let Some(delivery) = &self.delivery {
            delivery.unregister(webhook_id).await?;
        }
        Ok(())
    }

    async fn dispatch(
        &self,
        event: &str,
        payload: &Value,
    ) -> Result<Vec<DeliveryResult>, WebhookError> {
        let id = Uuid::new_v4();
        let result = if let Some(delivery) = &self.delivery {
            delivery.dispatch(event, payload).await
        } else {
            Ok(vec![synthetic(captured(id), captured(Uuid::new_v4()))])
        };
        Event {
            id: id.to_string(),
            category: ActivityType::Webhook,
            recipient: event.to_owned(),
            summary: Some(format!("Webhook dispatch: {event}")),
            payload: json!({"event":event, "payload":payload}),
        }
        .record(
            &self.sink,
            delivery_status(self.delivery.is_some()),
            &result,
        )
        .await;
        result
    }

    async fn list(&self) -> Result<Vec<Registration>, WebhookError> {
        if let Some(delivery) = &self.delivery {
            delivery.list().await
        } else {
            Ok(Vec::new())
        }
    }

    async fn delivery_log(
        &self,
        webhook_id: &str,
        page: Page,
    ) -> Result<Vec<Delivery>, WebhookError> {
        if let Some(delivery) = &self.delivery {
            delivery.delivery_log(webhook_id, page).await
        } else {
            Ok(Vec::new())
        }
    }

    async fn retry(&self, delivery_id: &str) -> Result<DeliveryResult, WebhookError> {
        if let Some(delivery) = &self.delivery {
            delivery.retry(delivery_id).await
        } else {
            Ok(synthetic(captured(Uuid::new_v4()), delivery_id.to_owned()))
        }
    }
}

fn captured(id: Uuid) -> String {
    format!("captured-{id}")
}

fn synthetic(webhook_id: String, delivery_id: String) -> DeliveryResult {
    DeliveryResult {
        webhook_id,
        delivery_id,
        status: 200,
        success: true,
        duration: 0,
    }
}
