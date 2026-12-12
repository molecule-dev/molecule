//! RevenueCat subscription verification and authenticated notifications.

mod subscriber;
mod webhook;

pub use subscriber::{
    Config, Entitlement, NonSubscription, REVENUECAT_API_BASE_URL, RevenueCat, Subscriber,
    Subscription, SubscriptionMatch, register_secrets,
};
pub use webhook::{
    DEFAULT_SIGNATURE_TOLERANCE_SECONDS, Notification, NotificationSubscription,
    REVENUECAT_SIGNATURE_HEADER, SignatureParts, WebhookAuthentication, map_event_status,
    map_event_type, parse_signature_header, parse_webhook_event, verify_webhook_authorization,
    verify_webhook_signature,
};
