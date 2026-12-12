//! Uptime provider bonds.

mod fetch;
mod hosted;

pub use fetch::{DEFAULT_USER_AGENT, FetchOptions, FetchUptime, ResolveHost};
pub use hosted::{
    AlertPush, CheckView, DEFAULT_SERVICES_URL, History, HostedOptions, MAX_HISTORY_LIMIT,
    MAX_INTERVAL_SECONDS, MIN_INTERVAL_SECONDS, MoleculeUptime, Monitor, MonitorInput,
    PushSubscription, Removal, Summary,
};
