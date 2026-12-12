use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use indexmap::IndexMap;
use molecule_api::cache::{Cache, CacheFuture, Options};
use serde_json::Value;

use crate::lock;

/// An inspectable test cache matching the published mock's tag and expiry behavior.
#[derive(Default)]
pub struct PublishedMockCache(Mutex<State>);

#[derive(Default)]
struct State {
    values: IndexMap<String, CachedValue>,
    tags: HashMap<String, HashSet<String>>,
}

/// A copy of the value and tags written to a test cache.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CachedValue {
    pub value: Value,
    pub tags: Vec<String>,
}

impl PublishedMockCache {
    pub fn entries(&self) -> IndexMap<String, CachedValue> {
        lock(&self.0).values.clone()
    }

    pub fn reset(&self) {
        *lock(&self.0) = State::default();
    }
}

impl Cache for PublishedMockCache {
    fn get<'a>(&'a self, key: &'a str) -> CacheFuture<'a, Option<Value>> {
        Box::pin(async move {
            Ok(lock(&self.0)
                .values
                .get(key)
                .map(|entry| entry.value.clone()))
        })
    }

    fn set<'a>(&'a self, key: &'a str, value: Value, options: Options) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            let mut state = lock(&self.0);
            for tag in &options.tags {
                state
                    .tags
                    .entry(tag.clone())
                    .or_default()
                    .insert(key.to_owned());
            }
            state.values.insert(
                key.to_owned(),
                CachedValue {
                    value,
                    tags: options.tags,
                },
            );
            Ok(())
        })
    }

    fn delete<'a>(&'a self, key: &'a str) -> CacheFuture<'a, bool> {
        Box::pin(async move { Ok(lock(&self.0).values.shift_remove(key).is_some()) })
    }

    fn invalidate_tag<'a>(&'a self, tag: &'a str) -> CacheFuture<'a, ()> {
        Box::pin(async move {
            let mut state = lock(&self.0);
            if let Some(keys) = state.tags.remove(tag) {
                state.values.retain(|key, _| !keys.contains(key));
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
}
