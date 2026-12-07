use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::payments::{NormalizedSubscription, SubscriptionStatus, VerifiedSubscription};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::Id;

/// A retrieved subscription and its first-party Stripe identifiers.
#[derive(Debug, Deserialize, Serialize)]
pub struct Subscription {
    pub id: String,
    pub status: String,
    customer: Option<Id>,
    pub items: SubscriptionItems,
    pub current_period_start: Option<i64>,
    pub current_period_end: Option<i64>,
    pub cancel_at_period_end: bool,
    pub canceled_at: Option<i64>,
}

/// The Stripe line item collection attached to one subscription.
#[derive(Debug, Deserialize, Serialize)]
pub struct SubscriptionItems {
    pub data: Vec<SubscriptionItem>,
}

/// One line item and the units billed on its Stripe price.
#[derive(Debug, Deserialize, Serialize)]
pub struct SubscriptionItem {
    pub id: String,
    pub quantity: Option<u32>,
    pub price: Option<Price>,
    pub current_period_start: Option<i64>,
    pub current_period_end: Option<i64>,
}

/// Price and associated product for a billable item.
#[derive(Debug, Deserialize, Serialize)]
pub struct Price {
    pub id: String,
    product: Option<Id>,
}

impl Price {
    /// Return the associated product identifier even if Stripe expanded it.
    pub fn product_id(&self) -> Option<&str> {
        self.product.as_ref().map(Id::as_str)
    }
}

/// Normalize Stripe's status into the shared subscription lifecycle.
pub fn status(value: &str) -> SubscriptionStatus {
    match value {
        "active" => SubscriptionStatus::Active,
        "canceled" => SubscriptionStatus::Canceled,
        "incomplete" => SubscriptionStatus::Pending,
        "incomplete_expired" => SubscriptionStatus::Expired,
        "past_due" | "unpaid" => SubscriptionStatus::PastDue,
        "paused" => SubscriptionStatus::Paused,
        "trialing" => SubscriptionStatus::Trialing,
        _ => SubscriptionStatus::Unknown,
    }
}

impl Subscription {
    /// Return the associated customer ID from an expanded or unexpanded response.
    pub fn customer_id(&self) -> Option<&str> {
        self.customer.as_ref().map(Id::as_str)
    }

    fn first_price(&self) -> Option<&Price> {
        self.items.data.first().and_then(|item| item.price.as_ref())
    }

    pub(crate) fn period_end(&self) -> Option<i64> {
        self.items
            .data
            .first()
            .and_then(|item| item.current_period_end)
            .or(self.current_period_end)
            .filter(|time| *time > 0)
    }

    /// Normalize line-item and legacy subscription-level timestamps to milliseconds.
    pub fn normalized(&self) -> NormalizedSubscription {
        let status = status(&self.status);
        let start = self
            .items
            .data
            .first()
            .and_then(|item| item.current_period_start)
            .or(self.current_period_start);
        NormalizedSubscription {
            provider: "stripe".to_owned(),
            subscription_id: self.id.clone(),
            product_id: self
                .first_price()
                .and_then(Price::product_id)
                .unwrap_or_default()
                .to_owned(),
            status,
            is_active: status.is_active(),
            current_period_start: start.map(|time| time.saturating_mul(1000)),
            current_period_end: self.period_end().map(|time| time.saturating_mul(1000)),
            will_renew: Some(!self.cancel_at_period_end),
            canceled_at: self.canceled_at.map(|time| time.saturating_mul(1000)),
            raw_data: serde_json::to_value(self).unwrap_or(Value::Null),
        }
    }

    /// Verify that Stripe reports an active, unexpired subscription.
    pub fn verify(&self, now: DateTime<Utc>) -> Option<VerifiedSubscription> {
        let end = self.period_end();
        if !status(&self.status).is_active() || end.is_some_and(|time| time <= now.timestamp()) {
            return None;
        }
        let price = self.first_price()?;
        Some(VerifiedSubscription {
            product_id: price.product_id().unwrap_or_default().to_owned(),
            price_id: Some(price.id.clone()),
            transaction_id: Some(self.id.clone()),
            expires_at: end
                .and_then(|time| DateTime::from_timestamp(time, 0))
                .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true)),
            auto_renews: Some(!self.cancel_at_period_end),
            data: Value::Null,
        })
    }
}
