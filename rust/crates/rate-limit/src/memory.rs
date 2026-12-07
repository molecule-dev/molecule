use std::num::{NonZeroU32, NonZeroUsize};
use std::sync::Mutex;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use lru::LruCache;
use molecule_api::rate_limit::{Decision, Limit, Limiter, Options, Override, RateLimitError};

use crate::{decision, end};

#[derive(Clone, Copy)]
struct Bucket {
    started: DateTime<Utc>,
    count: u32,
}

struct State {
    options: Options,
    buckets: LruCache<String, Bucket>,
}

/// A fixed-window limiter with bounded storage and capacity refusal.
pub struct Memory(Mutex<State>);

impl Default for Memory {
    fn default() -> Self {
        Self::new(Options::default())
    }
}

impl Memory {
    pub fn new(options: Options) -> Self {
        Self::with_capacity(options, NonZeroUsize::new(10_000).expect("fixed capacity"))
    }

    pub fn with_capacity(options: Options, capacity: NonZeroUsize) -> Self {
        Self(Mutex::new(State {
            options,
            buckets: LruCache::new(capacity),
        }))
    }
}

impl State {
    fn bucket(&mut self, key: &str, now: DateTime<Utc>, limit: Limit) -> Bucket {
        if let Some(bucket) = self.buckets.peek(key).copied() {
            if now < end(bucket.started, limit) {
                return bucket;
            }
            self.buckets.pop(key);
        }
        if self.buckets.len() == self.buckets.cap().get() {
            while let Some((_, oldest)) = self.buckets.peek_lru() {
                // Insertion order is window-start order. Preserve existing identities at capacity.
                if now < end(oldest.started, limit) {
                    return Bucket {
                        started: oldest.started,
                        count: limit.max,
                    };
                }
                self.buckets.pop_lru();
            }
        }
        Bucket {
            started: now,
            count: 0,
        }
    }
}

#[async_trait]
impl Limiter for Memory {
    async fn check(&self, key: &str) -> Result<Decision, RateLimitError> {
        let mut state = self.0.lock().map_err(|_| RateLimitError::Unavailable)?;
        let now = Utc::now();
        let key = state.options.key(key);
        let limit = state.options.limit;
        let bucket = state.bucket(&key, now, limit);
        Ok(decision(
            bucket.count,
            bucket.count < limit.max,
            now,
            end(bucket.started, limit),
            limit,
        ))
    }

    async fn consume(
        &self,
        key: &str,
        cost: NonZeroU32,
        overrides: Override,
    ) -> Result<Decision, RateLimitError> {
        let mut state = self.0.lock().map_err(|_| RateLimitError::Unavailable)?;
        let now = Utc::now();
        let key = state.options.key(key);
        let limit = overrides.apply(state.options.limit);
        let mut bucket = state.bucket(&key, now, limit);
        let allowed = cost.get() <= limit.max.saturating_sub(bucket.count);
        if allowed {
            bucket.count += cost.get();
            if let Some(previous) = state.buckets.peek_mut(&key) {
                *previous = bucket;
            } else {
                state.buckets.put(key, bucket);
            }
        }
        Ok(decision(
            bucket.count,
            allowed,
            now,
            end(bucket.started, limit),
            limit,
        ))
    }

    async fn reset(&self, key: &str) -> Result<(), RateLimitError> {
        let mut state = self.0.lock().map_err(|_| RateLimitError::Unavailable)?;
        let key = state.options.key(key);
        state.buckets.pop(&key);
        Ok(())
    }

    async fn refund(&self, key: &str, cost: u32) -> Result<(), RateLimitError> {
        if cost == 0 {
            return Ok(());
        }
        let mut state = self.0.lock().map_err(|_| RateLimitError::Unavailable)?;
        let key = state.options.key(key);
        let limit = state.options.limit;
        let Some(bucket) = state.buckets.peek_mut(&key) else {
            return Ok(());
        };
        if Utc::now() >= end(bucket.started, limit) {
            return Ok(());
        }
        bucket.count = bucket.count.saturating_sub(cost);
        if bucket.count == 0 {
            state.buckets.pop(&key);
        }
        Ok(())
    }

    fn configure(&self, options: Options) {
        if let Ok(mut state) = self.0.lock() {
            state.options = options;
        }
    }
}
