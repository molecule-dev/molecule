use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::deploy_rollout::{Fault, InPlaceInstanceProvider, Instance, InstanceProvider};
use molecule_api_deploy_rollout_fly::{
    FlyInPlace, FlyInstances, InPlaceHooks, InstanceHooks, Machine, Machines, Runner, TargetError,
    assert_homogeneous_fly_machines, parse_fly_duration_ms, parse_fly_machine_list,
};
use serde_json::{Value, json};

const FIRST: &str = "1234567890abcd";
const SECOND: &str = "1234567890abce";
const APP: &str = "rust-rollout-fixture";

fn machine(id: &str, state: &str) -> Value {
    json!({
        "id": id,
        "state": state,
        "image_ref": "registry.fly.io/rust-rollout-fixture:v1",
        "version": format!("rust-config-{id}"),
    })
}

#[test]
fn parses_fly_image_shapes_and_version_grace_and_rejects_unsafe_targets() {
    let listing = json!([
        {
            "id": FIRST,
            "state": "started",
            "config": {
                "image": {"registry":"registry.fly.io","repository":"fixture","digest":"sha256:d"},
                "services": [{"checks":[{"grace_period":"500ms"}, {"grace_period":"2m1s"}]}]
            },
            "instance_id": "rust-current",
            "version": "rust-old",
        },
        {
            "id": SECOND,
            "state": "started",
            "config": {"image":{"registry":"registry.fly.io","repository":"fixture"}},
            "image_ref": "registry.fly.io/fixture@sha256:d",
            "version": "rust-second"
        },
    ]);
    let mut parsed = parse_fly_machine_list(&serde_json::to_vec(&listing).unwrap()).unwrap();
    assert_eq!(parsed[0].grace_period_ms, 121_000);
    assert_eq!(parsed[1].grace_period_ms, 0);
    assert_eq!(parse_fly_duration_ms(&json!("1h30m500ms")), 5_400_500);
    assert_eq!(parse_fly_duration_ms(&json!(30)), 0);
    let target = assert_homogeneous_fly_machines(&parsed).unwrap();
    assert_eq!(target.ids, [FIRST, SECOND]);
    assert_eq!(target.image_ref, "registry.fly.io/fixture@sha256:d");
    assert_eq!(target.machine_versions[FIRST], "rust-current");
    assert_eq!(target.machine_versions[SECOND], "rust-second");

    parsed[1].state = "stopped".into();
    assert_eq!(
        assert_homogeneous_fly_machines(&parsed),
        Err(TargetError::Stopped(SECOND.into()))
    );
    parsed[1].state = "started".into();
    parsed[1].image_ref = None;
    assert_eq!(
        assert_homogeneous_fly_machines(&parsed),
        Err(TargetError::MissingImage(SECOND.into()))
    );
    parsed[1].image_ref = Some("registry.fly.io/fixture:other".into());
    assert_eq!(
        assert_homogeneous_fly_machines(&parsed),
        Err(TargetError::MixedBuilds)
    );
    parsed[1].image_ref = parsed[0].image_ref.clone();
    parsed[1].version = None;
    assert_eq!(
        assert_homogeneous_fly_machines(&parsed),
        Err(TargetError::MissingVersion(SECOND.into()))
    );
    parsed[1].instance.id = "-flag".into();
    assert_eq!(
        assert_homogeneous_fly_machines(&parsed),
        Err(TargetError::InvalidId("-flag".into()))
    );
    assert_eq!(
        assert_homogeneous_fly_machines(&[]),
        Err(TargetError::Empty)
    );
    assert!(parse_fly_machine_list(b"{}").is_err());
    assert!(parse_fly_machine_list(b"bad data").is_err());
}

type Exchange = (Vec<&'static str>, Result<Vec<u8>, Fault>);

struct Script(Mutex<VecDeque<Exchange>>);

impl Script {
    fn new(exchanges: impl IntoIterator<Item = Exchange>) -> Arc<Self> {
        Arc::new(Self(Mutex::new(exchanges.into_iter().collect())))
    }

    fn assert_done(&self) {
        assert!(self.0.lock().unwrap().is_empty());
    }
}

#[async_trait]
impl Runner for Script {
    async fn run(&self, args: &[&str]) -> Result<Vec<u8>, Fault> {
        let (expected, reply) = self
            .0
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected flyctl command");
        assert_eq!(args, expected);
        reply
    }
}

fn command(name: &'static str, flags: &[&'static str]) -> Exchange {
    let mut args = vec!["machine", name, FIRST, "--app", APP];
    args.extend_from_slice(flags);
    (args, Ok(Vec::new()))
}

fn list(machines: Vec<Value>) -> Exchange {
    (
        vec!["machine", "list", "--app", APP, "--json"],
        Ok(serde_json::to_vec(&machines).unwrap()),
    )
}

#[tokio::test]
async fn restarts_parked_machines_and_reports_timeout_or_rejected_identifiers() {
    let runner = Script::new([
        command("restart", &[]),
        list(vec![machine(FIRST, "suspended")]),
        command("start", &[]),
        list(vec![machine(FIRST, "starting")]),
        list(vec![machine(FIRST, "started")]),
        command("restart", &[]),
        list(vec![machine(FIRST, "starting")]),
    ]);
    let api = Machines::new(APP, runner.clone()).unwrap();
    assert!(
        api.restart(FIRST, Duration::from_millis(2), Duration::from_millis(1))
            .await
            .unwrap()
    );
    assert!(
        !api.restart(FIRST, Duration::ZERO, Duration::ZERO)
            .await
            .unwrap()
    );
    assert_eq!(
        api.restart("--another-app", Duration::ZERO, Duration::ZERO)
            .await,
        Err(Fault::Rejected(400))
    );
    assert!(matches!(
        Machines::new("--other", runner.clone()),
        Err(Fault::Rejected(400))
    ));
    runner.assert_done();
}

#[derive(Default)]
struct Hooks(Mutex<Vec<&'static str>>);

#[async_trait]
impl InPlaceHooks for Hooks {
    async fn is_serving(&self, id: &str) -> Result<bool, Fault> {
        assert_eq!(id, FIRST);
        Ok(true)
    }

    async fn replace(&self, id: &str) -> Result<bool, Fault> {
        assert_eq!(id, FIRST);
        self.0.lock().unwrap().push("replace");
        Ok(true)
    }

    async fn restore(&self, id: &str) -> Result<(), Fault> {
        assert_eq!(id, FIRST);
        self.0.lock().unwrap().push("restore");
        Ok(())
    }
}

#[async_trait]
impl InstanceHooks for Hooks {
    async fn launch(&self, index: usize) -> Result<Machine, Fault> {
        assert_eq!(index, 2);
        self.0.lock().unwrap().push("launch");
        let json = serde_json::to_vec(&vec![machine(FIRST, "started")]).unwrap();
        Ok(parse_fly_machine_list(&json).unwrap().remove(0))
    }

    async fn is_serving(&self, instance: &Instance) -> Result<bool, Fault> {
        Ok(instance.id == FIRST)
    }

    async fn join(&self, instance: &Instance) -> Result<(), Fault> {
        assert_eq!(instance.id, FIRST);
        self.0.lock().unwrap().push("join");
        Ok(())
    }

    async fn leave(&self, instance: &Instance) -> Result<(), Fault> {
        assert_eq!(instance.id, FIRST);
        self.0.lock().unwrap().push("leave");
        Ok(())
    }
}

#[tokio::test]
async fn both_rollout_topologies_use_readiness_and_lifecycle_hooks_with_fly_argv() {
    let runner = Script::new([
        list(vec![machine(FIRST, "started")]),
        list(vec![machine(FIRST, "started")]),
        command("stop", &[]),
        list(Vec::new()),
        command("destroy", &["--force"]),
    ]);
    let api = Machines::new(APP, runner.clone()).unwrap();
    let hooks = Arc::new(Hooks::default());
    let inplace = FlyInPlace::new(api.clone(), hooks.clone());
    assert_eq!(inplace.name(), Some("fly:rust-rollout-fixture"));
    let instance = inplace.list().await.unwrap().remove(0);
    assert!(inplace.is_serving(&instance).await.unwrap());
    inplace.replace(&instance).await.unwrap();
    inplace.restore(&instance).await.unwrap();

    let grow = FlyInstances::new(api, hooks.clone());
    assert_eq!(grow.name(), inplace.name());
    assert_eq!(grow.list().await.unwrap(), std::slice::from_ref(&instance));
    assert_eq!(grow.create(2).await.unwrap(), instance);
    assert!(grow.wait_ready(&instance, Duration::ZERO).await.unwrap());
    grow.join(&instance).await.unwrap();
    grow.leave(&instance).await.unwrap();
    grow.drain(&instance, Duration::ZERO).await.unwrap();
    grow.destroy(&instance).await.unwrap();
    runner.assert_done();
    assert_eq!(
        *hooks.0.lock().unwrap(),
        ["replace", "restore", "launch", "join", "leave"]
    );
}

#[cfg(unix)]
#[tokio::test]
async fn local_flyctl_runner_invokes_an_exec_without_a_shell() {
    use molecule_api_deploy_rollout_fly::Flyctl;
    use std::path::PathBuf;

    let binary = PathBuf::from("/bin/echo");
    let runner = Flyctl::new(binary, None).unwrap();
    let result = runner
        .run(&["machine", "list", "--app", APP, "--json"])
        .await
        .unwrap();
    assert_eq!(result, b"machine list --app rust-rollout-fixture --json\n");
    assert!(matches!(
        Flyctl::new(PathBuf::from("flyctl"), None),
        Err(Fault::Unavailable)
    ));
}

#[test]
fn rejects_partial_durations_empty_instance_id_falls_back_and_orders_homogeneity_errors() {
    assert_eq!(parse_fly_duration_ms(&json!(" 5s ")), 0);
    assert_eq!(parse_fly_duration_ms(&json!("5s junk")), 0);
    assert_eq!(parse_fly_duration_ms(&json!("bad 10m")), 0);
    assert_eq!(parse_fly_duration_ms(&json!("-5s")), 0);
    assert_eq!(parse_fly_duration_ms(&json!("")), 0);
    assert_eq!(parse_fly_duration_ms(&json!("500ms")), 500);
    assert_eq!(parse_fly_duration_ms(&json!("1m0s")), 60_000);

    let listing = json!([
        {
            "id": FIRST,
            "state": "started",
            "config": { "image": "registry.fly.io/app:v1" },
            "instance_id": "",
            "version": "v-fallback"
        },
        {
            "id": SECOND,
            "state": "started",
            "config": { "image": "registry.fly.io/app:v2" },
            "instance_id": 42,
            "version": ""
        }
    ]);
    let parsed = parse_fly_machine_list(&serde_json::to_vec(&listing).unwrap()).unwrap();
    assert_eq!(parsed[0].version.as_deref(), Some("v-fallback"));
    assert_eq!(parsed[1].version, None);
    // MissingVersion on SECOND must be reported before MixedBuilds across FIRST and SECOND.
    assert_eq!(
        assert_homogeneous_fly_machines(&parsed),
        Err(TargetError::MissingVersion(SECOND.into()))
    );

    let dup = vec![
        parsed[0].clone(),
        Machine {
            image_ref: None,
            ..parsed[0].clone()
        },
    ];
    assert_eq!(
        assert_homogeneous_fly_machines(&dup),
        Err(TargetError::DuplicateId(FIRST.into()))
    );
}

#[tokio::test]
async fn restart_starts_parked_machine_once_and_honors_budget_shorter_than_poll() {
    let runner = Script::new([
        command("restart", &[]),
        list(vec![machine(FIRST, "stopped")]),
        command("start", &[]),
        list(vec![machine(FIRST, "stopped")]),
        list(vec![machine(FIRST, "started")]),
    ]);
    let api = Machines::new(APP, runner.clone()).unwrap();
    assert!(
        api.restart(FIRST, Duration::from_millis(10), Duration::from_millis(5))
            .await
            .unwrap()
    );
    runner.assert_done();

    let short_runner = Script::new([
        command("restart", &[]),
        list(vec![machine(FIRST, "starting")]),
        list(vec![machine(FIRST, "started")]),
    ]);
    let short_api = Machines::new(APP, short_runner.clone()).unwrap();
    assert!(
        short_api
            .restart(FIRST, Duration::from_millis(5), Duration::from_secs(5))
            .await
            .unwrap()
    );
    short_runner.assert_done();
}

struct DefaultInPlaceHooks;

#[async_trait]
impl InPlaceHooks for DefaultInPlaceHooks {
    async fn is_serving(&self, _machine_id: &str) -> Result<bool, Fault> {
        Ok(true)
    }
}

struct SlowOrBadHooks {
    bad_id: bool,
    delay: Duration,
}

#[async_trait]
impl InstanceHooks for SlowOrBadHooks {
    async fn launch(&self, _index: usize) -> Result<Machine, Fault> {
        Ok(Machine {
            instance: Instance {
                id: if self.bad_id {
                    "not-a-valid-id".into()
                } else {
                    FIRST.into()
                },
                upstream_url: None,
            },
            state: "started".into(),
            image_ref: Some("registry.fly.io/app:v1".into()),
            version: Some("v1".into()),
            grace_period_ms: 0,
        })
    }

    async fn is_serving(&self, _machine: &Instance) -> Result<bool, Fault> {
        tokio::time::sleep(self.delay).await;
        Ok(true)
    }
}

#[tokio::test]
async fn inplace_default_restart_and_instance_create_validation_and_wait_ready_timeout() {
    let runner = Script::new([
        command("restart", &[]),
        list(vec![machine(FIRST, "starting")]),
    ]);
    let api = Machines::new(APP, runner.clone()).unwrap();
    let inplace = FlyInPlace::new(api, Arc::new(DefaultInPlaceHooks))
        .with_restart_wait(Duration::ZERO, Duration::from_millis(1));
    let instance = Instance {
        id: FIRST.into(),
        upstream_url: None,
    };
    assert_eq!(inplace.replace(&instance).await, Err(Fault::TimedOut));
    assert_eq!(inplace.restore(&instance).await, Err(Fault::Unsupported));
    runner.assert_done();

    let bad_runner = Script::new([]);
    let bad_grow = FlyInstances::new(
        Machines::new(APP, bad_runner.clone()).unwrap(),
        Arc::new(SlowOrBadHooks {
            bad_id: true,
            delay: Duration::ZERO,
        }),
    );
    assert_eq!(bad_grow.create(0).await, Err(Fault::Rejected(400)));
    bad_runner.assert_done();

    let slow_runner = Script::new([
        command("stop", &[]),
        list(vec![machine(FIRST, "stopping")]),
        list(vec![machine(FIRST, "stopped")]),
    ]);
    let slow_grow = FlyInstances::new(
        Machines::new(APP, slow_runner.clone()).unwrap(),
        Arc::new(SlowOrBadHooks {
            bad_id: false,
            delay: Duration::from_millis(80),
        }),
    )
    .with_stop_budget(Duration::from_millis(5));
    let created = slow_grow.create(0).await.unwrap();
    assert!(
        !slow_grow
            .wait_ready(&created, Duration::from_millis(10))
            .await
            .unwrap()
    );
    slow_grow
        .drain(&created, Duration::from_secs(5))
        .await
        .unwrap();
    slow_runner.assert_done();
}
