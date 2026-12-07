//! Provider-neutral payment and recurring subscription contracts.

use std::collections::BTreeMap;
use std::fmt;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::bond::Category;
use crate::http::HttpError;

/// Application category for named payment providers.
pub const PAYMENTS: Category<dyn PaymentProvider> = Category::new("payments");

/// Common subscription lifecycle across payment providers.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SubscriptionStatus {
    Active,
    Canceled,
    Expired,
    PastDue,
    Trialing,
    Paused,
    Pending,
    #[default]
    Unknown,
}

impl SubscriptionStatus {
    /// Return whether this status grants an active subscription entitlement.
    pub fn is_active(self) -> bool {
        matches!(self, Self::Active | Self::Trialing)
    }
}

/// Verification details with separate product and price identifiers.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedSubscription {
    pub product_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transaction_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_renews: Option<bool>,
    pub data: Value,
}

/// Provider-neutral subscription details with timestamps in Unix milliseconds.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedSubscription {
    pub provider: String,
    pub subscription_id: String,
    pub product_id: String,
    pub status: SubscriptionStatus,
    pub is_active: bool,
    pub current_period_start: Option<i64>,
    pub current_period_end: Option<i64>,
    pub will_renew: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canceled_at: Option<i64>,
    pub raw_data: Value,
}

/// Input for creating a card setup intent with optional idempotency.
#[derive(Default)]
pub struct SetupIntentParams {
    pub customer_id: Option<String>,
    pub metadata: BTreeMap<String, String>,
    pub idempotency_key: Option<String>,
}

/// A setup intent's identifiers and the secret delivered to the payment client.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupIntent {
    pub id: String,
    pub client_secret: String,
    pub customer_id: String,
}

/// Safe card metadata for a saved payment method.
#[derive(Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentMethod {
    pub id: String,
    pub brand: String,
    pub last4: String,
    pub exp_month: u8,
    pub exp_year: u16,
}

/// Redacted operation failures for payment providers.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PaymentError {
    Unsupported,
    InvalidInput,
    InvalidSignature,
    ExpiredSignature,
    InvalidEvent,
    Transport(HttpError),
}

impl From<HttpError> for PaymentError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

impl fmt::Display for PaymentError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unsupported => {
                formatter.write_str("payment provider does not implement this operation")
            }
            Self::InvalidInput => formatter.write_str("invalid payment operation input"),
            Self::InvalidSignature => formatter.write_str("invalid payment webhook signature"),
            Self::ExpiredSignature => {
                formatter.write_str("payment webhook signature is outside the allowed window")
            }
            Self::InvalidEvent => formatter.write_str("invalid payment webhook event"),
            Self::Transport(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for PaymentError {}

/// Swappable verification and stored-card operations for payment providers.
#[async_trait]
pub trait PaymentProvider: Send + Sync {
    fn provider_name(&self) -> &'static str;

    async fn verify_subscription(
        &self,
        _subscription_id: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        Err(PaymentError::Unsupported)
    }

    async fn setup_intent(&self, _options: SetupIntentParams) -> Result<SetupIntent, PaymentError> {
        Err(PaymentError::Unsupported)
    }

    async fn payment_method(
        &self,
        _method_id: &str,
    ) -> Result<Option<PaymentMethod>, PaymentError> {
        Err(PaymentError::Unsupported)
    }

    async fn detach_payment_method(&self, _method_id: &str) -> Result<bool, PaymentError> {
        Err(PaymentError::Unsupported)
    }
}
