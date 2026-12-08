use std::{
    collections::VecDeque,
    num::NonZeroUsize,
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
        ABORTED_ERROR_KEY, Clock, Error, Fault, InPlace, InPlaceInstanceProvider, Instance,
        InstanceProvider, Policy, Rollback, Rollout, Status, Step, get_provider, has_provider,
        run_in_place_rollout, run_rollout, set_provider,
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
    assert!(get_provider(&registry).is_err());
    let host = Host::default();
    assert!(matches!(
        run_rollout(&registry, rollout(&host, &[])).await,
        Err(Error::Missing(_))
    ));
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
