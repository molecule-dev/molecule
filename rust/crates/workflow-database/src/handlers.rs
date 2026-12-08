use std::{
    collections::BTreeMap,
    sync::{Arc, RwLock},
};

use async_trait::async_trait;
use molecule_api::workflow::{Data, HandlerKind, Workflow, WorkflowError};
use uuid::Uuid;

/// Data and context shared by the guard and each step of a transition.
pub struct Context<'a> {
    pub instance_id: Uuid,
    pub workflow_id: Uuid,
    pub action: &'a str,
    pub from_state: &'a str,
    pub to_state: &'a str,
    pub data: Data,
    pub workflow: &'a Workflow,
}

#[async_trait]
pub trait Guard: Send + Sync {
    async fn allows(&self, context: &Context<'_>) -> Result<bool, WorkflowError>;
}

#[async_trait]
pub trait Action: Send + Sync {
    async fn run(&self, context: &mut Context<'_>) -> Result<(), WorkflowError>;
}

#[derive(Default)]
pub struct Handlers {
    registered: RwLock<Registered>,
}

#[derive(Default)]
struct Registered {
    guards: BTreeMap<String, Arc<dyn Guard>>,
    actions: BTreeMap<String, Arc<dyn Action>>,
    hooks: BTreeMap<String, Arc<dyn Action>>,
}

impl Handlers {
    pub fn register_guard(&self, name: impl Into<String>, guard: Arc<dyn Guard>) {
        self.registered
            .write()
            .expect("workflow handlers lock poisoned")
            .guards
            .insert(name.into(), guard);
    }

    pub fn register_action(&self, name: impl Into<String>, action: Arc<dyn Action>) {
        self.registered
            .write()
            .expect("workflow handlers lock poisoned")
            .actions
            .insert(name.into(), action);
    }

    pub fn register_hook(&self, name: impl Into<String>, hook: Arc<dyn Action>) {
        self.registered
            .write()
            .expect("workflow handlers lock poisoned")
            .hooks
            .insert(name.into(), hook);
    }

    pub fn get_guard(&self, name: &str) -> Option<Arc<dyn Guard>> {
        self.registered
            .read()
            .expect("workflow handlers lock poisoned")
            .guards
            .get(name)
            .cloned()
    }

    pub fn get_action(&self, name: &str) -> Option<Arc<dyn Action>> {
        self.registered
            .read()
            .expect("workflow handlers lock poisoned")
            .actions
            .get(name)
            .cloned()
    }

    pub fn get_hook(&self, name: &str) -> Option<Arc<dyn Action>> {
        self.registered
            .read()
            .expect("workflow handlers lock poisoned")
            .hooks
            .get(name)
            .cloned()
    }

    pub fn has_guard(&self, name: &str) -> bool {
        self.get_guard(name).is_some()
    }

    pub fn has_action(&self, name: &str) -> bool {
        self.get_action(name).is_some()
    }

    pub fn has_hook(&self, name: &str) -> bool {
        self.get_hook(name).is_some()
    }

    pub fn clear(&self) {
        *self
            .registered
            .write()
            .expect("workflow handlers lock poisoned") = Registered::default();
    }

    pub(crate) fn plan<'a>(
        &self,
        guard: Option<&'a str>,
        exit: Option<&str>,
        action: Option<&str>,
        enter: Option<&str>,
    ) -> Result<Plan<'a>, WorkflowError> {
        let registered = self
            .registered
            .read()
            .expect("workflow handlers lock poisoned");
        let guard = guard
            .filter(|key| !key.is_empty())
            .map(|key| {
                registered
                    .guards
                    .get(key)
                    .cloned()
                    .map(|handler| (key, handler))
                    .ok_or_else(|| missing(HandlerKind::Guard, key))
            })
            .transpose()?;
        let effects = [
            (HandlerKind::Exit, exit, &registered.hooks),
            (HandlerKind::Action, action, &registered.actions),
            (HandlerKind::Enter, enter, &registered.hooks),
        ]
        .into_iter()
        .filter_map(|(kind, key, handlers)| {
            let key = key.filter(|key| !key.is_empty())?;
            Some(handlers.get(key).cloned().ok_or_else(|| missing(kind, key)))
        })
        .collect();
        Ok(Plan { guard, effects })
    }
}

pub(crate) struct Plan<'a> {
    pub guard: Option<(&'a str, Arc<dyn Guard>)>,
    pub effects: Result<Vec<Arc<dyn Action>>, WorkflowError>,
}

fn missing(kind: HandlerKind, key: &str) -> WorkflowError {
    WorkflowError::HandlerNotRegistered {
        kind,
        key: key.to_owned(),
    }
}
