//! RevenueCat subscription verification and authenticated notifications.

mod subscriber;
mod webhook;

pub use subscriber::{Config, RevenueCat, Subscriber, Subscription, SubscriptionMatch};
pub use webhook::{Notification, NotificationSubscription, WebhookAuthentication};
