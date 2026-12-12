//! Fixed-window memory and sliding-window Redis rate-limit bonds.

mod memory;
mod redis_provider;

use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::rate_limit::{Decision, Limit};

pub use memory::Memory;
pub use redis_provider::{FailMode, Redis, RedisOptions};

fn end(start: DateTime<Utc>, limit: Limit) -> DateTime<Utc> {
    start + TimeDelta::milliseconds(i64::from(limit.window_ms.get()))
}

fn decision(
    count: u32,
    allowed: bool,
    now: DateTime<Utc>,
    reset_at: DateTime<Utc>,
    limit: Limit,
) -> Decision {
    Decision {
        allowed,
        remaining: limit.max.saturating_sub(count),
        total: limit.max,
        reset_at,
        retry_after: (!allowed).then(|| {
            u64::try_from((reset_at - now).num_milliseconds())
                .unwrap_or(0)
                .div_ceil(1_000)
                .max(1)
        }),
    }
}
