//! In-memory and local-service-backed Molecule cache providers.

mod lifecycle;
mod memcached;
mod memory;

pub use memcached::{Memcached, MemcachedOptions};
pub use memory::Memory;

mod redis;

pub use redis::{Redis, RedisOptions, register_redis_definitions};

fn namespace(prefix: &str) -> Result<String, molecule_api::cache::CacheError> {
    if !(1..=64).contains(&prefix.len())
        || !prefix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err(molecule_api::cache::CacheError::InvalidNamespace);
    }
    Ok(format!("{prefix}:cache:"))
}
