use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::payments::{
    HeaderMap, NotificationEntitlement, PaymentError, PaymentNotification, SubscriptionStatus,
    sign_stripe_signature, verify_stripe_signature,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::{Capture, CheckoutState};

/// Header carrying the Stripe-format webhook signature.
pub const CAPTURE_SIGNATURE_HEADER: &str = "stripe-signature";

/// Default webhook timestamp replay-protection window in seconds.
pub const DEFAULT_WEBHOOK_TOLERANCE_SECONDS: u64 = 300;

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
    pub verified: bool,
    pub result: Option<WebhookEvent>,
}

/// Outbound synthetic webhook event built via [`Capture::build_webhook`].
#[derive(Clone, Debug, PartialEq)]
pub struct CapturedWebhookEvent {
    pub id: String,
    pub kind: String,
    pub created_at: DateTime<Utc>,
    pub raw_body: Vec<u8>,
    pub signature: String,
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
        self.build_webhook_with_secret(kind, source, signed_at, None)
    }

    /// Build a signed webhook using an explicit secret override (or the configured webhook secret).
    pub fn build_webhook_with_secret(
        &self,
        kind: &str,
        source: WebhookSource<'_>,
        signed_at: Option<DateTime<Utc>>,
        secret_override: Option<&[u8]>,
    ) -> Result<SignedWebhook, PaymentError> {
        if kind.trim().is_empty() {
            return Err(PaymentError::InvalidEvent);
        }
        let secret = match secret_override {
            Some(override_key) if !override_key.is_empty() => override_key,
            Some(_) => return Err(PaymentError::InvalidSignature),
            None => self.webhook_key()?,
        };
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
                let interval = self.interval(&value.price_id).as_str();
                json!({
                    "id":value.id,"object":"subscription","customer":value.customer_id,
                    "status":stripe_status_str(value.status),
                    "cancel_at_period_end":value.cancel_at_period_end,
                    "canceled_at":value.canceled_at.map(|at| at.timestamp()),
                    "start_date":value.created_at.timestamp(),
                    "current_period_start":value.period_start.timestamp(),
                    "current_period_end":value.period_end.timestamp(),"livemode":false,
                    "metadata":{"userId":value.user},
                    "items":{"object":"list","data":[{
                        "id":value.item_id,
                        "object":"subscription_item","quantity":value.quantity.get(),
                        "current_period_start":value.period_start.timestamp(),
                        "current_period_end":value.period_end.timestamp(),
                        "price":{"id":value.price_id,"object":"price","product":value.product_id,
                            "unit_amount":price.and_then(|price| price.unit_amount),
                            "currency":price.map_or("usd", |price| price.currency.as_str()),
                            "recurring":{"interval":interval}}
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
        let created_at = signed_at.unwrap_or(now);
        let timestamp = created_at.timestamp();
        let event_id = state.id("evt");
        let event = json!({
            "id":event_id,"object":"event","created":timestamp,"type":kind,"livemode":false,
            "pending_webhooks":1,"request":{"id":null,"idempotency_key":null},"data":{"object":object},
        });
        let raw_body = serde_json::to_vec(&event).map_err(|_| PaymentError::InvalidEvent)?;
        let signature = sign_stripe_signature(secret, &raw_body, timestamp)?;
        state.webhook_events.push(CapturedWebhookEvent {
            id: event_id.clone(),
            kind: kind.to_owned(),
            created_at,
            raw_body: raw_body.clone(),
            signature: signature.clone(),
        });
        state.record_op("webhook.build", now, Some(event_id));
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
        let verified = verify_stripe_signature(
            secret,
            raw,
            signature,
            now.timestamp(),
            self.config.webhook_tolerance,
        )
        .is_ok();
        let event: Option<RawEvent> = if verified {
            serde_json::from_slice(raw).ok()
        } else {
            None
        };
        let result = event.as_ref().map(normalize);
        let mut state = self.state()?;
        let event_id = event.as_ref().and_then(|value| value.id.clone());
        state.webhook_deliveries.push(WebhookDelivery {
            received_at: now,
            event_id: event_id.clone(),
            kind: event.map(|value| value.kind),
            verified: verified && result.is_some(),
            result: result.clone(),
        });
        state.record_op("webhook.receive", now, event_id);
        Ok(result)
    }

    /// Verify a signed webhook payload and translate subscription events into a `PaymentNotification`.
    pub fn verify_notification_with_signature(
        &self,
        signature: &str,
        raw: &[u8],
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        let secret = self.webhook_key()?;
        let now = (self.config.clock)();
        if let Err(error) = verify_stripe_signature(
            secret,
            raw,
            signature,
            now.timestamp(),
            self.config.webhook_tolerance,
        ) {
            self.record_webhook_delivery(now, None, None, false, None)?;
            return Err(error);
        }
        let Ok(raw_doc) = serde_json::from_slice::<Value>(raw) else {
            self.record_webhook_delivery(now, None, None, false, None)?;
            return Err(PaymentError::InvalidEvent);
        };
        let Ok(event) = serde_json::from_value::<RawEvent>(raw_doc.clone()) else {
            self.record_webhook_delivery(now, None, None, false, None)?;
            return Err(PaymentError::InvalidEvent);
        };
        let normalized = normalize(&event);
        let event_id = event.id.filter(|value| !value.is_empty());
        let Some(subscription) = normalized.subscription.clone() else {
            self.record_webhook_delivery(now, event_id, Some(event.kind), true, Some(normalized))?;
            return Ok(None);
        };
        let object = &raw_doc["data"]["object"];
        let Some(id) = event_id else {
            self.record_webhook_delivery(now, None, Some(event.kind), false, None)?;
            return Err(PaymentError::InvalidEvent);
        };
        let Some(transaction_id) = field(&object["id"]) else {
            self.record_webhook_delivery(now, Some(id), Some(event.kind), false, None)?;
            return Err(PaymentError::InvalidEvent);
        };
        self.record_webhook_delivery(
            now,
            Some(id.clone()),
            Some(event.kind),
            true,
            Some(normalized.clone()),
        )?;
        let created_at = raw_doc["created"]
            .as_i64()
            .unwrap_or_else(|| now.timestamp());
        let entitlement = match normalized.kind.as_str() {
            "canceled" | "expired" => NotificationEntitlement::Revoke,
            "created" | "renewed" if subscription.is_active => NotificationEntitlement::Renew {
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
            event_type: normalized.kind,
            transaction_id,
            customer_id: subscription.customer_id,
            recurring_receipt: None,
            entitlement,
        }))
    }

    pub(crate) fn verify_notification_headers(
        &self,
        headers: &HeaderMap,
        raw: &[u8],
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        let _ = self.webhook_key()?;
        let Some(signature) = headers
            .get(CAPTURE_SIGNATURE_HEADER)
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.is_empty())
        else {
            self.record_webhook_delivery((self.config.clock)(), None, None, false, None)?;
            return Err(PaymentError::InvalidSignature);
        };
        self.verify_notification_with_signature(signature, raw)
    }

    fn record_webhook_delivery(
        &self,
        received_at: DateTime<Utc>,
        event_id: Option<String>,
        kind: Option<String>,
        verified: bool,
        result: Option<WebhookEvent>,
    ) -> Result<(), PaymentError> {
        let mut state = self.state()?;
        state.webhook_deliveries.push(WebhookDelivery {
            received_at,
            event_id: event_id.clone(),
            kind,
            verified,
            result,
        });
        state.record_op("webhook.receive", received_at, event_id);
        Ok(())
    }

    pub fn webhook_events(&self) -> Result<Vec<CapturedWebhookEvent>, PaymentError> {
        Ok(self.state()?.webhook_events.clone())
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

/// Map a Stripe webhook event type name to Molecule's normalized event kind.
pub fn map_event_type(stripe_type: &str) -> &str {
    match stripe_type {
        "customer.subscription.created" => "created",
        "customer.subscription.updated"
        | "customer.subscription.resumed"
        | "customer.subscription.pending_update_applied" => "renewed",
        "customer.subscription.deleted" => "canceled",
        "customer.subscription.paused" => "paused",
        "customer.subscription.pending_update_expired" => "expired",
        "customer.subscription.trial_will_end" => "trial_ending",
        other => other,
    }
}

/// Map a Stripe subscription status string to Molecule's normalized [`SubscriptionStatus`].
pub fn normalize_status(status: Option<&str>) -> SubscriptionStatus {
    match status {
        Some("active") => SubscriptionStatus::Active,
        Some("trialing") => SubscriptionStatus::Trialing,
        Some("past_due" | "unpaid") => SubscriptionStatus::PastDue,
        Some("incomplete") => SubscriptionStatus::Pending,
        Some("incomplete_expired") => SubscriptionStatus::Expired,
        Some("canceled") => SubscriptionStatus::Canceled,
        Some("paused") => SubscriptionStatus::Paused,
        _ => SubscriptionStatus::Unknown,
    }
}

/// Parse a raw JSON Stripe event body into a normalized [`WebhookEvent`] without signature checks.
pub fn parse_webhook_event(raw: &[u8]) -> Result<WebhookEvent, PaymentError> {
    let event: RawEvent = serde_json::from_slice(raw).map_err(|_| PaymentError::InvalidEvent)?;
    Ok(normalize(&event))
}

fn stripe_status_str(status: SubscriptionStatus) -> &'static str {
    match status {
        SubscriptionStatus::Active => "active",
        SubscriptionStatus::Canceled => "canceled",
        SubscriptionStatus::Expired => "incomplete_expired",
        SubscriptionStatus::PastDue => "past_due",
        SubscriptionStatus::Trialing => "trialing",
        SubscriptionStatus::Paused => "paused",
        SubscriptionStatus::Pending => "incomplete",
        SubscriptionStatus::Unknown => "unknown",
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
    let status = normalize_status(object["status"].as_str());
    let kind = map_event_type(event.kind.as_str());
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
