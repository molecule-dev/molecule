//! Portable grow-then-shrink and in-place deployment rollout contracts.

use std::{fmt, num::NonZeroUsize, sync::Arc, time::Duration};

use async_trait::async_trait;
use futures_util::future::BoxFuture;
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

    fn supports_probe(&self) -> bool {
        true
    }

    fn supports_restore(&self) -> bool {
        true
    }

    async fn list(&self) -> Result<Vec<Instance>, Fault>;
    async fn is_serving(&self, instance: &Instance) -> Result<bool, Fault>;
    async fn replace(&self, instance: &Instance) -> Result<(), Fault>;
    async fn restore(&self, instance: &Instance) -> Result<(), Fault>;
}

pub type InstanceOperation =
    dyn for<'a> Fn(&'a Instance) -> BoxFuture<'a, Result<(), Fault>> + Send + Sync;
pub type ServingProbe = dyn for<'a> Fn(&'a str) -> BoxFuture<'a, Result<bool, Fault>> + Send + Sync;

/// Select a complete host or supply the required replacement operation directly.
#[derive(Clone, Copy)]
pub enum InPlaceOperations<'a> {
    Host {
        provider: &'a dyn InPlaceInstanceProvider,
        apply: Option<&'a InstanceOperation>,
    },
    Callback(&'a InstanceOperation),
}

impl<'a> InPlaceOperations<'a> {
    fn host(self) -> Option<&'a dyn InPlaceInstanceProvider> {
        match self {
            Self::Host { provider, .. } => Some(provider),
            Self::Callback(_) => None,
        }
    }
}

/// In-place operation callbacks can be used directly or override a host's methods.
pub struct InPlaceCallbacks<'a> {
    pub operations: InPlaceOperations<'a>,
    pub rollback: Option<&'a InstanceOperation>,
    pub probe_serving: Option<&'a ServingProbe>,
}

#[async_trait]
impl InPlaceInstanceProvider for InPlaceCallbacks<'_> {
    fn name(&self) -> Option<&str> {
        self.operations
            .host()
            .and_then(InPlaceInstanceProvider::name)
    }

    fn supports_probe(&self) -> bool {
        self.probe_serving.is_some()
            || self
                .operations
                .host()
                .is_some_and(InPlaceInstanceProvider::supports_probe)
    }

    fn supports_restore(&self) -> bool {
        self.rollback.is_some()
            || self
                .operations
                .host()
                .is_some_and(InPlaceInstanceProvider::supports_restore)
    }

    async fn list(&self) -> Result<Vec<Instance>, Fault> {
        match self.operations.host() {
            Some(host) => host.list().await,
            None => Ok(Vec::new()),
        }
    }

    async fn is_serving(&self, instance: &Instance) -> Result<bool, Fault> {
        match self.probe_serving {
            Some(probe) => probe(&instance.id).await,
            None => {
                self.operations
                    .host()
                    .ok_or(Fault::Unsupported)?
                    .is_serving(instance)
                    .await
            }
        }
    }

    async fn replace(&self, instance: &Instance) -> Result<(), Fault> {
        match self.operations {
            InPlaceOperations::Host {
                apply: Some(apply), ..
            }
            | InPlaceOperations::Callback(apply) => apply(instance).await,
            InPlaceOperations::Host {
                provider,
                apply: None,
            } => provider.replace(instance).await,
        }
    }

    async fn restore(&self, instance: &Instance) -> Result<(), Fault> {
        match self.rollback {
            Some(rollback) => rollback(instance).await,
            None => {
                self.operations
                    .host()
                    .ok_or(Fault::Unsupported)?
                    .restore(instance)
                    .await
            }
        }
    }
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
    MissingProbe,
    MissingRestore,
    Host(Fault),
    Aborted(Box<Abort>),
}

impl Error {
    pub fn error_key(&self) -> &'static str {
        match self {
            Self::Aborted(_) => ABORTED_ERROR_KEY,
            Self::InvalidInstances | Self::MissingProbe | Self::MissingRestore => {
                "deploy-rollout.error.invalidInstances"
            }
            Self::Host(_) => "deploy-rollout.error.provider",
            Self::Missing(_) => "deploy-rollout.error.notConfigured",
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing(_) => formatter.write_str("No deploy-rollout provider set. Bond one (e.g. @molecule/api-deploy-rollout-default) at startup."),
            Self::Host(error) => error.fmt(formatter),
            Self::InvalidInstances => formatter.write_str("invalid rollout instance list"),
            Self::MissingProbe => formatter.write_str("runInPlace: pass probeServing or a provider that can probe serving instances"),
            Self::MissingRestore => formatter.write_str("runInPlace: nothing to roll back with — pass rollback or a provider"),
            Self::Aborted(abort) => write!(formatter, "rollout aborted during {:?}", abort.step),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Missing(source) => Some(source),
            Self::Host(source) => Some(source),
            _ => None,
        }
    }
}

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

pub fn get_provider(registry: &Registry) -> Result<Arc<dyn Provider>, Error> {
    registry.require(DEPLOY_ROLLOUT).map_err(Error::Missing)
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.get(DEPLOY_ROLLOUT).is_some()
}

pub async fn run_rollout(registry: &Registry, options: Rollout<'_>) -> Result<Outcome, Error> {
    get_provider(registry)?.run(options).await
}

pub async fn run_in_place_rollout(
    registry: &Registry,
    options: InPlace<'_>,
) -> Result<InPlaceOutcome, Error> {
    get_provider(registry)?.run_in_place(options).await
}
