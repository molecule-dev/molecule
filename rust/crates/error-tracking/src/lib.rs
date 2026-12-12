//! Runtime providers for optional error reporting.

mod console;
mod sentry;

pub use console::ConsoleTracker;
pub use sentry::{Sentry, SentryConfig, parse_traces_sample_rate};
