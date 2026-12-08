use std::num::NonZeroUsize;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use lru::LruCache;
use molecule_api::cache::{Cache, CacheError, CacheFuture, Options};
use serde_json::Value;
use tokio::{runtime::Handle, task::JoinHandle};

struct Entry {
    value: Value,
    expires: Option<Instant>,
    tags: Vec<String>,
}

impl Entry {
    fn expired(&self, now: Instant) -> bool {
        self.expires.is_some_and(|expires| expires <= now)
    }
}

/// A bounded in-process LRU cache with per-entry TTL and tags.
pub struct Memory {
    values: Arc<Mutex<LruCache<String, Entry>>>,
    default_ttl: Option<Duration>,
    cleanup: Mutex<Cleanup>,
}

enum Cleanup {
    Disabled,
    Ready(Duration),
    Running(JoinHandle<()>),
}

impl Memory {
    pub fn new(capacity: NonZeroUsize, default_ttl: Option<Duration>) -> Self {
        Self::with_cleanup(capacity, default_ttl, Duration::from_secs(60))
    }

    /// Discard the entries held by this in-process instance.
    pub fn reset(&self) {
        self.values
            .lock()
            .expect("memory cache lock poisoned")
            .clear();
    }

    /// Configure the interval for removing expired entries. A zero interval uses lazy removal.
    pub fn with_cleanup(
        capacity: NonZeroUsize,
        default_ttl: Option<Duration>,
        interval: Duration,
    ) -> Self {
        Self {
            values: Arc::new(Mutex::new(LruCache::new(capacity))),
            default_ttl,
            cleanup: Mutex::new(if interval.is_zero() {
                Cleanup::Disabled
            } else {
                Cleanup::Ready(interval)
            }),
        }
    }

    fn start_cleanup(&self) {
        let mut state = self
            .cleanup
            .lock()
            .expect("memory cache cleanup lock poisoned");
        if let Cleanup::Ready(interval) = *state {
            if let Ok(runtime) = Handle::try_current() {
                let cache = Arc::downgrade(&self.values);
                *state = Cleanup::Running(runtime.spawn(async move {
                    loop {
                        tokio::time::sleep(interval).await;
                        let Some(cache) = cache.upgrade() else { break };
                        let mut values = cache.lock().expect("memory cache lock poisoned");
                        let now = Instant::now();
                        let expired = values
                            .iter()
                            .filter(|(_, entry)| entry.expired(now))
                            .map(|(key, _)| key.clone())
                            .collect::<Vec<_>>();
                        for key in expired {
                            values.pop(&key);
                        }
                    }
                }));
            }
        }
    }

    fn stop_cleanup(&self) {
        let mut state = self
            .cleanup
            .lock()
            .expect("memory cache cleanup lock poisoned");
        if let Cleanup::Running(task) = std::mem::replace(&mut *state, Cleanup::Disabled) {
            task.abort();
        }
    }
}

impl Drop for Memory {
    fn drop(&mut self) {
        self.stop_cleanup();
    }
}

impl Default for Memory {
    fn default() -> Self {
        Self::new(
            NonZeroUsize::new(1000).expect("fixed cache capacity is nonzero"),
            None,
        )
    }
}

impl Cache for Memory {
    fn get<'a>(&'a self, key: &'a str) -> CacheFuture<'a, Option<Value>> {
        Box::pin(async move {
            let mut values = self.values.lock().expect("memory cache lock poisoned");
            if values
                .peek(key)
                .is_some_and(|entry| entry.expired(Instant::now()))
            {
                values.pop(key);
                return Ok(None);
            }
            Ok(values.get(key).map(|entry| entry.value.clone()))
        })
    }

    fn has<'a>(&'a self, key: &'a str) -> CacheFuture<'a, bool> {
        Box::pin(async move {
            let mut values = self.values.lock().expect("memory cache lock poisoned");
            match values.peek(key) {
                Some(entry) if entry.expired(Instant::now()) => {
                    values.pop(key);
                    Ok(false)
                }
                Some(_) => Ok(true),
                None => Ok(false),
            }
        })
    }

    fn set<'a>(&'a self, key: &'a str, value: Value, options: Options) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            let now = Instant::now();
            let expires = options
                .ttl
                .or(self.default_ttl)
                .filter(|ttl| !ttl.is_zero())
                .map(|ttl| now.checked_add(ttl).ok_or(CacheError::InvalidExpiration))
                .transpose()?;
            self.start_cleanup();
            let mut values = self.values.lock().expect("memory cache lock poisoned");
            if values.len() == values.cap().get() && !values.contains(key) {
                let expired = values
                    .iter()
                    .find(|(_, entry)| entry.expired(now))
                    .map(|(key, _)| key.clone());
                if let Some(expired) = expired {
                    values.pop(&expired);
                }
            }
            values.put(
                key.to_owned(),
                Entry {
                    value,
                    expires,
                    tags: options.tags,
                },
            );
            Ok(())
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> CacheFuture<'a, bool> {
        Box::pin(async move {
            Ok(self
                .values
                .lock()
                .expect("memory cache lock poisoned")
                .pop(key)
                .is_some())
        })
    }

    fn invalidate_tag<'a>(&'a self, tag: &'a str) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            let mut values = self.values.lock().expect("memory cache lock poisoned");
            let keys = values
                .iter()
                .filter(|(_, entry)| entry.tags.iter().any(|entry| entry == tag))
                .map(|(key, _)| key.clone())
                .collect::<Vec<_>>();
            for key in keys {
                values.pop(&key);
            }
            Ok(())
        })
    }

    fn clear(&self) -> CacheFuture<'_, ()> {
        Box::pin(async {
            self.reset();
            Ok(())
        })
    }

    fn ping(&self) -> CacheFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }

    fn close(&self) -> CacheFuture<'_, ()> {
        Box::pin(async {
            self.stop_cleanup();
            self.clear().await
        })
    }
}
