//! Signed webhook and Slack notification bonds.

use std::time::Duration;

use async_trait::async_trait;
use chrono::{SecondsFormat, Utc};
use hmac::{Hmac, Mac};
use http::{HeaderValue, Method, Request, header};
use molecule_api::{
    http::{HttpClient, HttpError},
    notifications::{Delivery, DeliveryError, Notification, NotificationProvider},
    secrets::SecretValue,
};
use molecule_api_http::{Fetch, ai_transport::secure_endpoint};
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::Sha256;
use url::Url;

const TIMEOUT: Duration = Duration::from_secs(10);

struct Endpoint {
    address: SecretValue,
    http: Fetch,
}

impl Endpoint {
    fn new(address: Option<&str>, timeout: Duration) -> Result<Option<Self>, HttpError> {
        let Some(address) = address.filter(|value| !value.is_empty()) else {
            return Ok(None);
        };
        let url = Url::parse(address).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&url)
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        Ok(Some(Self {
            address: SecretValue::new(url.as_str()),
            http: Fetch::new(timeout)?,
        }))
    }

    async fn send(&self, body: Vec<u8>, signature: Option<HeaderValue>, name: &str) -> Delivery {
        let mut builder = Request::builder()
            .method(Method::POST)
            .uri(self.address.expose())
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(signature) = signature {
            builder = builder.header("x-signature-256", signature);
        }
        let Ok(request) = builder.body(body) else {
            return Delivery::failed(format!("{name} request could not be built."));
        };
        match self.http.request(request, None).await {
            Ok(_) => Delivery::sent(),
            Err(HttpError::Rejected(code)) => {
                Delivery::failed(format!("{name} returned HTTP {code}"))
            }
            Err(error) => Delivery::failed(format!("{name} request failed: {error}")),
        }
    }
}

pub struct Webhook {
    endpoint: Option<Endpoint>,
    signing_secret: Option<SecretValue>,
}

impl Webhook {
    pub fn new(
        url: Option<&str>,
        secret: Option<SecretValue>,
        timeout: Duration,
    ) -> Result<Self, HttpError> {
        Ok(Self {
            endpoint: Endpoint::new(url, timeout)?,
            signing_secret: secret.filter(|value| !value.expose().is_empty()),
        })
    }

    pub fn from_env() -> Result<Self, HttpError> {
        Self::new(
            std::env::var("NOTIFICATIONS_WEBHOOK_URL").ok().as_deref(),
            std::env::var("NOTIFICATIONS_WEBHOOK_SECRET")
                .ok()
                .map(SecretValue::new),
            TIMEOUT,
        )
    }
}

#[derive(Serialize)]
struct WebhookBody<'a> {
    subject: &'a str,
    body: &'a str,
    timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    metadata: Option<&'a Map<String, Value>>,
}

fn signature(secret: &SecretValue, body: &[u8]) -> Result<HeaderValue, DeliveryError> {
    let failure = || DeliveryError {
        message: "Could not sign the webhook notification.".to_owned(),
    };
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.expose().as_bytes()).map_err(|_| failure())?;
    mac.update(body);
    let value = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));
    let mut value = HeaderValue::from_str(&value).map_err(|_| failure())?;
    value.set_sensitive(true);
    Ok(value)
}

#[async_trait]
impl NotificationProvider for Webhook {
    fn name(&self) -> &'static str {
        "webhook"
    }

    async fn send(&self, notification: &Notification) -> Result<Delivery, DeliveryError> {
        let Some(endpoint) = &self.endpoint else {
            return Ok(Delivery::failed("Webhook URL not configured."));
        };
        let envelope = WebhookBody {
            subject: &notification.subject,
            body: &notification.body,
            timestamp: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            metadata: notification.metadata.as_ref(),
        };
        let body = serde_json::to_vec(&envelope).map_err(|_| DeliveryError {
            message: "Could not encode the webhook notification.".to_owned(),
        })?;
        let signature = self
            .signing_secret
            .as_ref()
            .map(|secret| signature(secret, &body))
            .transpose()?;
        Ok(endpoint.send(body, signature, "Webhook").await)
    }
}

pub struct Slack(Option<Endpoint>);

impl Slack {
    pub fn new(webhook_url: Option<&str>, timeout: Duration) -> Result<Self, HttpError> {
        Ok(Self(Endpoint::new(webhook_url, timeout)?))
    }

    pub fn from_env() -> Result<Self, HttpError> {
        Self::new(
            std::env::var("NOTIFICATIONS_SLACK_WEBHOOK_URL")
                .ok()
                .as_deref(),
            TIMEOUT,
        )
    }
}

#[derive(Serialize)]
struct SlackBody {
    text: String,
}

#[async_trait]
impl NotificationProvider for Slack {
    fn name(&self) -> &'static str {
        "slack"
    }

    async fn send(&self, notification: &Notification) -> Result<Delivery, DeliveryError> {
        let Some(endpoint) = &self.0 else {
            return Ok(Delivery::failed("Slack webhook URL not configured."));
        };
        let envelope = SlackBody {
            text: format!("*{}*\n{}", notification.subject, notification.body),
        };
        let body = serde_json::to_vec(&envelope).map_err(|_| DeliveryError {
            message: "Could not encode the Slack notification.".to_owned(),
        })?;
        Ok(endpoint.send(body, None, "Slack").await)
    }
}
