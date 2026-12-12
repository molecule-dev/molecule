//! Per-test fixtures and recording bonds for Molecule API applications.

mod database;
mod fixtures;
mod helpers;
mod mock_cache;
mod mock_queue;
pub mod mock_server;
mod recording;

pub use database::{DatabaseEvent, MockDatabase, MockPoolStats, RecordedQuery};
pub use fixtures::{Device, Session, User, create_many, random_email, random_string, random_uuid};
pub use helpers::{
    Pending, Spy, SpyCall, WaitOptions, WaitTimeout, deferred, expect_error, wait, wait_for,
};
pub use mock_cache::{CachedValue, PublishedMockCache};
pub use mock_queue::{MockQueueHandle, PublishedMockQueue, QueuedMessage};
pub use recording::{MockEmail, MockLogger, RecordedLog};

use std::{
    num::NonZeroUsize,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use molecule_api::{
    bond::Registry, cache::CACHE, database::DATABASE, email::EMAILS, logger::LOGGER, queue::QUEUE,
};
pub use molecule_api_cache::Memory as MockCache;
pub use molecule_api_queue::Memory as MockQueue;

/// One fresh registry and its test providers, with independent state for every test.
pub struct TestBonds {
    pub registry: Arc<Registry>,
    pub cache: Arc<MockCache>,
    pub database: Arc<MockDatabase>,
    pub email: Arc<MockEmail>,
    pub logger: Arc<MockLogger>,
    pub queue: Arc<MockQueue>,
}

impl TestBonds {
    /// Clear fixture state while keeping this instance's provider registrations.
    pub fn reset(&self) {
        self.cache.reset();
        self.database.reset();
        self.email.reset();
        self.logger.reset();
        self.queue.reset();
    }
}

impl Default for TestBonds {
    fn default() -> Self {
        let registry = Arc::new(Registry::default());
        let cache = Arc::new(MockCache::new(NonZeroUsize::new(4096).unwrap(), None));
        let database = Arc::new(MockDatabase::default());
        let email = Arc::new(MockEmail::default());
        let logger = Arc::new(MockLogger::default());
        let queue = Arc::new(MockQueue::default());
        registry.bond(CACHE, cache.clone());
        registry.bond(DATABASE, database.clone());
        registry.bond(EMAILS, email.clone());
        registry.bond(LOGGER, logger.clone());
        registry.bond(QUEUE, queue.clone());
        Self {
            registry,
            cache,
            database,
            email,
            logger,
            queue,
        }
    }
}

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}
