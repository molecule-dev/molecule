//! Typed readiness, liveness, boot and graceful-shutdown contracts.

mod client;
mod web;

pub use client::LifecycleClient;
pub use web::{mount, mount_with_draining_headers};

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};

use crate::bond::{Category, MissingBond, Registry};

pub const PROCESS_LIFECYCLE: Category<dyn ProcessLifecycle> = Category::new("process-lifecycle");

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    #[default]
    Starting,
    Ready,
    Draining,
    Stopped,
}

impl Phase {
    pub fn is_draining(self) -> bool {
        matches!(self, Self::Draining | Self::Stopped)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CheckOutcome {
    pub ok: bool,
    pub detail: Option<String>,
}

impl From<bool> for CheckOutcome {
    fn from(ok: bool) -> Self {
        Self { ok, detail: None }
    }
}

#[derive(Clone)]
pub struct Check {
    pub name: String,
    pub timeout: Option<Duration>,
    pub critical: bool,
    pub run: Arc<dyn Fn() -> BoxFuture<'static, CheckOutcome> + Send + Sync>,
}

#[derive(Clone)]
pub struct Hook {
    pub name: String,
    pub timeout: Option<Duration>,
    pub order: i32,
    pub run: Arc<HookAction>,
}

pub type HookAction =
    dyn Fn(Option<Arc<str>>) -> BoxFuture<'static, Result<(), String>> + Send + Sync;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckReport {
    pub name: String,
    pub ok: bool,
    pub critical: bool,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookReport {
    pub name: String,
    pub ok: bool,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessReport {
    pub ready: bool,
    pub state: Phase,
    pub draining: bool,
    pub warm: bool,
    pub in_flight_requests: usize,
    pub checks: Vec<CheckReport>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LivenessReport {
    pub live: bool,
    pub state: Phase,
    pub uptime_ms: u64,
    pub checks: Vec<CheckReport>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WarmupReport {
    pub ok: bool,
    pub duration_ms: u64,
    pub steps: Vec<HookReport>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShutdownReport {
    pub state: Phase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub duration_ms: u64,
    pub in_flight_at_start: usize,
    pub hooks: Vec<HookReport>,
}

/// Unregister explicitly when a component is disabled. Dropping the handle leaves it installed.
pub type Unregister = Box<dyn FnOnce() + Send>;

/// A request stays in flight until the final owner releases this guard.
pub struct RequestGuard(Option<Box<dyn FnOnce() + Send>>);

impl RequestGuard {
    pub fn new(release: impl FnOnce() + Send + 'static) -> Self {
        Self(Some(Box::new(release)))
    }
}

impl Drop for RequestGuard {
    fn drop(&mut self) {
        if let Some(release) = self.0.take() {
            release();
        }
    }
}

#[async_trait]
pub trait ProcessLifecycle: Send + Sync {
    fn phase(&self) -> Phase;
    fn mark_ready(&self);
    fn start_draining(&self, reason: Option<Arc<str>>);
    fn begin_request(&self) -> RequestGuard;
    fn in_flight_requests(&self) -> usize;
    fn is_warm(&self) -> bool;
    fn register_readiness_check(&self, check: Check) -> Unregister;
    fn register_liveness_check(&self, check: Check) -> Unregister;
    fn register_warmup_step(&self, step: Hook) -> Unregister;
    fn register_drain_hook(&self, hook: Hook) -> Unregister;
    fn register_shutdown_hook(&self, hook: Hook) -> Unregister;
    async fn wait_for_requests_to_drain(&self, timeout: Duration) -> bool;
    async fn readiness(&self) -> ReadinessReport;
    async fn liveness(&self) -> LivenessReport;
    async fn run_warmup(&self) -> WarmupReport;
    async fn run_drain_hooks(&self, reason: Option<Arc<str>>) -> Vec<HookReport>;
    async fn run_shutdown_hooks(&self, reason: Option<Arc<str>>) -> ShutdownReport;
}

pub fn require(registry: &Registry) -> Result<Arc<dyn ProcessLifecycle>, MissingBond> {
    registry.require(PROCESS_LIFECYCLE)
}
