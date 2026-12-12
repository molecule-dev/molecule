//! Per-host round robin with passive failure cooldown and drain handling.

use std::{
    collections::{HashMap, HashSet},
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

use molecule_api::upstream_balancer::{
    PickError, Policy, UpstreamAddress, UpstreamBalancerProvider, UpstreamMember,
};

pub struct Balancer {
    policy: Policy,
    now: Box<dyn Fn() -> Duration + Send + Sync>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    cursors: HashMap<String, usize>,
    failures: HashMap<UpstreamAddress, Duration>,
    draining: HashSet<UpstreamAddress>,
}

impl Balancer {
    pub fn new(policy: Policy) -> Self {
        let start = Instant::now();
        Self::with_clock(policy, move || start.elapsed())
    }

    pub fn with_clock(policy: Policy, now: impl Fn() -> Duration + Send + Sync + 'static) -> Self {
        Self {
            policy,
            now: Box::new(now),
            state: Mutex::default(),
        }
    }

    fn pick_member<'a>(
        &self,
        host: &str,
        avoid: Option<&UpstreamAddress>,
        members: &'a [UpstreamMember],
    ) -> Result<&'a UpstreamMember, PickError> {
        let first = members.first().ok_or(PickError::Empty)?;
        if members.len() == 1 {
            return Ok(first);
        }

        let now = (self.now)();
        let mut state = self.state();
        let cursor = state.cursors.get(host).copied().unwrap_or_default();
        let start = if avoid.is_some() && cursor >= members.len() {
            0
        } else {
            cursor % members.len()
        };
        let mut fallback = None;
        for index in (start..members.len()).chain(0..start) {
            let member = &members[index];
            if avoid == Some(&member.address) {
                continue;
            }
            fallback.get_or_insert(index);
            if !state.is_draining(member)
                && !state.is_suspect(&member.address, now, self.policy.failure_cooldown)
            {
                fallback = Some(index);
                break;
            }
        }
        let Some(index) = fallback else {
            return Ok(first);
        };
        if let Some(cursor) = state.cursors.get_mut(host) {
            *cursor = (index + 1) % members.len();
        } else {
            state
                .cursors
                .insert(host.to_owned(), (index + 1) % members.len());
        }
        Ok(&members[index])
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Default for Balancer {
    fn default() -> Self {
        Self::new(Policy::default())
    }
}

impl UpstreamBalancerProvider for Balancer {
    fn name(&self) -> &str {
        "default"
    }

    fn pick<'a>(
        &self,
        public_host: &str,
        members: &'a [UpstreamMember],
    ) -> Result<&'a UpstreamMember, PickError> {
        self.pick_member(public_host, None, members)
    }

    fn pick_retry<'a>(
        &self,
        public_host: &str,
        avoid: &UpstreamAddress,
        members: &'a [UpstreamMember],
    ) -> Result<&'a UpstreamMember, PickError> {
        self.pick_member(public_host, Some(avoid), members)
    }

    fn note_failure(&self, member: &UpstreamAddress) {
        let now = (self.now)();
        let mut state = self.state();
        state
            .failures
            .retain(|_, at| now.saturating_sub(*at) < self.policy.failure_cooldown);
        state
            .failures
            .entry(member.clone())
            .and_modify(|previous| *previous = (*previous).max(now))
            .or_insert(now);
    }

    fn note_success(&self, member: &UpstreamAddress) {
        self.state().failures.remove(member);
    }

    fn is_suspect(&self, member: &UpstreamAddress) -> bool {
        let now = (self.now)();
        self.state()
            .is_suspect(member, now, self.policy.failure_cooldown)
    }

    fn mark_draining(&self, member: &UpstreamAddress) {
        self.state().draining.insert(member.clone());
    }

    fn clear_draining(&self, member: &UpstreamAddress) {
        self.state().draining.remove(member);
    }

    fn is_draining(&self, member: &UpstreamMember) -> bool {
        self.state().is_draining(member)
    }

    fn reset(&self) {
        *self.state() = State::default();
    }
}

impl State {
    fn is_draining(&self, member: &UpstreamMember) -> bool {
        member.draining || self.draining.contains(&member.address)
    }

    fn is_suspect(&self, member: &UpstreamAddress, now: Duration, cooldown: Duration) -> bool {
        self.failures
            .get(member)
            .is_some_and(|failed_at| now.saturating_sub(*failed_at) < cooldown)
    }
}
