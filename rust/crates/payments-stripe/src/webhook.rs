use std::time::Duration;

use chrono::{DateTime, SecondsFormat};
use molecule_api::payments::{PaymentError, SubscriptionStatus, verify_stripe_signature};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{Id, SubscriptionItems, status};

/// A parsed Stripe event whose raw body passed signature verification.
#[derive(Debug, Deserialize, Serialize)]
pub struct WebhookEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub data: WebhookData,
}

/// The object carried by a Stripe event.
#[derive(Debug, Deserialize, Serialize)]
pub struct WebhookData {
    pub object: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionWebhookEvent {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription: Option<SubscriptionWebhookDetails>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionWebhookDetails {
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

#[derive(Default, Deserialize)]
struct SubscriptionWire {
    customer: Option<Id>,
    items: Option<SubscriptionItems>,
    status: Option<String>,
    current_period_end: Option<i64>,
    canceled_at: Option<i64>,
    #[serde(default)]
    cancel_at_period_end: bool,
}

/// Verify an unmodified body against Stripe's timestamp and any valid v1 signature.
/// The timestamp and the local clock must be within the configured tolerance.
pub fn verify_webhook(
    secret: &[u8],
    payload: &[u8],
    signature: &str,
    now_unix: i64,
    tolerance: Duration,
) -> Result<WebhookEvent, PaymentError> {
    verify_stripe_signature(secret, payload, signature, now_unix, tolerance)?;
    serde_json::from_slice(payload).map_err(|_| PaymentError::InvalidEvent)
}

/// Verify and interpret Stripe subscription notifications for entitlement processing.
pub fn verify_subscription_webhook(
    secret: &[u8],
    payload: &[u8],
    signature: &str,
    now_unix: i64,
    tolerance: Duration,
) -> Result<SubscriptionWebhookEvent, PaymentError> {
    let event = verify_webhook(secret, payload, signature, now_unix, tolerance)?;
    if !event.kind.starts_with("customer.subscription.") {
        return Ok(SubscriptionWebhookEvent {
            kind: event.kind,
            subscription: None,
        });
    }
    let kind = match event.kind.as_str() {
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
    .to_owned();
    let wire: SubscriptionWire = if event.data.object.is_object() {
        serde_json::from_value(event.data.object).map_err(|_| PaymentError::InvalidEvent)?
    } else {
        SubscriptionWire::default()
    };
    let item = wire.items.as_ref().and_then(|items| items.data.first());
    let price = item.and_then(|item| item.price.as_ref());
    let expires_at = item
        .and_then(|item| item.current_period_end)
        .or(wire.current_period_end)
        .filter(|period| *period != 0)
        .and_then(|period| DateTime::from_timestamp(period, 0))
        .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true));
    let status = status(wire.status.as_deref().unwrap_or_default());
    Ok(SubscriptionWebhookEvent {
        kind,
        subscription: Some(SubscriptionWebhookDetails {
            customer_id: wire.customer.map(|value| value.as_str().to_owned()),
            product_id: price.and_then(|price| price.product_id().map(str::to_owned)),
            price_id: price.map(|price| price.id.clone()),
            expires_at,
            auto_renews: event.kind != "customer.subscription.deleted"
                && wire.canceled_at.unwrap_or_default() == 0
                && !wire.cancel_at_period_end,
            status,
            is_active: status.is_active(),
        }),
    })
}
