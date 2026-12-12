//! Durable create-attempt ownership journal and reconciler for Fly Machines.

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use molecule_api::code_sandbox::SandboxError;
use serde::{Deserialize, Serialize};

/// Durable lifecycle state for one Fly create attempt.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FlyCreateAttemptState {
    Creating,
    Serving,
    Failed,
    Abandoned,
}

/// Durable Machine POST lifecycle outcome.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum MachineCreateOutcome {
    NotStarted,
    Pending,
    Rejected,
    Unknown,
    Accepted,
}

/// Volume ownership intent recorded for one create attempt.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlyCreateVolumeIntent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logical_name: Option<String>,
    pub workspace: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by_attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adopted_by_attempt_id: Option<String>,
}

/// Private Flycast address allocation recorded for one create attempt.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlyCreateAddressIntent {
    pub target_app: String,
    pub network: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ip: Option<String>,
    pub owned: bool,
    pub resolved: bool,
}

/// Complete durable ownership record for one Fly create attempt.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlyCreateAttempt {
    pub attempt_id: String,
    pub project_id: String,
    pub app_name: String,
    pub state: FlyCreateAttemptState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_create_failed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_create_outcome: Option<MachineCreateOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_created_by_attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_created_by_attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_create_resolved: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_adopted: Option<bool>,
    #[serde(default)]
    pub volumes: Vec<FlyCreateVolumeIntent>,
    #[serde(default)]
    pub addresses: Vec<FlyCreateAddressIntent>,
}

/// Summary returned by [`crate::FlySandbox::reconcile_create_attempts`].
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
pub struct FlyCreateReconcileSummary {
    pub deleted: usize,
    pub failed: usize,
}

/// Options controlling one reconciliation pass over durable create attempts.
#[derive(Clone, Debug, Default)]
pub struct ReconcileCreateAttemptsOptions {
    pub now: Option<DateTime<Utc>>,
    pub create_timeout_ms: Option<u64>,
    pub attempt_id: Option<String>,
}

/// Application-supplied durable journal for Fly create/destroy reconciliation.
#[async_trait]
pub trait FlyCreateAttemptJournal: Send + Sync {
    async fn assert_create_allowed(&self) -> Result<(), SandboxError>;
    async fn begin(&self, attempt: FlyCreateAttempt) -> Result<(), SandboxError>;
    async fn get(&self, attempt_id: &str) -> Result<Option<FlyCreateAttempt>, SandboxError>;
    async fn for_app(&self, app_name: &str) -> Result<Vec<FlyCreateAttempt>, SandboxError>;
    async fn mark_state(
        &self,
        attempt_id: &str,
        state: FlyCreateAttemptState,
        sandbox_id: Option<&str>,
    ) -> Result<(), SandboxError>;
    async fn record_machine_provenance(
        &self,
        attempt_id: &str,
        machine_id: &str,
    ) -> Result<(), SandboxError>;
    async fn reclaimable(
        &self,
        cutoff: DateTime<Utc>,
    ) -> Result<Vec<FlyCreateAttempt>, SandboxError>;
    async fn forget(&self, attempt_id: &str) -> Result<(), SandboxError>;
}
