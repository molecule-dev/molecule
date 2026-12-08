use std::num::NonZeroU16;

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::payments::{NormalizedSubscription, SubscriptionStatus};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum ProductType {
    Physical,
    Digital,
    #[default]
    Service,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum BillingInterval {
    Day,
    Week,
    Month,
    Year,
}

pub struct PlanInput<'a> {
    pub product: &'a str,
    pub name: &'a str,
    pub interval: BillingInterval,
    pub price: &'a str,
    pub currency: Option<&'a str>,
    pub interval_count: Option<NonZeroU16>,
}

pub struct CheckoutContext<'a> {
    pub return_url: &'a str,
    pub cancel_url: &'a str,
    pub custom_id: Option<&'a str>,
    pub idempotency_key: Option<&'a str>,
}

pub struct OrderInput<'a> {
    pub amount: &'a str,
    pub currency: Option<&'a str>,
    pub reference_id: Option<&'a str>,
    pub context: CheckoutContext<'a>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct CheckoutSession {
    pub id: String,
    pub url: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Plan {
    pub id: String,
    pub product_id: String,
    #[serde(flatten)]
    pub data: Map<String, Value>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Subscription {
    pub id: String,
    pub status: String,
    pub plan_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub create_time: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_update_time: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscriber: Option<Payer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub billing_info: Option<BillingInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub links: Vec<Link>,
    #[serde(flatten)]
    pub data: Map<String, Value>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct BillingInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_billing_time: Option<String>,
    #[serde(flatten)]
    pub data: Map<String, Value>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Payer {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payer_id: Option<String>,
    #[serde(flatten)]
    pub data: Map<String, Value>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Order {
    pub id: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payer: Option<Payer>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub purchase_units: Vec<PurchaseUnit>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub links: Vec<Link>,
    #[serde(flatten)]
    pub data: Map<String, Value>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct PurchaseUnit {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reference_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payments: Option<Payments>,
    #[serde(flatten)]
    pub data: Map<String, Value>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Payments {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub captures: Vec<Capture>,
    #[serde(flatten)]
    pub data: Map<String, Value>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Capture {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(flatten)]
    pub data: Map<String, Value>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Link {
    pub href: String,
    pub rel: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisedSubscription {
    pub subscription: Subscription,
    pub approve_url: Option<String>,
}

pub fn subscription_status(status: &str) -> SubscriptionStatus {
    match status {
        "APPROVAL_PENDING" | "APPROVED" => SubscriptionStatus::Pending,
        "ACTIVE" => SubscriptionStatus::Active,
        "SUSPENDED" => SubscriptionStatus::PastDue,
        "CANCELLED" => SubscriptionStatus::Canceled,
        "EXPIRED" => SubscriptionStatus::Expired,
        _ => SubscriptionStatus::Unknown,
    }
}

impl Subscription {
    pub fn normalize(&self, plan: Option<&Plan>) -> NormalizedSubscription {
        let status = subscription_status(&self.status);
        NormalizedSubscription {
            provider: "paypal".into(),
            subscription_id: self.id.clone(),
            product_id: plan
                .map(|plan| plan.product_id.clone())
                .unwrap_or_else(|| self.plan_id.clone()),
            status,
            is_active: status.is_active(),
            current_period_start: date(
                self.status_update_time
                    .as_deref()
                    .or(self.create_time.as_deref()),
            )
            .map(|value| value.timestamp_millis()),
            current_period_end: self.expiry().map(|value| value.timestamp_millis()),
            will_renew: Some(status.is_active()),
            canceled_at: (status == SubscriptionStatus::Canceled)
                .then(|| date(self.status_update_time.as_deref()))
                .flatten()
                .map(|value| value.timestamp_millis()),
            raw_data: json!(self),
        }
    }

    pub(crate) fn expiry(&self) -> Option<DateTime<Utc>> {
        date(self.billing_info.as_ref()?.next_billing_time.as_deref())
    }
}

fn date(input: Option<&str>) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(input?)
        .ok()
        .map(|value| value.to_utc())
}

pub(crate) fn timestamp(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Millis, true)
}
