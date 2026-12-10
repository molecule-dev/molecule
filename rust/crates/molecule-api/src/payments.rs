//! Provider-neutral payment and recurring subscription contracts.

use std::collections::BTreeMap;
use std::fmt;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::bond::Category;
use crate::http::HttpError;

mod plan;
mod redirect;
mod webhook_signature;
pub use plan::{Capabilities, PLANS, Plan, PlanAlias, PlanPeriod, PlanService};
pub use redirect::{AppOrigin, CheckoutRedirects, DEFAULT_PLAN_UPDATED_PATH, InvalidRedirect};
pub use webhook_signature::{sign_stripe_signature, verify_stripe_signature};

/// Application category for named payment providers.
pub const PAYMENTS: Category<dyn PaymentProvider> = Category::new("payments");
/// Application source of verified payment records used to manage a customer account.
pub const PAYMENT_RECORDS: Category<dyn PaymentAccountLookup> = Category::new("paymentRecords");

/// Provider account details from the application's stored payment records.
pub struct CustomerPayment {
    pub data: Value,
    pub transaction: Option<String>,
}

/// Look up previously verified payment data by authenticated user and named provider.
#[async_trait]
pub trait PaymentAccountLookup: Send + Sync {
    async fn lookup(
        &self,
        user: Uuid,
        provider: &str,
    ) -> Result<Option<CustomerPayment>, PaymentError>;
}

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
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentMethod {
    pub id: String,
    pub brand: String,
    pub last4: String,
    pub exp_month: u8,
    pub exp_year: u16,
}

/// A subscription change either starts hosted checkout or applies immediately.
pub enum SubscriptionChange {
    Checkout {
        url: String,
    },
    Updated {
        subscription: Option<UpdatedSubscription>,
    },
    Unchanged,
}

/// Entitlement fields returned after an in-place subscription update.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatedSubscription {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_renews: Option<bool>,
}

/// A customer portal session at the provider.
pub struct PortalSession {
    pub id: String,
    pub url: String,
}

/// Hosted checkout capability. Resolve any payment details by the authenticated user ID.
#[async_trait]
pub trait BillingCheckout: Send + Sync {
    async fn checkout(&self, user: Uuid, product: &str)
    -> Result<SubscriptionChange, PaymentError>;

    async fn checkout_quantity(
        &self,
        user: Uuid,
        product: &str,
        _quantity: std::num::NonZeroU32,
    ) -> Result<SubscriptionChange, PaymentError> {
        self.checkout(user, product).await
    }
}

/// Subscription cancellation capability.
#[async_trait]
pub trait BillingCancellation: Send + Sync {
    async fn cancel(&self, user: Uuid) -> Result<bool, PaymentError>;
}

/// Customer portal capability with a validated application return URL.
#[async_trait]
pub trait BillingPortal: Send + Sync {
    async fn portal(
        &self,
        user: Uuid,
        return_url: &str,
    ) -> Result<Option<PortalSession>, PaymentError>;
}

/// Billing operations supported by a payment bond. Receipt-only providers can omit them.
#[derive(Default)]
pub struct BillingOperations<'a> {
    pub checkout: Option<&'a dyn BillingCheckout>,
    pub cancellation: Option<&'a dyn BillingCancellation>,
    pub portal: Option<&'a dyn BillingPortal>,
}

/// Redacted operation failures for payment providers.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PaymentError {
    Unsupported,
    InvalidInput,
    OwnershipMismatch,
    RecordsUnavailable,
    InvalidSignature,
    ExpiredSignature,
    InvalidEvent,
    NotConfigured(crate::secrets::ConfigNotConfigured),
    Transport(HttpError),
}

impl From<crate::secrets::ConfigNotConfigured> for PaymentError {
    fn from(error: crate::secrets::ConfigNotConfigured) -> Self {
        Self::NotConfigured(error)
    }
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
            Self::OwnershipMismatch => {
                formatter.write_str("the payment does not belong to this account")
            }
            Self::RecordsUnavailable => {
                formatter.write_str("verified payment records are unavailable")
            }
            Self::InvalidSignature => formatter.write_str("invalid payment webhook signature"),
            Self::ExpiredSignature => {
                formatter.write_str("payment webhook signature is outside the allowed window")
            }
            Self::InvalidEvent => formatter.write_str("invalid payment webhook event"),
            Self::NotConfigured(error) => fmt::Display::fmt(error, formatter),
            Self::Transport(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for PaymentError {}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum VerificationFlow {
    #[default]
    Subscription,
    Receipt,
}

/// A signed notification and the provider identity it applies to.
pub struct PaymentNotification {
    pub id: String,
    pub created_at: i64,
    pub event_type: String,
    pub transaction_id: String,
    pub customer_id: Option<String>,
    pub recurring_receipt: Option<RecurringReceipt>,
    pub entitlement: NotificationEntitlement,
}

/// A verified recurring purchase whose provider order changes after renewal.
pub struct RecurringReceipt {
    pub reference: String,
    pub fingerprint: String,
}

/// How the public notification route authenticates requests for a provider.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum NotificationAuthentication {
    #[default]
    SharedSecret,
    SignedWebhook,
}

/// The effect of a provider's verified notification on an existing payment.
pub enum NotificationEntitlement {
    Renew {
        product_id: Option<String>,
        price_id: Option<String>,
        expires_at: Option<String>,
        auto_renews: bool,
    },
    Revoke,
    Observe,
}

/// Swappable verification and stored-card operations for payment providers.
#[async_trait]
pub trait PaymentProvider: Send + Sync {
    fn provider_name(&self) -> &'static str;

    fn verification_flow(&self) -> VerificationFlow {
        VerificationFlow::Subscription
    }

    fn billing(&self) -> BillingOperations<'_> {
        BillingOperations::default()
    }

    fn notification_authentication(&self) -> NotificationAuthentication {
        NotificationAuthentication::SharedSecret
    }

    /// Resolve a stable receipt identity from an already verified mobile purchase.
    fn recurring_receipt(
        &self,
        _receipt: &str,
        _verified: &VerifiedSubscription,
    ) -> Option<RecurringReceipt> {
        None
    }

    /// Authenticate the original request before deriving any entitlement change.
    async fn verify_notification(
        &self,
        _headers: &http::HeaderMap,
        _body: &[u8],
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        Err(PaymentError::Unsupported)
    }

    async fn verify_subscription(
        &self,
        _subscription_id: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        Err(PaymentError::Unsupported)
    }

    /// Verify a subscription in the authenticated account's context. A provider
    /// that captures approved orders can check the owner before moving funds.
    async fn verify_subscription_for(
        &self,
        _user: Uuid,
        subscription_id: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        self.verify_subscription(subscription_id).await
    }

    async fn verify_receipt(
        &self,
        _receipt: &str,
        _product_id: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        Err(PaymentError::Unsupported)
    }

    /// Verify a receipt in the user's authenticated context. Providers that accept
    /// account identifiers use this entry point to establish ownership first.
    async fn verify_receipt_for(
        &self,
        _user: Uuid,
        receipt: &str,
        product_id: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        self.verify_receipt(receipt, product_id).await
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
