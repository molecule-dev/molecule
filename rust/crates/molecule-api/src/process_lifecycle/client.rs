use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};

use super::{Check, Hook, PROCESS_LIFECYCLE, ProcessLifecycle, Unregister};
use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};

const WIRING: Category<Wiring> = Category::new("process-lifecycle-wiring");

/// Application-scoped lifecycle registration that can precede provider installation.
pub struct LifecycleClient<'a> {
    registry: &'a Registry,
    wiring: Arc<Wiring>,
}

impl<'a> LifecycleClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        let wiring = registry
            .get(WIRING)
            .unwrap_or_else(|| registry.get_or_bond(WIRING, Arc::default()));
        Self { registry, wiring }
    }

    pub fn set_provider(&self, provider: Arc<dyn ProcessLifecycle>) -> Result<(), AlreadyBonded> {
        self.wiring
            .update(|state| {
                let previous = self
                    .registry
                    .register(PROCESS_LIFECYCLE, provider.clone())?;
                for entry in state.entries.clone() {
                    state.schedule(entry, Some(provider.clone()));
                }
                Ok(previous)
            })
            .map(|_| ())
    }

    pub fn provider(&self) -> Result<Arc<dyn ProcessLifecycle>, MissingBond> {
        self.registry.require(PROCESS_LIFECYCLE)
    }

    pub fn has_provider(&self) -> bool {
        self.registry.is_bonded(PROCESS_LIFECYCLE)
    }

    pub fn register_readiness_check(&self, check: Check) -> Unregister {
        self.register(move |provider| provider.register_readiness_check(check.clone()))
    }

    pub fn register_liveness_check(&self, check: Check) -> Unregister {
        self.register(move |provider| provider.register_liveness_check(check.clone()))
    }

    pub fn register_warmup_step(&self, step: Hook) -> Unregister {
        self.register(move |provider| provider.register_warmup_step(step.clone()))
    }

    pub fn register_drain_hook(&self, hook: Hook) -> Unregister {
        self.register(move |provider| provider.register_drain_hook(hook.clone()))
    }

    pub fn register_shutdown_hook(&self, hook: Hook) -> Unregister {
        self.register(move |provider| provider.register_shutdown_hook(hook.clone()))
    }

    /// Remove every registration made through this application's client.
    pub fn clear_registrations(&self) {
        self.wiring.update(|state| {
            for entry in std::mem::take(&mut state.entries) {
                state.schedule(entry, None);
            }
        });
    }

    fn register(
        &self,
        apply: impl Fn(&dyn ProcessLifecycle) -> Unregister + Send + Sync + 'static,
    ) -> Unregister {
        let entry = Arc::new(Registration {
            apply: Box::new(apply),
            undo: Mutex::default(),
        });
        self.wiring.update(|state| {
            state.entries.push(entry.clone());
            if let Some(provider) = self.registry.get(PROCESS_LIFECYCLE) {
                state.schedule(entry.clone(), Some(provider));
            }
        });
        let wiring = Arc::downgrade(&self.wiring);
        Box::new(move || {
            if let Some(wiring) = wiring.upgrade() {
                wiring.update(|state| {
                    state
                        .entries
                        .retain(|current| !Arc::ptr_eq(current, &entry));
                    state.schedule(entry, None);
                });
            }
        })
    }
}

type Apply = dyn Fn(&dyn ProcessLifecycle) -> Unregister + Send + Sync;

struct Registration {
    apply: Box<Apply>,
    undo: Mutex<Option<Unregister>>,
}

#[derive(Default)]
struct Wiring(Mutex<State>);

#[derive(Default)]
struct State {
    entries: Vec<Arc<Registration>>,
    pending: VecDeque<Box<dyn FnOnce() + Send>>,
    applying: bool,
}

impl State {
    fn schedule(&mut self, entry: Arc<Registration>, provider: Option<Arc<dyn ProcessLifecycle>>) {
        self.pending.push_back(Box::new(move || {
            let undo = entry.undo.lock().expect("lifecycle registration").take();
            if let Some(undo) = undo {
                undo();
            }
            if let Some(provider) = provider {
                let undo = (entry.apply)(provider.as_ref());
                *entry.undo.lock().expect("lifecycle registration") = Some(undo);
            }
        }));
    }
}

impl Wiring {
    fn update<T>(&self, update: impl FnOnce(&mut State) -> T) -> T {
        let mut state = self.0.lock().expect("lifecycle wiring");
        let result = update(&mut state);
        if state.applying || state.pending.is_empty() {
            return result;
        }
        state.applying = true;
        drop(state);

        // The queue keeps operations ordered while provider callbacks run outside the lock.
        // A provider may register other hooks while one of its callbacks is being applied.
        let mut lease = ApplyQueue(Some(self));
        loop {
            let operation = {
                let mut state = self.0.lock().expect("lifecycle wiring");
                match state.pending.pop_front() {
                    Some(operation) => operation,
                    None => {
                        state.applying = false;
                        lease.0 = None;
                        return result;
                    }
                }
            };
            operation();
        }
    }
}

struct ApplyQueue<'a>(Option<&'a Wiring>);

impl Drop for ApplyQueue<'_> {
    fn drop(&mut self) {
        if let Some(wiring) = self.0 {
            wiring.0.lock().expect("lifecycle wiring").applying = false;
        }
    }
}
