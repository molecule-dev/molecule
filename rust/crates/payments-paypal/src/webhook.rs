use http::{HeaderMap, Method};
use molecule_api::{
    middleware::body::MAX_JSON_BYTES,
    payments::{PaymentError, SubscriptionStatus},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use url::Url;

use crate::{PayPal, Subscription, model::timestamp, provider::paypal_host};

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct WebhookEvent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    pub resource: Map<String, Value>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Notification {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription: Option<NotificationSubscription>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSubscription {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub customer_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub product_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    pub auto_renews: bool,
    pub status: SubscriptionStatus,
    pub is_active: bool,
}

#[derive(Deserialize)]
struct VerificationResponse {
    verification_status: Option<String>,
}

impl PayPal {
    pub async fn verify_webhook(
        &self,
        headers: &HeaderMap,
        raw: &[u8],
    ) -> Result<Option<WebhookEvent>, PaymentError> {
        let webhook = self
            .webhook_id
            .as_deref()
            .ok_or(PaymentError::Unsupported)?;
        if raw.is_empty() || raw.len() > MAX_JSON_BYTES {
            return Err(PaymentError::InvalidEvent);
        }
        let header = |key: &str| {
            headers
                .get(key)
                .and_then(|header| header.to_str().ok())
                .filter(|value| !value.is_empty())
                .ok_or(PaymentError::InvalidSignature)
        };
        let certificate = header("paypal-cert-url")?;
        let parsed = Url::parse(certificate).map_err(|_| PaymentError::InvalidSignature)?;
        if parsed.scheme() != "https"
            || !parsed.host_str().is_some_and(paypal_host)
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err(PaymentError::InvalidSignature);
        }
        let event: Map<String, Value> =
            serde_json::from_slice(raw).map_err(|_| PaymentError::InvalidEvent)?;
        let payload = json!({
            "auth_algo":header("paypal-auth-algo").unwrap_or_default(),
            "cert_url":certificate,
            "transmission_id":header("paypal-transmission-id")?,
            "transmission_sig":header("paypal-transmission-sig")?,
            "transmission_time":header("paypal-transmission-time")?,
            "webhook_id":webhook,
            "webhook_event":event,
        });
        let response: VerificationResponse = self
            .request(
                Method::POST,
                &["v1", "notifications", "verify-webhook-signature"],
                Some(&payload),
                None,
            )
            .await?;
        if response.verification_status.as_deref() != Some("SUCCESS") {
            return Ok(None);
        }
        let kind = event
            .get("event_type")
            .and_then(Value::as_str)
            .filter(|kind| !kind.is_empty())
            .ok_or(PaymentError::InvalidEvent)?;
        Ok(Some(WebhookEvent {
            id: event.get("id").and_then(Value::as_str).map(str::to_owned),
            kind: kind.into(),
            resource: event
                .get("resource")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default(),
        }))
    }

    pub async fn handle_webhook(
        &self,
        headers: &HeaderMap,
        raw: &[u8],
    ) -> Result<Option<Notification>, PaymentError> {
        let Some(event) = self.verify_webhook(headers, raw).await? else {
            return Ok(None);
        };
        let kind = match event.kind.as_str() {
            "BILLING.SUBSCRIPTION.CREATED" | "BILLING.SUBSCRIPTION.ACTIVATED" => "created",
            "BILLING.SUBSCRIPTION.UPDATED"
            | "BILLING.SUBSCRIPTION.RE-ACTIVATED"
            | "PAYMENT.SALE.COMPLETED" => "renewed",
            "BILLING.SUBSCRIPTION.CANCELLED" => "canceled",
            "BILLING.SUBSCRIPTION.SUSPENDED" => "paused",
            "BILLING.SUBSCRIPTION.EXPIRED" => "expired",
            "PAYMENT.SALE.REFUNDED" | "PAYMENT.SALE.REVERSED" => "refund",
            _ => &event.kind,
        }
        .to_owned();
        let subscription = if event.kind.starts_with("BILLING.SUBSCRIPTION.") {
            serde_json::from_value::<Subscription>(Value::Object(event.resource)).ok()
        } else if event.kind.starts_with("PAYMENT.SALE.") {
            match event
                .resource
                .get("billing_agreement_id")
                .and_then(Value::as_str)
            {
                Some(id) => self.get_subscription(id).await.ok(),
                None => None,
            }
        } else {
            None
        };
        let subscription = match subscription {
            Some(subscription) => Some(self.notification_fields(subscription).await),
            None => None,
        };
        Ok(Some(Notification { kind, subscription }))
    }

    async fn notification_fields(&self, subscription: Subscription) -> NotificationSubscription {
        let plan = if subscription.plan_id.is_empty() {
            None
        } else {
            self.get_plan(&subscription.plan_id).await.ok()
        };
        let normalized = subscription.normalize(plan.as_ref());
        let expires_at = subscription.expiry().map(timestamp);
        NotificationSubscription {
            customer_id: subscription.subscriber.and_then(|payer| payer.payer_id),
            product_id: plan.map(|plan| plan.product_id),
            price_id: (!subscription.plan_id.is_empty()).then_some(subscription.plan_id),
            expires_at,
            auto_renews: normalized.will_renew.unwrap_or(false),
            status: normalized.status,
            is_active: normalized.is_active,
        }
    }
}
