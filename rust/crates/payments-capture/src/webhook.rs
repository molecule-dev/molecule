use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::payments::{
    PaymentError, SubscriptionStatus, sign_stripe_signature, verify_stripe_signature,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::{Capture, CheckoutState};

/// Exactly one source supplies the event's data object.
pub enum WebhookSource<'a> {
    Subscription(&'a str),
    Checkout(&'a str),
    Object(Map<String, Value>),
}

pub struct SignedWebhook {
    pub raw_body: Vec<u8>,
    pub signature: String,
}

impl SignedWebhook {
    pub const SIGNATURE_HEADER: &str = "stripe-signature";
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookSubscription {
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

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct WebhookEvent {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription: Option<WebhookSubscription>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct WebhookDelivery {
    pub received_at: DateTime<Utc>,
    pub event_id: Option<String>,
    pub kind: Option<String>,
    pub result: Option<WebhookEvent>,
}

#[derive(Deserialize)]
struct RawEvent {
    id: Option<String>,
    #[serde(rename = "type")]
    kind: String,
    data: Option<RawData>,
}

#[derive(Deserialize)]
struct RawData {
    #[serde(default)]
    object: Value,
}

impl Capture {
    pub fn build_webhook(
        &self,
        kind: &str,
        source: WebhookSource<'_>,
        signed_at: Option<DateTime<Utc>>,
    ) -> Result<SignedWebhook, PaymentError> {
        if kind.trim().is_empty() {
            return Err(PaymentError::InvalidEvent);
        }
        let secret = self.webhook_key()?;
        let now = (self.config.clock)();
        let mut state = self.state()?;
        let object = match source {
            WebhookSource::Subscription(id) => {
                let value = state
                    .subscriptions
                    .iter_mut()
                    .find(|entry| entry.id == id)
                    .ok_or(PaymentError::InvalidInput)?;
                value.settle(now);
                let price = self.config.catalog.get(&value.price_id);
                json!({
                    "id":value.id,"object":"subscription","customer":value.customer_id,
                    "status":value.status,"cancel_at_period_end":value.cancel_at_period_end,
                    "canceled_at":value.canceled_at.map(|at| at.timestamp()),
                    "current_period_start":value.period_start.timestamp(),
                    "current_period_end":value.period_end.timestamp(),"livemode":false,
                    "metadata":{"userId":value.user},
                    "items":{"object":"list","data":[{
                        "object":"subscription_item","quantity":value.quantity.get(),
                        "current_period_start":value.period_start.timestamp(),
                        "current_period_end":value.period_end.timestamp(),
                        "price":{"id":value.price_id,"object":"price","product":value.product_id,
                            "unit_amount":price.and_then(|price| price.unit_amount),
                            "currency":price.map_or("usd", |price| price.currency.as_str())}
                    }]},
                })
            }
            WebhookSource::Checkout(id) => {
                let value = state
                    .checkouts
                    .iter()
                    .find(|entry| entry.id == id)
                    .ok_or(PaymentError::InvalidInput)?;
                let status = match value.state {
                    CheckoutState::Open => "open",
                    CheckoutState::Complete => "complete",
                    CheckoutState::Expired => "expired",
                };
                json!({
                    "id":value.id,"object":"checkout.session","mode":"subscription","status":status,
                    "payment_status":if value.state == CheckoutState::Complete {"paid"} else {"unpaid"},
                    "customer":value.customer_id,"subscription":value.subscription_id,
                    "client_reference_id":value.user,"metadata":{"userId":value.user},
                    "url":value.url,"success_url":value.url,"cancel_url":value.cancel_url,
                    "created":value.created_at.timestamp(),"livemode":false,
                })
            }
            WebhookSource::Object(value) => Value::Object(value),
        };
        let timestamp = signed_at.unwrap_or(now).timestamp();
        let event = json!({
            "id":state.id("evt"),"object":"event","created":timestamp,"type":kind,"livemode":false,
            "pending_webhooks":1,"request":{"id":null,"idempotency_key":null},"data":{"object":object},
        });
        let raw_body = serde_json::to_vec(&event).map_err(|_| PaymentError::InvalidEvent)?;
        let signature = sign_stripe_signature(secret, &raw_body, timestamp)?;
        Ok(SignedWebhook {
            raw_body,
            signature,
        })
    }

    /// Receive a raw event and retain only the result of verification and normalization.
    pub fn receive_webhook(
        &self,
        raw: &[u8],
        signature: &str,
    ) -> Result<Option<WebhookEvent>, PaymentError> {
        let secret = self.webhook_key()?;
        let now = (self.config.clock)();
        let event: Option<RawEvent> = verify_stripe_signature(
            secret,
            raw,
            signature,
            now.timestamp(),
            self.config.webhook_tolerance,
        )
        .ok()
        .and_then(|()| serde_json::from_slice(raw).ok());
        let result = event.as_ref().map(normalize);
        self.state()?.webhook_deliveries.push(WebhookDelivery {
            received_at: now,
            event_id: event.as_ref().and_then(|value| value.id.clone()),
            kind: event.map(|value| value.kind),
            result: result.clone(),
        });
        Ok(result)
    }

    pub fn webhook_deliveries(&self) -> Result<Vec<WebhookDelivery>, PaymentError> {
        Ok(self.state()?.webhook_deliveries.clone())
    }

    fn webhook_key(&self) -> Result<&[u8], PaymentError> {
        self.config
            .webhook_secret
            .as_ref()
            .map(|secret| secret.expose().as_bytes())
            .filter(|secret| !secret.is_empty())
            .ok_or(PaymentError::InvalidSignature)
    }
}

fn normalize(event: &RawEvent) -> WebhookEvent {
    if !event.kind.starts_with("customer.subscription.") {
        return WebhookEvent {
            kind: event.kind.clone(),
            subscription: None,
        };
    }
    let empty = Value::Null;
    let object = event.data.as_ref().map_or(&empty, |data| &data.object);
    let item = &object["items"]["data"][0];
    let price = &item["price"];
    let end = item["current_period_end"]
        .as_i64()
        .or_else(|| object["current_period_end"].as_i64());
    let status = match object["status"].as_str() {
        Some("active") => SubscriptionStatus::Active,
        Some("trialing") => SubscriptionStatus::Trialing,
        Some("past_due" | "unpaid") => SubscriptionStatus::PastDue,
        Some("incomplete") => SubscriptionStatus::Pending,
        Some("incomplete_expired") => SubscriptionStatus::Expired,
        Some("canceled") => SubscriptionStatus::Canceled,
        Some("paused") => SubscriptionStatus::Paused,
        _ => SubscriptionStatus::Unknown,
    };
    let kind = match event.kind.as_str() {
        "customer.subscription.created" => "created",
        "customer.subscription.updated"
        | "customer.subscription.resumed"
        | "customer.subscription.pending_update_applied" => "renewed",
        "customer.subscription.deleted" => "canceled",
        "customer.subscription.paused" => "paused",
        "customer.subscription.pending_update_expired" => "expired",
        "customer.subscription.trial_will_end" => "trial_ending",
        kind => kind,
    };
    WebhookEvent {
        kind: kind.to_owned(),
        subscription: Some(WebhookSubscription {
            customer_id: field(&object["customer"]),
            product_id: field(&price["product"]),
            price_id: field(&price["id"]),
            expires_at: end
                .filter(|end| *end != 0)
                .and_then(|end| DateTime::from_timestamp(end, 0))
                .map(|at| at.to_rfc3339_opts(SecondsFormat::Millis, true)),
            auto_renews: kind != "canceled"
                && object["canceled_at"].as_i64().unwrap_or_default() == 0
                && object["cancel_at_period_end"] != true,
            status,
            is_active: status.is_active(),
        }),
    }
}

fn field(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}
