//! In-memory and local-service-backed Molecule cache providers.

use molecule_api::logger::{Entry, Level, Logger};
use serde_json::Map;

mod lifecycle;
mod memcached;
mod memory;

pub use memcached::{Memcached, MemcachedOptions, register_memcached_definitions};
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

fn cache_read<T, E>(
    logger: &dyn Logger,
    message: &str,
    operation: &'static str,
    response: Result<T, E>,
) -> Option<T> {
    match response {
        Ok(value) => Some(value),
        Err(_) => {
            logger.emit(Entry {
                level: Level::Error,
                message,
                fields: &Map::from_iter([("operation".to_owned(), operation.into())]),
            });
            None
        }
    }
}
