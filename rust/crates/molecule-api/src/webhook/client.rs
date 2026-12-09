use std::{fmt, sync::Arc};

use serde_json::Value;

use super::{
    Delivery, DeliveryResult, Page, Registration, RegistrationOptions, WEBHOOK, WebhookError,
    WebhookProvider,
};
use crate::{
    bond::{AlreadyBonded, MissingBond, Registry},
    i18n::{TranslateOptions, translate},
};

/// Registration and delivery through one application's webhook provider.
pub struct WebhookClient<'a>(&'a Registry);

impl<'a> WebhookClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(WEBHOOK);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn WebhookProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(WEBHOOK, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(WEBHOOK)
    }

    pub fn provider(&self) -> Result<Arc<dyn WebhookProvider>, WebhookClientError> {
        self.0
            .require(WEBHOOK)
            .map_err(|source| WebhookClientError::NotConfigured {
                source,
                message: translate(
                    self.0,
                    "webhook.error.noProvider",
                    None,
                    TranslateOptions {
                        default_value: Some(
                            "Webhook provider not configured. Bond one first using bond('webhook', provider).",
                        ),
                        ..TranslateOptions::default()
                    },
                ),
            })
    }

    pub async fn register(
        &self,
        url: &str,
        events: Vec<String>,
        options: RegistrationOptions,
    ) -> Result<Registration, WebhookClientError> {
        Ok(self.provider()?.register(url, events, options).await?)
    }

    pub async fn unregister(&self, webhook_id: &str) -> Result<(), WebhookClientError> {
        Ok(self.provider()?.unregister(webhook_id).await?)
    }

    pub async fn dispatch(
        &self,
        event: &str,
        payload: &Value,
    ) -> Result<Vec<DeliveryResult>, WebhookClientError> {
        Ok(self.provider()?.dispatch(event, payload).await?)
    }

    pub async fn list(&self) -> Result<Vec<Registration>, WebhookClientError> {
        Ok(self.provider()?.list().await?)
    }

    pub async fn get_delivery_log(
        &self,
        webhook_id: &str,
        page: Page,
    ) -> Result<Vec<Delivery>, WebhookClientError> {
        Ok(self.provider()?.delivery_log(webhook_id, page).await?)
    }

    pub async fn retry(&self, delivery_id: &str) -> Result<DeliveryResult, WebhookClientError> {
        Ok(self.provider()?.retry(delivery_id).await?)
    }
}

#[derive(Debug)]
pub enum WebhookClientError {
    NotConfigured {
        source: MissingBond,
        message: String,
    },
    Provider(WebhookError),
}

impl From<WebhookError> for WebhookClientError {
    fn from(error: WebhookError) -> Self {
        Self::Provider(error)
    }
}

impl fmt::Display for WebhookClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured { message, .. } => formatter.write_str(message),
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for WebhookClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NotConfigured { source, .. } => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}
