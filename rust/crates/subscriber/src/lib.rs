//! Capability-based subscriptions with administrator-only index and creation routes.

mod routes;
mod store;

pub use routes::{Subscribers, TrustedSubscriberClaims};
pub use store::{Dialect, SubscriberStore};
