use std::time::Duration;

use chrono::{DateTime, SecondsFormat};
use molecule_api::payments::{
    NotificationEntitlement, PaymentError, PaymentNotification, SubscriptionStatus,
    verify_stripe_signature,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{Id, SubscriptionItems, status, validate_id};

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

#[derive(Deserialize)]
struct NotificationIdentity {
    id: String,
    created: i64,
    data: IdentityData,
}

#[derive(Deserialize)]
struct IdentityData {
    object: IdentifiedSubscription,
}

#[derive(Deserialize)]
struct IdentifiedSubscription {
    id: String,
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
            price_id: price
                .filter(|price| !price.id.is_empty())
                .map(|price| price.id.clone()),
            expires_at,
            auto_renews: event.kind != "customer.subscription.deleted"
                && wire.canceled_at.unwrap_or_default() == 0
                && !wire.cancel_at_period_end,
            status,
            is_active: status.is_active(),
        }),
    })
}

pub(crate) fn payment_notification(
    secret: &[u8],
    body: &[u8],
    signature: &str,
    now: i64,
) -> Result<Option<PaymentNotification>, PaymentError> {
    let tolerance = Duration::from_secs(300);
    let event = verify_subscription_webhook(secret, body, signature, now, tolerance)?;
    let Some(subscription) = event.subscription else {
        return Ok(None);
    };
    let Some(customer_id) = subscription.customer_id else {
        return Ok(None);
    };
    let identity: NotificationIdentity =
        serde_json::from_slice(body).map_err(|_| PaymentError::InvalidEvent)?;
    let transaction_id = identity.data.object.id;
    validate_id(&customer_id, "cus_").map_err(|_| PaymentError::InvalidEvent)?;
    validate_id(&transaction_id, "sub_").map_err(|_| PaymentError::InvalidEvent)?;
    if identity.id.is_empty()
        || identity.id.len() > 128
        || !(1..=now.saturating_add(300)).contains(&identity.created)
    {
        return Err(PaymentError::InvalidEvent);
    }
    let entitlement = match event.kind.as_str() {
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
        id: identity.id,
        created_at: identity.created,
        event_type: event.kind,
        transaction_id,
        customer_id: Some(customer_id),
        recurring_receipt: None,
        entitlement,
    }))
}
