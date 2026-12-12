//! Single-instance leadership for services backed by a shared lock connection.

use std::{fmt, future::Future, pin::Pin, sync::Arc};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::bond::{Category, Registry};

pub const INSTANCE_LEADERSHIP: Category<dyn InstanceLeadershipProvider> =
    Category::new("instance-leadership");

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LeadershipState {
    #[default]
    Follower,
    Leader,
    Stopped,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LockError;

impl fmt::Display for LockError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("instance leadership lock is unavailable")
    }
}

impl std::error::Error for LockError {}

/// A lock owned by a dedicated connection. Dropping the session closes it.
#[async_trait]
pub trait LeaderLockSession: Send {
    async fn try_lock(&mut self) -> Result<bool, LockError>;
    async fn wait_for_loss(&mut self);
    async fn release(self: Box<Self>);
}

#[async_trait]
pub trait LeaderLockFactory: Send + Sync {
    async fn open(&self) -> Result<Box<dyn LeaderLockSession>, LockError>;
}

type Hook =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Result<(), LockError>> + Send>> + Send + Sync>;

#[derive(Clone)]
pub struct LeadershipHooks {
    acquired: Hook,
    lost: Hook,
}

impl LeadershipHooks {
    pub fn new<A, L>(
        acquired: impl Fn() -> A + Send + Sync + 'static,
        lost: impl Fn() -> L + Send + Sync + 'static,
    ) -> Self
    where
        A: Future<Output = Result<(), LockError>> + Send + 'static,
        L: Future<Output = Result<(), LockError>> + Send + 'static,
    {
        Self {
            acquired: Arc::new(move || Box::pin(acquired())),
            lost: Arc::new(move || Box::pin(lost())),
        }
    }

    pub async fn acquired(&self) -> Result<(), LockError> {
        (self.acquired)().await
    }

    pub async fn lost(&self) -> Result<(), LockError> {
        (self.lost)().await
    }
}

#[async_trait]
pub trait InstanceLeadershipProvider: Send + Sync {
    fn state(&self) -> LeadershipState;

    fn is_leader(&self) -> bool {
        self.state() == LeadershipState::Leader
    }

    fn acquire(&self, hooks: LeadershipHooks);
    async fn release(&self);
}

pub fn state(registry: &Registry) -> LeadershipState {
    registry
        .get(INSTANCE_LEADERSHIP)
        .map_or(LeadershipState::Follower, |provider| provider.state())
}

pub fn is_leader(registry: &Registry) -> bool {
    state(registry) == LeadershipState::Leader
}

pub async fn release(registry: &Registry) {
    if let Some(provider) = registry.get(INSTANCE_LEADERSHIP) {
        provider.release().await;
    }
}
