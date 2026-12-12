use std::{
    collections::VecDeque,
    future::Future,
    num::NonZeroUsize,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::{
    bond::Registry,
    deploy_rollout::{
        ABORTED_ERROR_KEY, Clock, Error, Fault, InPlace, InPlaceCallbacks, InPlaceInstanceProvider,
        InPlaceOperations, Instance, InstanceProvider, Policy, Rollback, Rollout, Status, Step,
        get_provider, has_provider, run_in_place_rollout, run_rollout, set_provider,
    },
};
use molecule_api_deploy_rollout_default::{DefaultRollout, resolve_policy};

#[derive(Default)]
struct Host {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    observations: Vec<String>,
    listed: Vec<Instance>,
    probes: VecDeque<bool>,
    fail: Option<(Step, String)>,
}

impl Host {
    fn operation(&self, step: Step, instance: &Instance) -> Result<(), Fault> {
        let mut state = self.state.lock().unwrap();
        state.observations.push(format!("{step:?} {}", instance.id));
        if state
            .fail
            .as_ref()
            .is_some_and(|(failure, id)| *failure == step && id == &instance.id)
        {
            Err(Fault::Rejected(503))
        } else {
            Ok(())
        }
    }

    fn observations(&self) -> Vec<String> {
        self.state.lock().unwrap().observations.clone()
    }
}

#[async_trait]
impl InstanceProvider for Host {
    async fn list(&self) -> Result<Vec<Instance>, Fault> {
        Ok(self.state.lock().unwrap().listed.clone())
    }

    async fn create(&self, index: usize) -> Result<Instance, Fault> {
        let instance = instance(&format!("rust-new-{index}"));
        self.operation(Step::Create, &instance)?;
        Ok(instance)
    }

    async fn wait_ready(&self, instance: &Instance, _budget: Duration) -> Result<bool, Fault> {
        self.operation(Step::Ready, instance)?;
        Ok(true)
    }

    async fn is_serving(&self, instance: &Instance) -> Result<bool, Fault> {
        let mut state = self.state.lock().unwrap();
        state.observations.push(format!("Probe {}", instance.id));
        Ok(state.probes.pop_front().unwrap_or(true))
    }

    async fn join(&self, instance: &Instance) -> Result<(), Fault> {
        self.operation(Step::Join, instance)
    }

    async fn leave(&self, instance: &Instance) -> Result<(), Fault> {
        self.operation(Step::Leave, instance)
    }

    async fn drain(&self, instance: &Instance, _budget: Duration) -> Result<(), Fault> {
        self.operation(Step::Drain, instance)
    }

    async fn destroy(&self, instance: &Instance) -> Result<(), Fault> {
        self.operation(Step::Destroy, instance)
    }
}

#[async_trait]
impl InPlaceInstanceProvider for Host {
    async fn list(&self) -> Result<Vec<Instance>, Fault> {
        InstanceProvider::list(self).await
    }

    async fn is_serving(&self, instance: &Instance) -> Result<bool, Fault> {
        InstanceProvider::is_serving(self, instance).await
    }

    async fn replace(&self, instance: &Instance) -> Result<(), Fault> {
        self.operation(Step::Replace, instance)
    }

    async fn restore(&self, instance: &Instance) -> Result<(), Fault> {
        self.operation(Step::Restore, instance)
    }
}

#[derive(Default)]
struct VirtualClock(AtomicU64);

#[async_trait]
impl Clock for VirtualClock {
    fn elapsed(&self) -> Duration {
        Duration::from_millis(self.0.load(Ordering::SeqCst))
    }

    async fn sleep(&self, duration: Duration) {
        self.0.fetch_add(
            u64::try_from(duration.as_millis()).unwrap(),
            Ordering::SeqCst,
        );
    }
}

fn instance(id: &str) -> Instance {
    Instance {
        id: id.into(),
        upstream_url: None,
    }
}

fn rollout<'a>(host: &'a Host, current: &'a [Instance]) -> Rollout<'a> {
    Rollout {
        host,
        current,
        policy: Policy {
            resume: Some(false),
            ..Policy::default()
        },
        observer: None,
        clock: None,
        primary_serving: true,
    }
}

#[tokio::test]
async fn deploy_rollout_bond_runs_both_topologies_and_is_application_scoped() {
    let registry = Registry::default();
    let independent = Registry::default();
    assert!(!has_provider(&registry));
    assert!(matches!(get_provider(&registry), Err(Error::Missing(_))));
    let host = Host::default();
    let missing = run_rollout(&registry, rollout(&host, &[]))
        .await
        .unwrap_err();
    assert!(matches!(missing, Error::Missing(_)));
    assert_eq!(
        missing.to_string(),
        "No deploy-rollout provider set. Bond one (e.g. @molecule/api-deploy-rollout-default) at startup."
    );
    set_provider(&registry, Arc::new(DefaultRollout));
    assert!(has_provider(&registry));
    assert!(!has_provider(&independent));
    assert_eq!(get_provider(&registry).unwrap().name(), "default");
    let old = [instance("rust-old-1"), instance("rust-old-2")];
    let grown = run_rollout(&registry, rollout(&host, &old)).await.unwrap();
    assert_eq!(grown.retired, old);
    assert_eq!(grown.status, Status::Completed);
    assert_eq!(grown.upstreams, [instance("rust-new-0")]);
    let in_place = run_in_place_rollout(
        &registry,
        InPlace {
            host: &host,
            machines: Some(&old),
            policy: Policy::default(),
            observer: None,
            clock: None,
            between_ms: 0,
        },
    )
    .await
    .unwrap();
    assert_eq!(in_place.applied, ["rust-old-1", "rust-old-2"]);
}

fn apply_callback(
    instance: &Instance,
) -> Pin<Box<dyn Future<Output = Result<(), Fault>> + Send + '_>> {
    Box::pin(async move {
        if instance.id == "rust-callback-failure" {
            return Err(Fault::Rejected(409));
        }
        Ok(())
    })
}

fn restore_callback(_: &Instance) -> Pin<Box<dyn Future<Output = Result<(), Fault>> + Send + '_>> {
    Box::pin(async { Ok(()) })
}

fn probe_callback(id: &str) -> Pin<Box<dyn Future<Output = Result<bool, Fault>> + Send + '_>> {
    Box::pin(async move { Ok(id.starts_with("rust-callback-")) })
}

#[tokio::test]
async fn in_place_callback_rollouts_require_probes_and_restore_before_any_replacement() {
    let registry = Registry::default();
    set_provider(&registry, Arc::new(DefaultRollout));
    let machines = [
        instance("rust-callback-first"),
        instance("rust-callback-failure"),
    ];
    let options = |host, policy| InPlace {
        host,
        machines: Some(&machines),
        policy,
        observer: None,
        clock: None,
        between_ms: 0,
    };
    let callbacks = InPlaceCallbacks {
        operations: InPlaceOperations::Callback(&apply_callback),
        rollback: None,
        probe_serving: None,
    };
    assert!(matches!(
        run_in_place_rollout(&registry, options(&callbacks, Policy::default())).await,
        Err(Error::MissingProbe)
    ));
    let with_probe = InPlaceCallbacks {
        probe_serving: Some(&probe_callback),
        ..callbacks
    };
    assert!(matches!(
        run_in_place_rollout(&registry, options(&with_probe, Policy::default())).await,
        Err(Error::MissingRestore)
    ));

    let reversible = InPlaceCallbacks {
        rollback: Some(&restore_callback),
        ..with_probe
    };
    let failure = run_in_place_rollout(&registry, options(&reversible, Policy::default()))
        .await
        .unwrap_err();
    let Error::Aborted(failure) = failure else {
        panic!("expected an in-place abort");
    };
    assert_eq!(failure.step, Step::Replace);
    assert_eq!(failure.fault, Some(Fault::Rejected(409)));
    assert_eq!(
        failure.rolled_back,
        ["rust-callback-failure", "rust-callback-first"]
    );
    assert!(failure.rollback_failures.is_empty());
}

#[tokio::test]
async fn in_place_host_callbacks_keep_unoverridden_operations_and_host_inventory() {
    let registry = Registry::default();
    set_provider(&registry, Arc::new(DefaultRollout));
    let machines = [
        instance("rust-callback-first"),
        instance("rust-callback-second"),
    ];
    let host = Host {
        state: Mutex::new(State {
            listed: machines.to_vec(),
            ..State::default()
        }),
    };
    let options = |host| InPlace {
        host,
        machines: None,
        policy: Policy::default(),
        observer: None,
        clock: None,
        between_ms: 0,
    };
    let overrides = InPlaceCallbacks {
        operations: InPlaceOperations::Host {
            provider: &host,
            apply: None,
        },
        rollback: Some(&restore_callback),
        probe_serving: Some(&probe_callback),
    };
    let outcome = run_in_place_rollout(&registry, options(&overrides))
        .await
        .unwrap();
    assert_eq!(outcome.instances, machines);
    assert_eq!(
        outcome.applied,
        ["rust-callback-first", "rust-callback-second"]
    );
    assert_eq!(
        host.observations(),
        [
            "Replace rust-callback-first",
            "Replace rust-callback-second"
        ]
    );
}

#[tokio::test]
async fn grow_then_shrink_restarts_a_flapping_soak_and_resumes_a_healthy_target() {
    let registry = Registry::default();
    set_provider(&registry, Arc::new(DefaultRollout));
    let host = Host::default();
    host.state.lock().unwrap().probes = VecDeque::from([true, false, true, true, true]);
    let old = [instance("rust-old-1"), instance("rust-old-2")];
    let clock = VirtualClock::default();
    let mut options = rollout(&host, &old);
    options.clock = Some(&clock);
    options.policy.soak_ms = Some(2);
    options.policy.soak_probe_ms = Some(1);
    options.policy.soak_grace_ms = Some(10);
    let outcome = run_rollout(&registry, options).await.unwrap();
    assert_eq!(outcome.retired, old);
    assert_eq!(clock.elapsed(), Duration::from_millis(4));
    assert_eq!(
        &host.observations()[3..9],
        [
            "Probe rust-new-0",
            "Probe rust-new-0",
            "Probe rust-new-0",
            "Probe rust-new-0",
            "Probe rust-new-0",
            "Leave rust-old-1",
        ]
    );

    let existing = Host::default();
    existing.state.lock().unwrap().listed = vec![instance("rust-primary"), instance("rust-new-0")];
    let mut options = rollout(&existing, &old);
    options.policy.resume = Some(true);
    let resumed = run_rollout(&registry, options).await.unwrap();
    assert!(resumed.created.is_empty() && resumed.retired.is_empty());
    assert_eq!(
        existing.observations(),
        ["Probe rust-primary", "Probe rust-new-0"]
    );
}

#[tokio::test]
async fn rollover_refuses_unsafe_capacity_and_unroutes_a_readiness_failure_in_reverse() {
    let registry = Registry::default();
    set_provider(&registry, Arc::new(DefaultRollout));
    let old = [
        instance("rust-old-1"),
        instance("rust-old-2"),
        instance("rust-old-3"),
    ];
    let capacity = Host::default();
    let mut options = rollout(&capacity, &old);
    options.policy.replicas = NonZeroUsize::new(2);
    options.policy.min_healthy = NonZeroUsize::new(3);
    let error = run_rollout(&registry, options).await.unwrap_err();
    assert_eq!(error.error_key(), ABORTED_ERROR_KEY);
    let Error::Aborted(abort) = error else {
        panic!("expected capacity abort")
    };
    assert_eq!(
        (abort.step, abort.rolled_back),
        (Step::Capacity, vec!["rust-new-0".into()])
    );
    assert!(
        !capacity
            .observations()
            .iter()
            .any(|call| call.contains("rust-old"))
    );
    let host = Host::default();
    host.state.lock().unwrap().fail = Some((Step::Ready, "rust-new-1".into()));
    let Error::Aborted(abort) = run_rollout(&registry, rollout(&host, &old))
        .await
        .unwrap_err()
    else {
        panic!("expected readiness abort")
    };
    assert_eq!(abort.step, Step::Ready);
    assert_eq!(abort.rolled_back, ["rust-new-1", "rust-new-0"]);
    assert_eq!(abort.outcome.unwrap().status, Status::Aborted);
    assert_eq!(
        &host.observations()[5..],
        [
            "Destroy rust-new-1",
            "Leave rust-new-0",
            "Destroy rust-new-0"
        ]
    );
}

#[tokio::test]
async fn in_place_restore_is_reverse_order_and_can_be_explicitly_disabled() {
    let registry = Registry::default();
    set_provider(&registry, Arc::new(DefaultRollout));
    let old = [
        instance("rust-old-1"),
        instance("rust-old-2"),
        instance("rust-old-3"),
    ];
    for rollback in [Rollback::Reverse, Rollback::None] {
        let host = Host::default();
        host.state.lock().unwrap().fail = Some((Step::Replace, "rust-old-2".into()));
        let outcome = run_in_place_rollout(
            &registry,
            InPlace {
                host: &host,
                machines: Some(&old),
                policy: Policy {
                    rollback: Some(rollback),
                    ..Policy::default()
                },
                observer: None,
                clock: None,
                between_ms: 0,
            },
        )
        .await
        .unwrap_err();
        let Error::Aborted(abort) = outcome else {
            panic!("expected replace abort")
        };
        assert_eq!(abort.step, Step::Replace);
        let restored = host
            .observations()
            .into_iter()
            .filter(|call| call.starts_with("Restore"))
            .collect::<Vec<_>>();
        if rollback == Rollback::Reverse {
            assert_eq!(restored, ["Restore rust-old-2", "Restore rust-old-1"]);
            assert_eq!(abort.rolled_back, ["rust-old-2", "rust-old-1"]);
        } else {
            assert!(restored.is_empty() && abort.rolled_back.is_empty());
        }
    }
    let derived = resolve_policy(
        Policy {
            max_unavailable: Some(2),
            ..Policy::default()
        },
        4,
    );
    assert_eq!((derived.replicas, derived.min_healthy), (4, 2));
}

#[tokio::test]
async fn deploy_rollout_leave_failures_still_drain_destroy_and_soak_deadline_probes_final_tick() {
    use molecule_api_deploy_rollout_default::{create_provider, describe_rollout_result};

    let registry = Registry::default();
    set_provider(&registry, Arc::new(create_provider()));

    // 1. Retirement leave failure records Step::Leave AND still drains + destroys
    let retire_host = Host::default();
    retire_host.state.lock().unwrap().fail = Some((Step::Leave, "rust-old-1".into()));
    let old = [instance("rust-old-1"), instance("rust-old-2")];
    let outcome = run_rollout(&registry, rollout(&retire_host, &old))
        .await
        .unwrap();
    assert_eq!(outcome.retired, old);
    assert_eq!(outcome.failures.len(), 1);
    assert_eq!(outcome.failures[0].step, Step::Leave);
    assert!(
        retire_host
            .observations()
            .iter()
            .any(|o| o == "Destroy rust-old-1")
    );

    // 2. Rollback leave failure records rollback_failure AND still destroys the created instance
    let abort_host = Host::default();
    {
        let mut s = abort_host.state.lock().unwrap();
        s.fail = Some((Step::Leave, "rust-new-0".into()));
    }
    // Force capacity abort after rust-new-0 joined
    let mut cap_opts = rollout(&abort_host, &old);
    cap_opts.policy.replicas = NonZeroUsize::new(2);
    cap_opts.policy.min_healthy = NonZeroUsize::new(3);
    let Error::Aborted(abort) = run_rollout(&registry, cap_opts).await.unwrap_err() else {
        panic!("expected capacity abort");
    };
    assert_eq!(abort.rolled_back, vec!["rust-new-0".to_owned()]);
    assert_eq!(abort.rollback_failures.len(), 1);
    assert_eq!(abort.rollback_failures[0].step, Step::Leave);
    assert!(
        abort_host
            .observations()
            .iter()
            .any(|o| o == "Destroy rust-new-0")
    );

    // 3. Soak probe AT exact deadline (soak_ms == soak_grace_ms) completes instead of giving up early
    let exact_host = Host::default();
    let clock = VirtualClock::default();
    let mut soak_opts = rollout(&exact_host, &old);
    soak_opts.clock = Some(&clock);
    soak_opts.policy.soak_ms = Some(2);
    soak_opts.policy.soak_probe_ms = Some(1);
    soak_opts.policy.soak_grace_ms = Some(2);
    let soaked = run_rollout(&registry, soak_opts).await.unwrap();
    assert_eq!(soaked.status, Status::Completed);
    assert_eq!(clock.elapsed(), Duration::from_millis(2));

    // 4. describe_rollout_result parity
    assert_eq!(describe_rollout_result(&soaked, 1), None);
    assert_eq!(
        describe_rollout_result(&soaked, 2).as_deref(),
        Some(
            "Running 2 copies of this app. Replaced 2 old copies one at a time. Each was told to finish its requests first."
        )
    );
    let mut one_retired = soaked.clone();
    one_retired.retired.truncate(1);
    assert_eq!(
        describe_rollout_result(&one_retired, 2).as_deref(),
        Some(
            "Running 2 copies of this app. Replaced 1 old copy one at a time. Each was told to finish its requests first."
        )
    );
}
