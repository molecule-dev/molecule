//! PayPal checkout, catalog, subscription, and notification operations.

mod billing;
mod model;
mod provider;
mod webhook;

pub use model::{
    BillingInfo, BillingInterval, Capture, CheckoutContext, CheckoutSession, Link, Order,
    OrderInput, Payer, Payments, Plan, PlanInput, ProductType, PurchaseUnit, RevisedSubscription,
    Subscription, subscription_status,
};
pub use provider::{Config, PayPal};
pub use webhook::{Notification, NotificationSubscription, WebhookEvent};
