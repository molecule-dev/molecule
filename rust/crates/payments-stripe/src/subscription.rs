use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::payments::{NormalizedSubscription, SubscriptionStatus, VerifiedSubscription};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{Id, Result, Stripe, validate_id};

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
    #[serde(default)]
    pub id: String,
    product: Option<Id>,
}

#[derive(Default)]
pub struct SubscriptionUpdate {
    pub items: Vec<UpdatedItem>,
    pub cancel_at_period_end: Option<bool>,
    pub proration: Option<ProrationBehavior>,
    pub payment: Option<SubscriptionPaymentBehavior>,
    pub idempotency_key: Option<String>,
}

pub struct UpdatedItem {
    pub id: String,
    pub price_id: String,
    /// Units to bill. Omission preserves the quantity already on the item.
    pub quantity: Option<u32>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProrationBehavior {
    CreateProrations,
    AlwaysInvoice,
    None,
}

impl ProrationBehavior {
    fn as_str(self) -> &'static str {
        match self {
            Self::CreateProrations => "create_prorations",
            Self::AlwaysInvoice => "always_invoice",
            Self::None => "none",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SubscriptionPaymentBehavior {
    AllowIncomplete,
    DefaultIncomplete,
    ErrorIfIncomplete,
    PendingIfIncomplete,
}

impl SubscriptionPaymentBehavior {
    fn as_str(self) -> &'static str {
        match self {
            Self::AllowIncomplete => "allow_incomplete",
            Self::DefaultIncomplete => "default_incomplete",
            Self::ErrorIfIncomplete => "error_if_incomplete",
            Self::PendingIfIncomplete => "pending_if_incomplete",
        }
    }
}

impl Stripe {
    /// Update a subscription using the item, proration and payment options supplied by the caller.
    pub async fn update_subscription(
        &self,
        id: &str,
        update: SubscriptionUpdate,
    ) -> Result<Subscription> {
        validate_id(id, "sub_")?;
        let mut form = Vec::new();
        for (index, item) in update.items.into_iter().enumerate() {
            validate_id(&item.id, "si_")?;
            validate_id(&item.price_id, "price_")?;
            form.push((format!("items[{index}][id]"), item.id));
            form.push((format!("items[{index}][price]"), item.price_id));
            if let Some(quantity) = item.quantity {
                form.push((format!("items[{index}][quantity]"), quantity.to_string()));
            }
        }
        if let Some(cancel) = update.cancel_at_period_end {
            form.push(("cancel_at_period_end".to_owned(), cancel.to_string()));
        }
        if let Some(proration) = update.proration {
            form.push((
                "proration_behavior".to_owned(),
                proration.as_str().to_owned(),
            ));
        }
        if let Some(payment) = update.payment {
            form.push(("payment_behavior".to_owned(), payment.as_str().to_owned()));
        }
        self.post(
            &["v1", "subscriptions", id],
            form,
            update.idempotency_key.as_deref(),
        )
        .await
    }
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
            price_id: (!price.id.is_empty()).then(|| price.id.clone()),
            transaction_id: Some(self.id.clone()),
            expires_at: end
                .and_then(|time| DateTime::from_timestamp(time, 0))
                .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true)),
            auto_renews: Some(!self.cancel_at_period_end),
            data: Value::Null,
        })
    }
}
