//! Runtime providers for optional error reporting.

mod console;
mod sentry;

pub use console::ConsoleTracker;
pub use sentry::{Sentry, SentryConfig};
