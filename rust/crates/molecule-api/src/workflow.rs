//! Typed workflow definitions, instances, and transition histories.

use std::{error::Error, fmt, sync::Arc};

use async_trait::async_trait;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::{
    bond::{AlreadyBonded, Category, MissingBond, Registry},
    database::DatabaseError,
    i18n::{TranslateOptions, translate},
};

/// Singleton category for the application's workflow provider.
pub const WORKFLOW: Category<dyn WorkflowProvider> = Category::new("workflow");

const MISSING_PROVIDER_KEY: &str = "workflow.error.noProvider";
const MISSING_PROVIDER_MESSAGE: &str =
    "Workflow provider not configured. Bond one first using bond('workflow', provider).";

pub type Data = Map<String, Value>;

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_prefix: Option<String>,
    #[serde(flatten)]
    pub provider_options: Data,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Definition {
    pub name: String,
    pub initial_state: String,
    pub states: IndexMap<String, StateDefinition>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateDefinition {
    pub transitions: IndexMap<String, TransitionDefinition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_enter: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_exit: Option<String>,
    #[serde(default, rename = "final", skip_serializing_if = "Option::is_none")]
    pub final_state: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct TransitionDefinition {
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guard: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Workflow {
    pub id: Uuid,
    #[serde(flatten)]
    pub definition: Definition,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    pub id: Uuid,
    pub workflow_id: Uuid,
    pub state: String,
    pub data: Data,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub id: Uuid,
    pub instance_id: Uuid,
    pub action: String,
    pub from_state: String,
    pub to_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Data>,
    pub created_at: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HandlerKind {
    Guard,
    Action,
    Enter,
    Exit,
}

#[derive(Debug)]
pub enum WorkflowError {
    MissingProvider,
    ProviderNotConfigured {
        missing: MissingBond,
        message: String,
    },
    WorkflowNotFound(Uuid),
    InstanceNotFound(Uuid),
    InvalidState(String),
    InvalidAction {
        action: String,
        state: String,
    },
    HandlerNotRegistered {
        kind: HandlerKind,
        key: String,
    },
    GuardRejected {
        instance: Uuid,
        action: String,
        guard: String,
    },
    HandlerFailed,
    Database(DatabaseError),
}

impl WorkflowError {
    pub fn key(&self) -> &'static str {
        match self {
            Self::MissingProvider | Self::ProviderNotConfigured { .. } => MISSING_PROVIDER_KEY,
            Self::WorkflowNotFound(_) => "workflow.error.workflowNotFound",
            Self::InstanceNotFound(_) => "workflow.error.instanceNotFound",
            Self::InvalidState(_) => "workflow.error.invalidState",
            Self::InvalidAction { .. } => "workflow.error.invalidAction",
            Self::HandlerNotRegistered {
                kind: HandlerKind::Guard,
                ..
            } => "workflow.error.guardNotRegistered",
            Self::HandlerNotRegistered {
                kind: HandlerKind::Action,
                ..
            } => "workflow.error.actionNotRegistered",
            Self::HandlerNotRegistered { .. } => "workflow.error.hookNotRegistered",
            Self::GuardRejected { .. } => "workflow.error.guardRejected",
            Self::HandlerFailed => "workflow.error.handlerFailed",
            Self::Database(_) => "workflow.error.database",
        }
    }
}

impl fmt::Display for WorkflowError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider => formatter.write_str(MISSING_PROVIDER_MESSAGE),
            Self::ProviderNotConfigured { message, .. } => formatter.write_str(message),
            Self::WorkflowNotFound(id) => write!(formatter, "Workflow '{id}' not found"),
            Self::InstanceNotFound(id) => write!(formatter, "Workflow instance '{id}' not found"),
            Self::InvalidState(state) => write!(
                formatter,
                "State '{state}' not found in workflow definition"
            ),
            Self::InvalidAction { action, state } => write!(
                formatter,
                "Action '{action}' is not available from state '{state}'"
            ),
            Self::HandlerNotRegistered { kind, key } => match kind {
                HandlerKind::Guard => write!(
                    formatter,
                    "Guard '{key}' is referenced by this transition but no handler is registered. Register it with registerGuard('{key}', fn)."
                ),
                HandlerKind::Action => write!(
                    formatter,
                    "Action handler '{key}' is referenced by this transition but no handler is registered. Register it with registerAction('{key}', fn)."
                ),
                HandlerKind::Enter | HandlerKind::Exit => {
                    let hook = if *kind == HandlerKind::Enter {
                        "onEnter"
                    } else {
                        "onExit"
                    };
                    write!(
                        formatter,
                        "{hook} hook '{key}' is referenced by this state but no handler is registered. Register it with registerHook('{key}', fn)."
                    )
                }
            },
            Self::GuardRejected {
                instance,
                action,
                guard,
            } => write!(
                formatter,
                "Transition '{action}' on instance '{instance}' was blocked by guard '{guard}'"
            ),
            Self::HandlerFailed => formatter.write_str("Workflow handler failed"),
            Self::Database(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl Error for WorkflowError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::ProviderNotConfigured { missing, .. } => Some(missing),
            Self::Database(error) => Some(error),
            _ => None,
        }
    }
}

impl From<DatabaseError> for WorkflowError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

#[async_trait]
pub trait WorkflowProvider: Send + Sync {
    fn name(&self) -> &str;
    async fn create_workflow(&self, definition: Definition) -> Result<Workflow, WorkflowError>;
    async fn get_workflow(&self, workflow: Uuid) -> Result<Option<Workflow>, WorkflowError>;
    async fn list_workflows(&self) -> Result<Vec<Workflow>, WorkflowError>;
    async fn start_instance(&self, workflow: Uuid, data: Data) -> Result<Instance, WorkflowError>;
    async fn get_instance(&self, instance: Uuid) -> Result<Option<Instance>, WorkflowError>;
    async fn transition(
        &self,
        instance: Uuid,
        action: &str,
        data: Option<Data>,
    ) -> Result<Instance, WorkflowError>;
    async fn get_state(&self, instance: Uuid) -> Result<String, WorkflowError> {
        self.get_instance(instance)
            .await?
            .map(|instance| instance.state)
            .ok_or(WorkflowError::InstanceNotFound(instance))
    }
    async fn get_history(&self, instance: Uuid) -> Result<Vec<Event>, WorkflowError>;
    async fn get_available_actions(&self, instance: Uuid) -> Result<Vec<String>, WorkflowError>;
}

/// Register the application's typed workflow provider.
pub fn set_provider(registry: &Registry, provider: Arc<dyn WorkflowProvider>) {
    registry.bond(WORKFLOW, provider);
}

pub fn get_provider(registry: &Registry) -> Result<Arc<dyn WorkflowProvider>, WorkflowError> {
    registry.get(WORKFLOW).ok_or(WorkflowError::MissingProvider)
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.is_bonded(WORKFLOW)
}

/// Workflow operations through the provider bonded to one application.
pub struct WorkflowClient<'a>(&'a Registry);

impl<'a> WorkflowClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(WORKFLOW);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn WorkflowProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(WORKFLOW, provider).map(|_| ())
    }

    pub fn provider(&self) -> Result<Arc<dyn WorkflowProvider>, WorkflowError> {
        self.0
            .require(WORKFLOW)
            .map_err(|missing| WorkflowError::ProviderNotConfigured {
                missing,
                message: translate(
                    self.0,
                    MISSING_PROVIDER_KEY,
                    None,
                    TranslateOptions {
                        default_value: Some(MISSING_PROVIDER_MESSAGE),
                        ..TranslateOptions::default()
                    },
                ),
            })
    }

    pub fn has_provider(&self) -> bool {
        has_provider(self.0)
    }

    pub async fn create_workflow(&self, definition: Definition) -> Result<Workflow, WorkflowError> {
        self.provider()?.create_workflow(definition).await
    }

    pub async fn get_workflow(&self, id: Uuid) -> Result<Option<Workflow>, WorkflowError> {
        self.provider()?.get_workflow(id).await
    }

    pub async fn list_workflows(&self) -> Result<Vec<Workflow>, WorkflowError> {
        self.provider()?.list_workflows().await
    }

    pub async fn start_instance(
        &self,
        workflow: Uuid,
        data: Option<Data>,
    ) -> Result<Instance, WorkflowError> {
        self.provider()?
            .start_instance(workflow, data.unwrap_or_default())
            .await
    }

    pub async fn get_instance(&self, instance: Uuid) -> Result<Option<Instance>, WorkflowError> {
        self.provider()?.get_instance(instance).await
    }

    pub async fn transition(
        &self,
        instance: Uuid,
        action: &str,
        data: Option<Data>,
    ) -> Result<Instance, WorkflowError> {
        self.provider()?.transition(instance, action, data).await
    }

    pub async fn get_state(&self, instance: Uuid) -> Result<String, WorkflowError> {
        self.provider()?.get_state(instance).await
    }

    pub async fn get_history(&self, instance: Uuid) -> Result<Vec<Event>, WorkflowError> {
        self.provider()?.get_history(instance).await
    }

    pub async fn get_available_actions(
        &self,
        instance: Uuid,
    ) -> Result<Vec<String>, WorkflowError> {
        self.provider()?.get_available_actions(instance).await
    }
}
