//! Server-authoritative activity streaks, with a portable SQL implementation.

mod engine;
mod routes;
mod store;

pub use engine::{Config, Overrides, Streak, Update, compute_update, consume_freeze, is_stale};
pub use routes::{ConfigResolver, StreakResource};
pub use store::Streaks;
