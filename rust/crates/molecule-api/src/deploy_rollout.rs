//! Portable grow-then-shrink and in-place deployment rollout contracts.

use std::{fmt, num::NonZeroUsize, sync::Arc, time::Duration};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::bond::{Category, MissingBond, Registry};

pub const DEPLOY_ROLLOUT: Category<dyn Provider> = Category::new("deploy-rollout");
pub const ABORTED_ERROR_KEY: &str = "deploy-rollout.error.aborted";

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_url: Option<String>,
}

impl fmt::Debug for Instance {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Instance")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Fault {
    Unsupported,
    Unavailable,
    TimedOut,
    Rejected(u16),
}

impl fmt::Display for Fault {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unsupported => formatter.write_str("operation is unsupported"),
            Self::Unavailable => formatter.write_str("instance provider unavailable"),
            Self::TimedOut => formatter.write_str("instance operation timed out"),
            Self::Rejected(status) => write!(
                formatter,
                "instance provider rejected the operation ({status})"
            ),
        }
    }
}

impl std::error::Error for Fault {}

#[async_trait]
pub trait InstanceProvider: Send + Sync {
    fn name(&self) -> Option<&str> {
        None
    }

    async fn list(&self) -> Result<Vec<Instance>, Fault> {
        Err(Fault::Unsupported)
    }

    async fn create(&self, index: usize) -> Result<Instance, Fault>;
    async fn wait_ready(&self, instance: &Instance, budget: Duration) -> Result<bool, Fault>;

    async fn is_serving(&self, _instance: &Instance) -> Result<bool, Fault> {
        Err(Fault::Unsupported)
    }

    async fn join(&self, instance: &Instance) -> Result<(), Fault>;
    async fn leave(&self, instance: &Instance) -> Result<(), Fault>;
    async fn drain(&self, instance: &Instance, budget: Duration) -> Result<(), Fault>;
    async fn destroy(&self, instance: &Instance) -> Result<(), Fault>;
}

#[async_trait]
pub trait InPlaceInstanceProvider: Send + Sync {
    fn name(&self) -> Option<&str> {
        None
    }

    async fn list(&self) -> Result<Vec<Instance>, Fault>;
    async fn is_serving(&self, instance: &Instance) -> Result<bool, Fault>;
    async fn replace(&self, instance: &Instance) -> Result<(), Fault>;
    async fn restore(&self, instance: &Instance) -> Result<(), Fault>;
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Rollback {
    #[default]
    Reverse,
    None,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    pub replicas: Option<NonZeroUsize>,
    pub max_unavailable: Option<usize>,
    pub min_healthy: Option<NonZeroUsize>,
    pub soak_ms: Option<u64>,
    pub soak_probe_ms: Option<u64>,
    pub soak_grace_ms: Option<u64>,
    pub drain_ms: Option<u64>,
    pub readiness_timeout_ms: Option<u64>,
    pub rollback: Option<Rollback>,
    pub resume: Option<bool>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Step {
    Create,
    Ready,
    Join,
    Leave,
    Drain,
    Destroy,
    Replace,
    Restore,
    Capacity,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    #[default]
    Completed,
    Aborted,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Failure {
    pub instance: Instance,
    pub step: Step,
    pub fault: Fault,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Outcome {
    pub status: Status,
    pub created: Vec<Instance>,
    pub upstreams: Vec<Instance>,
    pub retired: Vec<Instance>,
    pub failures: Vec<Failure>,
    pub rolled_back: Vec<String>,
    pub rollback_failures: Vec<Failure>,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct InPlaceOutcome {
    pub applied: Vec<String>,
    pub instances: Vec<Instance>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Abort {
    pub step: Step,
    pub failed: Option<String>,
    pub rolled_back: Vec<String>,
    pub rollback_failures: Vec<Failure>,
    pub outcome: Option<Outcome>,
    pub fault: Option<Fault>,
}

#[derive(Debug)]
pub enum Error {
    Missing(MissingBond),
    InvalidInstances,
    Host(Fault),
    Aborted(Box<Abort>),
}

impl Error {
    pub fn error_key(&self) -> &'static str {
        match self {
            Self::Aborted(_) => ABORTED_ERROR_KEY,
            Self::InvalidInstances => "deploy-rollout.error.invalidInstances",
            Self::Host(_) => "deploy-rollout.error.provider",
            Self::Missing(_) => "deploy-rollout.error.notConfigured",
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing(error) => error.fmt(formatter),
            Self::Host(error) => error.fmt(formatter),
            Self::InvalidInstances => formatter.write_str("invalid rollout instance list"),
            Self::Aborted(abort) => write!(formatter, "rollout aborted during {:?}", abort.step),
        }
    }
}

impl std::error::Error for Error {}

#[async_trait]
pub trait Observer: Send + Sync {
    async fn is_cancelled(&self) -> bool {
        false
    }

    async fn progress(&self, _line: &str) {}
}

/// An injected monotonic clock and timer for rollout control.
#[async_trait]
pub trait Clock: Send + Sync {
    fn elapsed(&self) -> Duration;
    async fn sleep(&self, duration: Duration);
}

pub struct Rollout<'a> {
    pub host: &'a dyn InstanceProvider,
    pub current: &'a [Instance],
    pub policy: Policy,
    pub observer: Option<&'a dyn Observer>,
    pub clock: Option<&'a dyn Clock>,
    pub primary_serving: bool,
}

pub struct InPlace<'a> {
    pub host: &'a dyn InPlaceInstanceProvider,
    pub machines: Option<&'a [Instance]>,
    pub policy: Policy,
    pub observer: Option<&'a dyn Observer>,
    pub clock: Option<&'a dyn Clock>,
    pub between_ms: u64,
}

#[async_trait]
pub trait Provider: Send + Sync {
    fn name(&self) -> &str;
    async fn run(&self, options: Rollout<'_>) -> Result<Outcome, Error>;
    async fn run_in_place(&self, options: InPlace<'_>) -> Result<InPlaceOutcome, Error>;
}

pub fn set_provider(registry: &Registry, provider: Arc<dyn Provider>) {
    registry.bond(DEPLOY_ROLLOUT, provider);
}

pub fn get_provider(registry: &Registry) -> Result<Arc<dyn Provider>, MissingBond> {
    registry.require(DEPLOY_ROLLOUT)
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.get(DEPLOY_ROLLOUT).is_some()
}

pub async fn run_rollout(registry: &Registry, options: Rollout<'_>) -> Result<Outcome, Error> {
    get_provider(registry)
        .map_err(Error::Missing)?
        .run(options)
        .await
}

pub async fn run_in_place_rollout(
    registry: &Registry,
    options: InPlace<'_>,
) -> Result<InPlaceOutcome, Error> {
    get_provider(registry)
        .map_err(Error::Missing)?
        .run_in_place(options)
        .await
}
