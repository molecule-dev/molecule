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

    pub(crate) fn guard<'a>(
        &self,
        guard: Option<&'a str>,
    ) -> Result<Option<NamedGuard<'a>>, WorkflowError> {
        let Some(key) = guard.filter(|key| !key.is_empty()) else {
            return Ok(None);
        };
        let registered = self
            .registered
            .read()
            .expect("workflow handlers lock poisoned");
        registered
            .guards
            .get(key)
            .cloned()
            .map(|handler| Some((key, handler)))
            .ok_or_else(|| missing(HandlerKind::Guard, key))
    }

    pub(crate) fn effects(
        &self,
        exit: Option<&str>,
        action: Option<&str>,
        enter: Option<&str>,
    ) -> Result<Vec<Arc<dyn Action>>, WorkflowError> {
        let registered = self
            .registered
            .read()
            .expect("workflow handlers lock poisoned");
        [
            (HandlerKind::Exit, exit, &registered.hooks),
            (HandlerKind::Action, action, &registered.actions),
            (HandlerKind::Enter, enter, &registered.hooks),
        ]
        .into_iter()
        .filter_map(|(kind, key, handlers)| {
            let key = key.filter(|key| !key.is_empty())?;
            Some(handlers.get(key).cloned().ok_or_else(|| missing(kind, key)))
        })
        .collect()
    }
}

pub(crate) type NamedGuard<'a> = (&'a str, Arc<dyn Guard>);

fn missing(kind: HandlerKind, key: &str) -> WorkflowError {
    WorkflowError::HandlerNotRegistered {
        kind,
        key: key.to_owned(),
    }
}
