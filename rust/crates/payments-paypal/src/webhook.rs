use chrono::{DateTime, Utc};
use http::{HeaderMap, Method};
use molecule_api::{
    middleware::body::MAX_JSON_BYTES,
    payments::{NotificationEntitlement, PaymentError, PaymentNotification, SubscriptionStatus},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use url::Url;

use crate::{
    BillingInfo, PayPal, Payer, Subscription, model::timestamp, provider::paypal_host,
    subscription_status,
};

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
    pub transaction_id: Option<String>,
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

#[derive(Default, Deserialize)]
struct WebhookSubscription {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    plan_id: Option<String>,
    #[serde(default)]
    subscriber: Option<Payer>,
    #[serde(default)]
    billing_info: Option<BillingInfo>,
}

fn map_event_type(event_type: &str) -> String {
    match event_type {
        "BILLING.SUBSCRIPTION.CREATED" | "BILLING.SUBSCRIPTION.ACTIVATED" => "created",
        "BILLING.SUBSCRIPTION.UPDATED"
        | "BILLING.SUBSCRIPTION.RE-ACTIVATED"
        | "PAYMENT.SALE.COMPLETED" => "renewed",
        "BILLING.SUBSCRIPTION.CANCELLED" => "canceled",
        "BILLING.SUBSCRIPTION.SUSPENDED" => "paused",
        "BILLING.SUBSCRIPTION.EXPIRED" => "expired",
        "PAYMENT.SALE.REFUNDED" | "PAYMENT.SALE.REVERSED" => "refund",
        _ => event_type,
    }
    .to_owned()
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
        Ok(Some(self.build_notification(&event).await))
    }

    pub(crate) async fn verify_payment_notification(
        &self,
        headers: &HeaderMap,
        raw: &[u8],
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        let Some(event) = self.verify_webhook(headers, raw).await? else {
            return Ok(None);
        };
        let notification = self.build_notification(&event).await;
        let Some(subscription) = notification.subscription else {
            return Ok(None);
        };
        let Some(transaction_id) = subscription.transaction_id.filter(|id| !id.is_empty()) else {
            return Ok(None);
        };
        let id = event
            .id
            .filter(|id| !id.is_empty())
            .or_else(|| {
                headers
                    .get("paypal-transmission-id")
                    .and_then(|value| value.to_str().ok())
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
            })
            .ok_or(PaymentError::InvalidEvent)?;
        let created_at = headers
            .get("paypal-transmission-time")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
            .map(|value| value.timestamp())
            .unwrap_or_else(|| Utc::now().timestamp());
        let entitlement = match notification.kind.as_str() {
            "canceled" | "expired" | "refund" | "revoked" => NotificationEntitlement::Revoke,
            _ if subscription.is_active => NotificationEntitlement::Renew {
                product_id: subscription.product_id,
                price_id: subscription.price_id,
                expires_at: subscription.expires_at,
                auto_renews: Some(subscription.auto_renews),
            },
            _ => NotificationEntitlement::Observe,
        };
        Ok(Some(PaymentNotification {
            id,
            created_at,
            event_type: notification.kind,
            transaction_id,
            customer_id: subscription.customer_id,
            recurring_receipt: None,
            entitlement,
        }))
    }

    async fn build_notification(&self, event: &WebhookEvent) -> Notification {
        let kind = map_event_type(&event.kind);
        let subscription = if event.kind.starts_with("BILLING.SUBSCRIPTION.") {
            serde_json::from_value::<WebhookSubscription>(Value::Object(event.resource.clone()))
                .ok()
        } else if event.kind.starts_with("PAYMENT.SALE.") {
            match event
                .resource
                .get("billing_agreement_id")
                .and_then(Value::as_str)
            {
                Some(id) => self
                    .get_subscription(id)
                    .await
                    .ok()
                    .map(WebhookSubscription::from),
                None => None,
            }
        } else {
            None
        };
        let subscription = match subscription {
            Some(subscription) => Some(self.notification_fields(subscription).await),
            None => None,
        };
        Notification { kind, subscription }
    }

    async fn notification_fields(
        &self,
        subscription: WebhookSubscription,
    ) -> NotificationSubscription {
        let plan_id = subscription.plan_id.filter(|id| !id.is_empty());
        let plan = match plan_id.as_deref() {
            Some(id) => self.get_plan(id).await.ok(),
            None => None,
        };
        let raw_status = subscription.status.as_deref().unwrap_or_default();
        let status = subscription_status(raw_status);
        let is_active = raw_status == "ACTIVE";
        let expires_at = subscription
            .billing_info
            .and_then(|info| info.next_billing_time)
            .and_then(|value| DateTime::parse_from_rfc3339(&value).ok())
            .map(|value| timestamp(value.to_utc()));
        NotificationSubscription {
            customer_id: subscription.subscriber.and_then(|payer| payer.payer_id),
            transaction_id: subscription.id.filter(|id| !id.is_empty()),
            product_id: plan.map(|plan| plan.product_id),
            price_id: plan_id,
            expires_at,
            auto_renews: is_active,
            status,
            is_active,
        }
    }
}

impl From<Subscription> for WebhookSubscription {
    fn from(value: Subscription) -> Self {
        Self {
            id: Some(value.id),
            status: Some(value.status),
            plan_id: Some(value.plan_id),
            subscriber: value.subscriber,
            billing_info: value.billing_info,
        }
    }
}
