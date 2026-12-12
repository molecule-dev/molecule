//! Readiness-gated deployment replacement and reversible in-place changes.

use std::{collections::HashSet, time::Duration};

use async_trait::async_trait;
use molecule_api::deploy_rollout::{
    Abort, Clock, Error, Failure, Fault, InPlace, InPlaceInstanceProvider, InPlaceOutcome,
    Instance, InstanceProvider, Observer, Outcome, Policy, Provider, Rollback, Rollout, Status,
    Step,
};
use tokio::time::{Instant, sleep, timeout};

pub const DEFAULT_ROLLOUT_DRAIN_MS: u64 = 25_000;
pub const DEFAULT_ROLLOUT_READINESS_TIMEOUT_MS: u64 = 120_000;
pub const DEFAULT_SOAK_PROBE_MS: u64 = 2_000;
pub const DEFAULT_MIN_HEALTHY: usize = 1;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ResolvedPolicy {
    pub replicas: usize,
    pub min_healthy: usize,
    pub soak: Duration,
    pub soak_probe: Duration,
    pub soak_grace: Duration,
    pub drain: Duration,
    pub readiness: Duration,
    pub rollback: Rollback,
    pub resume: bool,
}

pub fn resolve_policy(policy: Policy, instance_count: usize) -> ResolvedPolicy {
    let soak = policy.soak_ms.unwrap_or_default();
    let derived = policy
        .max_unavailable
        .map_or(DEFAULT_MIN_HEALTHY, |unavailable| {
            instance_count.saturating_sub(unavailable).max(1)
        });
    ResolvedPolicy {
        replicas: policy
            .replicas
            .map_or(instance_count.max(1), |count| count.get()),
        min_healthy: policy.min_healthy.map_or(derived, |count| count.get()),
        soak: Duration::from_millis(soak),
        soak_probe: Duration::from_millis(
            policy.soak_probe_ms.unwrap_or(DEFAULT_SOAK_PROBE_MS).max(1),
        ),
        soak_grace: Duration::from_millis(
            policy
                .soak_grace_ms
                .unwrap_or_else(|| soak.saturating_add(60_000))
                .max(1),
        ),
        drain: Duration::from_millis(policy.drain_ms.unwrap_or(DEFAULT_ROLLOUT_DRAIN_MS)),
        readiness: Duration::from_millis(
            policy
                .readiness_timeout_ms
                .unwrap_or(DEFAULT_ROLLOUT_READINESS_TIMEOUT_MS)
                .max(1),
        ),
        rollback: policy.rollback.unwrap_or_default(),
        resume: policy.resume.unwrap_or(true),
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct DefaultRollout;

/// Create a fresh default deploy-rollout provider.
pub fn create_provider() -> DefaultRollout {
    DefaultRollout
}

/// One plain sentence describing a finished rollout, or `None` for single-replica deploys.
pub fn describe_rollout_result(outcome: &Outcome, replicas: usize) -> Option<String> {
    if replicas <= 1 {
        return None;
    }
    let copies = if replicas == 1 { "copy" } else { "copies" };
    let retired_copies = if outcome.retired.len() == 1 {
        "copy"
    } else {
        "copies"
    };
    Some(format!(
        "Running {replicas} {copies} of this app. Replaced {} old {retired_copies} one at a time. Each was told to finish its requests first.",
        outcome.retired.len()
    ))
}

#[async_trait]
impl Provider for DefaultRollout {
    fn name(&self) -> &str {
        "default"
    }

    async fn run(&self, options: Rollout<'_>) -> Result<Outcome, Error> {
        run_grow_then_shrink(options).await
    }

    async fn run_in_place(&self, options: InPlace<'_>) -> Result<InPlaceOutcome, Error> {
        run_in_place(options).await
    }
}

pub async fn run_grow_then_shrink(options: Rollout<'_>) -> Result<Outcome, Error> {
    let policy = resolve_policy(options.policy, options.current.len().max(1));
    let mut ids = validated_ids(options.current)?;
    let default_clock = TokioClock(Instant::now());
    let clock = options.clock.unwrap_or(&default_clock);
    let host = options.host;
    let mut outcome = Outcome::default();
    let mut attempted_join = HashSet::new();
    if policy.resume {
        if let Some(listed) = resumed(host, policy).await {
            report(
                options.observer,
                "Rollout already has its target set serving.",
            )
            .await;
            return Ok(Outcome {
                upstreams: listed,
                ..outcome
            });
        }
    }

    for index in 0..policy.replicas.saturating_sub(1) {
        if cancelled(options.observer).await {
            return abort_growth(host, outcome, &attempted_join, Step::Cancelled, None, None).await;
        }
        let instance = match host.create(index).await {
            Ok(instance) if !instance.id.is_empty() && ids.insert(instance.id.clone()) => instance,
            Ok(_) => {
                return abort_growth(
                    host,
                    outcome,
                    &attempted_join,
                    Step::Create,
                    None,
                    Some(Fault::Unavailable),
                )
                .await;
            }
            Err(fault) => {
                return abort_growth(
                    host,
                    outcome,
                    &attempted_join,
                    Step::Create,
                    None,
                    Some(fault),
                )
                .await;
            }
        };
        let failed = Some(instance.id.clone());
        outcome.created.push(instance.clone());
        match timeout(
            policy.readiness,
            host.wait_ready(&instance, policy.readiness),
        )
        .await
        {
            Ok(Ok(true)) => {}
            Ok(Err(fault)) => {
                return abort_growth(
                    host,
                    outcome,
                    &attempted_join,
                    Step::Ready,
                    failed,
                    Some(fault),
                )
                .await;
            }
            _ => {
                return abort_growth(
                    host,
                    outcome,
                    &attempted_join,
                    Step::Ready,
                    failed,
                    Some(Fault::TimedOut),
                )
                .await;
            }
        }
        attempted_join.insert(instance.id.clone());
        if let Err(fault) = host.join(&instance).await {
            return abort_growth(
                host,
                outcome,
                &attempted_join,
                Step::Join,
                failed,
                Some(fault),
            )
            .await;
        }
        outcome.upstreams.push(instance.clone());
        if !soak(clock, policy, || host.is_serving(&instance)).await {
            return abort_growth(
                host,
                outcome,
                &attempted_join,
                Step::Ready,
                failed,
                Some(Fault::TimedOut),
            )
            .await;
        }
        report(options.observer, "A replacement is ready and serving.").await;
    }

    if cancelled(options.observer).await {
        return abort_growth(host, outcome, &attempted_join, Step::Cancelled, None, None).await;
    }
    if options.current.is_empty() || outcome.upstreams.is_empty() {
        return Ok(outcome);
    }
    let healthy = outcome.upstreams.len() + usize::from(options.primary_serving);
    if healthy < policy.min_healthy {
        return abort_growth(host, outcome, &attempted_join, Step::Capacity, None, None).await;
    }

    for instance in options.current {
        if let Err(fault) = host.leave(instance).await {
            outcome.failures.push(failure(instance, Step::Leave, fault));
        }
        match timeout(policy.drain, host.drain(instance, policy.drain)).await {
            Ok(Ok(())) => {}
            Ok(Err(fault)) => outcome.failures.push(failure(instance, Step::Drain, fault)),
            Err(_) => outcome
                .failures
                .push(failure(instance, Step::Drain, Fault::TimedOut)),
        }
        match host.destroy(instance).await {
            Ok(()) => outcome.retired.push(instance.clone()),
            Err(fault) => outcome
                .failures
                .push(failure(instance, Step::Destroy, fault)),
        }
    }

    Ok(outcome)
}

async fn resumed(host: &dyn InstanceProvider, policy: ResolvedPolicy) -> Option<Vec<Instance>> {
    let instances = host.list().await.ok()?;
    if instances.len() != policy.replicas || validated_ids(&instances).is_err() {
        return None;
    }
    for instance in &instances {
        if !matches!(
            timeout(policy.readiness, host.is_serving(instance)).await,
            Ok(Ok(true))
        ) {
            return None;
        }
    }
    Some(instances)
}

async fn abort_growth(
    host: &dyn InstanceProvider,
    mut outcome: Outcome,
    attempted_join: &HashSet<String>,
    step: Step,
    failed: Option<String>,
    fault: Option<Fault>,
) -> Result<Outcome, Error> {
    outcome.status = Status::Aborted;
    for instance in outcome.created.iter().rev() {
        if attempted_join.contains(&instance.id)
            && let Err(fault) = host.leave(instance).await
        {
            outcome
                .rollback_failures
                .push(failure(instance, Step::Leave, fault));
        }
        match host.destroy(instance).await {
            Ok(()) => outcome.rolled_back.push(instance.id.clone()),
            Err(fault) => outcome
                .rollback_failures
                .push(failure(instance, Step::Destroy, fault)),
        }
    }
    Err(Error::Aborted(Box::new(Abort {
        step,
        failed,
        fault,
        rolled_back: outcome.rolled_back.clone(),
        rollback_failures: outcome.rollback_failures.clone(),
        outcome: Some(outcome),
    })))
}

pub async fn run_in_place(options: InPlace<'_>) -> Result<InPlaceOutcome, Error> {
    let host = options.host;
    let machines = match options.machines.filter(|machines| !machines.is_empty()) {
        Some(machines) => machines.to_vec(),
        None => host.list().await.map_err(Error::Host)?,
    };
    if machines.is_empty() {
        return Err(Error::InvalidInstances);
    }
    validated_ids(&machines)?;
    let policy = resolve_policy(options.policy, machines.len());
    if (machines.len() > 1 || !policy.soak.is_zero()) && !host.supports_probe() {
        return Err(Error::MissingProbe);
    }
    if policy.rollback == Rollback::Reverse && !host.supports_restore() {
        return Err(Error::MissingRestore);
    }
    let default_clock = TokioClock(Instant::now());
    let clock = options.clock.unwrap_or(&default_clock);
    let mut touched = Vec::new();
    let mut applied = Vec::new();
    for (index, machine) in machines.iter().enumerate() {
        if cancelled(options.observer).await {
            return abort_in_place(host, &touched, policy.rollback, Step::Cancelled, None, None)
                .await;
        }
        let failed = Some(machine.id.clone());
        if machines.len() > 1 {
            let mut others = 0;
            for other in machines.iter().filter(|other| other.id != machine.id) {
                if matches!(
                    timeout(policy.readiness, host.is_serving(other)).await,
                    Ok(Ok(true))
                ) {
                    others += 1;
                }
            }
            if others < policy.min_healthy.min(machines.len() - 1) {
                return abort_in_place(
                    host,
                    &touched,
                    policy.rollback,
                    Step::Capacity,
                    failed,
                    None,
                )
                .await;
            }
        }

        touched.push(machine.clone());
        if let Err(fault) = host.replace(machine).await {
            return abort_in_place(
                host,
                &touched,
                policy.rollback,
                Step::Replace,
                failed,
                Some(fault),
            )
            .await;
        }
        if !soak(clock, policy, || host.is_serving(machine)).await {
            return abort_in_place(
                host,
                &touched,
                policy.rollback,
                Step::Ready,
                failed,
                Some(Fault::TimedOut),
            )
            .await;
        }
        applied.push(machine.id.clone());
        report(
            options.observer,
            "An in-place replacement finished serving.",
        )
        .await;
        if options.between_ms > 0 && index + 1 < machines.len() {
            clock.sleep(Duration::from_millis(options.between_ms)).await;
        }
    }

    Ok(InPlaceOutcome {
        applied,
        instances: machines,
    })
}

async fn abort_in_place(
    host: &dyn InPlaceInstanceProvider,
    touched: &[Instance],
    rollback: Rollback,
    step: Step,
    failed: Option<String>,
    fault: Option<Fault>,
) -> Result<InPlaceOutcome, Error> {
    let mut abort = Abort {
        step,
        failed,
        fault,
        rolled_back: Vec::new(),
        rollback_failures: Vec::new(),
        outcome: None,
    };
    if rollback == Rollback::Reverse {
        for instance in touched.iter().rev() {
            match host.restore(instance).await {
                Ok(()) => abort.rolled_back.push(instance.id.clone()),
                Err(fault) => abort
                    .rollback_failures
                    .push(failure(instance, Step::Restore, fault)),
            }
        }
    }
    Err(Error::Aborted(Box::new(abort)))
}

async fn soak<F>(clock: &dyn Clock, policy: ResolvedPolicy, probe: impl Fn() -> F) -> bool
where
    F: Future<Output = Result<bool, Fault>>,
{
    if policy.soak.is_zero() {
        return true;
    }
    let start = clock.elapsed();
    let deadline = start.saturating_add(policy.soak_grace);
    let mut healthy_since = None;
    loop {
        let probe_budget = deadline
            .saturating_sub(clock.elapsed())
            .min(policy.soak_probe)
            .max(Duration::from_millis(1));
        let serving = matches!(timeout(probe_budget, probe()).await, Ok(Ok(true)));
        let now = clock.elapsed();
        if serving {
            let healthy_start = *healthy_since.get_or_insert(now);
            if now.saturating_sub(healthy_start) >= policy.soak {
                return true;
            }
        } else {
            healthy_since = None;
        }
        if now >= deadline {
            return false;
        }
        let step = policy
            .soak_probe
            .min(deadline.saturating_sub(now))
            .max(Duration::from_millis(1));
        clock.sleep(step).await;
    }
}

fn validated_ids(instances: &[Instance]) -> Result<HashSet<String>, Error> {
    let mut ids = HashSet::new();
    if instances
        .iter()
        .any(|instance| instance.id.is_empty() || !ids.insert(instance.id.clone()))
    {
        return Err(Error::InvalidInstances);
    }
    Ok(ids)
}

fn failure(instance: &Instance, step: Step, fault: Fault) -> Failure {
    Failure {
        instance: instance.clone(),
        step,
        fault,
    }
}

async fn cancelled(observer: Option<&dyn Observer>) -> bool {
    match observer {
        Some(observer) => observer.is_cancelled().await,
        None => false,
    }
}

async fn report(observer: Option<&dyn Observer>, message: &str) {
    if let Some(observer) = observer {
        observer.progress(message).await;
    }
}

struct TokioClock(Instant);

#[async_trait]
impl Clock for TokioClock {
    fn elapsed(&self) -> Duration {
        self.0.elapsed()
    }

    async fn sleep(&self, duration: Duration) {
        sleep(duration).await;
    }
}
