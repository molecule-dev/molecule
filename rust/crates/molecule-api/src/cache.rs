//! Cache provider contract and typed cache-aside helpers.

use std::collections::BTreeMap;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::{sync::Arc, time::Duration};

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::bond::{Category, Registry};

/// The core cache category.
pub const CACHE: Category<dyn Cache> = Category::new("cache");

/// Cache expiration and application invalidation groups for one entry.
#[derive(Clone, Debug, Default)]
pub struct Options {
    pub ttl: Option<Duration>,
    pub tags: Vec<String>,
}

/// Errors that do not contain cache keys, values or connection settings.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CacheError {
    MissingProvider,
    Unavailable,
    InvalidNamespace,
    InvalidExpiration,
    InvalidEncoding,
}

impl fmt::Display for CacheError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider => formatter.write_str("cache provider is not configured"),
            Self::Unavailable => formatter.write_str("cache backend unavailable"),
            Self::InvalidNamespace => formatter.write_str("invalid cache namespace"),
            Self::InvalidExpiration => formatter.write_str("invalid cache expiration"),
            Self::InvalidEncoding => {
                formatter.write_str("cache value could not be decoded or encoded")
            }
        }
    }
}

impl std::error::Error for CacheError {}

/// An asynchronous cache operation.
pub type CacheFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, CacheError>> + Send + 'a>>;
pub type CacheLoader<'a> = Box<dyn FnOnce() -> CacheFuture<'a, Value> + Send + 'a>;

/// A swappable shared cache with optional time limits and tag invalidation.
pub trait Cache: Send + Sync {
    fn get<'a>(&'a self, key: &'a str) -> CacheFuture<'a, Option<Value>>;
    fn set<'a>(&'a self, key: &'a str, value: Value, options: Options) -> CacheFuture<'a, ()>;
    fn delete<'a>(&'a self, key: &'a str) -> CacheFuture<'a, bool>;
    fn invalidate_tag<'a>(&'a self, tag: &'a str) -> CacheFuture<'a, ()>;
    fn clear(&self) -> CacheFuture<'_, ()>;
    fn ping(&self) -> CacheFuture<'_, ()>;

    fn has<'a>(&'a self, key: &'a str) -> CacheFuture<'a, bool> {
        Box::pin(async move { Ok(self.get(key).await?.is_some()) })
    }

    /// Providers may override the read-through operation to coordinate misses.
    fn get_or_set_value<'a>(
        &'a self,
        key: &'a str,
        options: Options,
        load: CacheLoader<'a>,
    ) -> CacheFuture<'a, Value> {
        Box::pin(async move {
            if let Some(value) = self.get(key).await? {
                return Ok(value);
            }
            let value = load().await?;
            self.set(key, value.clone(), options).await?;
            Ok(value)
        })
    }

    fn get_many<'a>(&'a self, keys: &'a [String]) -> CacheFuture<'a, BTreeMap<String, Value>> {
        Box::pin(async move {
            let mut values = BTreeMap::new();
            for key in keys {
                if let Some(value) = self.get(key).await? {
                    values.insert(key.clone(), value);
                }
            }
            Ok(values)
        })
    }

    fn set_many<'a>(
        &'a self,
        entries: Vec<(String, Value)>,
        options: Options,
    ) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            for (key, value) in entries {
                self.set(&key, value, options.clone()).await?;
            }
            Ok(())
        })
    }

    fn delete_many<'a>(&'a self, keys: &'a [String]) -> CacheFuture<'a, usize> {
        Box::pin(async move {
            let mut deleted = 0;
            for key in keys {
                deleted += usize::from(self.delete(key).await?);
            }
            Ok(deleted)
        })
    }

    fn close(&self) -> CacheFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

/// Typed cache operations that resolve the current provider from the application registry.
pub struct BoundCache<'a> {
    registry: &'a Registry,
}

impl<'a> BoundCache<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        Self { registry }
    }

    pub fn has_provider(&self) -> bool {
        self.registry.get(CACHE).is_some()
    }

    pub fn provider(&self) -> Result<Arc<dyn Cache>, CacheError> {
        self.registry.get(CACHE).ok_or(CacheError::MissingProvider)
    }

    pub async fn get<T: DeserializeOwned>(&self, key: &str) -> Result<Option<T>, CacheError> {
        read(self.provider()?.as_ref(), key).await
    }

    pub async fn set<T: Serialize>(
        &self,
        key: &str,
        value: T,
        options: Options,
    ) -> Result<(), CacheError> {
        write(self.provider()?.as_ref(), key, value, options).await
    }

    pub async fn delete(&self, key: &str) -> Result<bool, CacheError> {
        self.provider()?.delete(key).await
    }

    pub async fn has(&self, key: &str) -> Result<bool, CacheError> {
        self.provider()?.has(key).await
    }

    pub async fn get_or_set<T, F>(
        &self,
        key: &str,
        options: Options,
        load: impl FnOnce() -> F + Send,
    ) -> Result<T, CacheError>
    where
        T: DeserializeOwned + Serialize,
        F: Future<Output = Result<T, CacheError>> + Send,
    {
        let provider = self.provider()?;
        let loader: CacheLoader<'_> = Box::new(move || {
            Box::pin(async move {
                serde_json::to_value(load().await?).map_err(|_| CacheError::InvalidEncoding)
            })
        });
        let value = provider.get_or_set_value(key, options, loader).await?;
        serde_json::from_value(value).map_err(|_| CacheError::InvalidEncoding)
    }
}

/// Read the cached value through a type that matches the application schema.
pub async fn read<T: DeserializeOwned>(
    cache: &dyn Cache,
    key: &str,
) -> Result<Option<T>, CacheError> {
    cache
        .get(key)
        .await?
        .map(|value| serde_json::from_value(value).map_err(|_| CacheError::InvalidEncoding))
        .transpose()
}

/// Cache a serializable application value.
pub async fn write<T: Serialize>(
    cache: &dyn Cache,
    key: &str,
    value: T,
    options: Options,
) -> Result<(), CacheError> {
    let value = serde_json::to_value(value).map_err(|_| CacheError::InvalidEncoding)?;
    cache.set(key, value, options).await
}

/// Return a cached value or load and cache it after a miss.
/// Concurrent misses may load more than once. Callers with side effects should
/// serialize the underlying operation using their storage contract.
pub async fn get_or_set<T, E, F>(
    cache: &dyn Cache,
    key: &str,
    options: Options,
    load: impl FnOnce() -> F,
) -> Result<T, E>
where
    T: DeserializeOwned + Serialize,
    E: From<CacheError>,
    F: Future<Output = Result<T, E>>,
{
    if let Some(value) = read(cache, key).await? {
        return Ok(value);
    }
    let value = load().await?;
    write(cache, key, &value, options).await?;
    Ok(value)
}
