use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{Router, extract::State, http::StatusCode, routing::get};
use molecule_api::deploy_rollout::{Fault, Instance, InstanceProvider, Policy, Rollout};
use molecule_api_deploy_rollout_default::run_grow_then_shrink;
use molecule_api_deploy_rollout_sandbox::{
    Config, DEFAULT_DRAIN_GRACE, DEFAULT_PROBE_TIMEOUT, DEFAULT_READINESS_POLL,
    DEFAULT_READINESS_TIMEOUT, DrainCommand, Lifecycle, Readiness, SandboxRollout,
    probe_sandbox_readiness, sigterm_node_processes_command,
};
use tokio::net::TcpListener;
use url::{Origin, Url};

struct Host {
    origin: Url,
    foreign: bool,
    calls: Mutex<Vec<String>>,
}

impl Host {
    fn instance(&self, id: &str) -> Instance {
        let upstream = if self.foreign {
            "https://unrelated.example.test/"
        } else {
            self.origin.as_str()
        };
        Instance {
            id: id.into(),
            upstream_url: Some(upstream.into()),
        }
    }

    fn seen(&self, action: &str, instance: &Instance) {
        self.calls
            .lock()
            .unwrap()
            .push(format!("{action} {}", instance.id));
    }
}

#[async_trait]
impl Lifecycle for Host {
    fn name(&self) -> &str {
        "rust-fixture"
    }

    fn allows_upstream(&self, url: &Url) -> bool {
        self.origin.origin() == url.origin()
    }

    async fn launch(&self, index: usize) -> Result<Instance, Fault> {
        let instance = self.instance(&format!("rust-copy-{index}"));
        self.seen("launch", &instance);
        Ok(instance)
    }

    async fn join(&self, instance: &Instance) -> Result<(), Fault> {
        self.seen("join", instance);
        Ok(())
    }

    async fn leave(&self, instance: &Instance) -> Result<(), Fault> {
        self.seen("leave", instance);
        Ok(())
    }

    async fn drain(&self, instance: &Instance, _budget: Duration) -> Result<(), Fault> {
        self.seen("drain", instance);
        Ok(())
    }

    async fn destroy(&self, instance: &Instance) -> Result<(), Fault> {
        self.seen("destroy", instance);
        Ok(())
    }
}

#[derive(Default)]
struct Probes {
    ready: AtomicUsize,
    fallback: AtomicUsize,
}

#[tokio::test]
async fn sandbox_rollout_checks_http_readiness_before_joining_and_draining_old_copies() {
    let (origin, probes) = service(StatusCode::NOT_FOUND).await;
    let host = Arc::new(Host {
        origin,
        foreign: false,
        calls: Mutex::new(Vec::new()),
    });
    let adapter = SandboxRollout::new(
        host.clone(),
        Config {
            readiness_poll: Duration::from_millis(2),
            ..Config::default()
        },
    )
    .unwrap();
    assert_eq!(adapter.name(), Some("sandbox:rust-fixture"));
    let current = [host.instance("rust-old-1"), host.instance("rust-old-2")];
    let outcome = run_grow_then_shrink(Rollout {
        host: &adapter,
        current: &current,
        policy: Policy {
            resume: Some(false),
            ..Policy::default()
        },
        observer: None,
        clock: None,
        primary_serving: true,
    })
    .await
    .unwrap();
    assert_eq!(outcome.retired, current);
    assert_eq!(probes.ready.load(Ordering::SeqCst), 1);
    assert_eq!(probes.fallback.load(Ordering::SeqCst), 1);
    assert_eq!(
        host.calls.lock().unwrap().as_slice(),
        [
            "launch rust-copy-0",
            "join rust-copy-0",
            "leave rust-old-1",
            "drain rust-old-1",
            "destroy rust-old-1",
            "leave rust-old-2",
            "drain rust-old-2",
            "destroy rust-old-2",
        ]
    );
}

#[tokio::test]
async fn sandbox_rollout_refuses_unowned_origins_and_does_not_fallback_on_an_unhealthy_instance() {
    let (origin, probes) = service(StatusCode::SERVICE_UNAVAILABLE).await;
    let trusted = Arc::new(Host {
        origin: origin.clone(),
        foreign: false,
        calls: Mutex::new(Vec::new()),
    });
    let config = Config {
        readiness_poll: Duration::from_millis(2),
        ..Config::default()
    };
    let adapter = SandboxRollout::new(trusted.clone(), config).unwrap();
    let target = trusted.instance("rust-old");
    assert!(!adapter.is_serving(&target).await.unwrap());
    assert!(
        !adapter
            .wait_ready(&target, Duration::from_millis(20))
            .await
            .unwrap()
    );
    assert!(probes.ready.load(Ordering::SeqCst) >= 2);
    assert_eq!(probes.fallback.load(Ordering::SeqCst), 0);

    let foreign = Arc::new(Host {
        origin,
        foreign: true,
        calls: Mutex::new(Vec::new()),
    });
    let adapter = SandboxRollout::new(foreign.clone(), config).unwrap();
    assert_eq!(adapter.create(0).await, Err(Fault::Rejected(403)));
    assert_eq!(
        foreign.calls.lock().unwrap().as_slice(),
        ["launch rust-copy-0", "destroy rust-copy-0"]
    );
}

struct ExecHost {
    origin: Url,
    exit_code: i32,
    exec_calls: Mutex<Vec<(String, Duration)>>,
    listed: Vec<Instance>,
}

#[async_trait]
impl Lifecycle for ExecHost {
    fn name(&self) -> &str {
        "exec-fixture"
    }

    fn allows_upstream(&self, url: &Url) -> bool {
        self.origin.origin() == url.origin()
    }

    async fn list(&self) -> Result<Vec<Instance>, Fault> {
        Ok(self.listed.clone())
    }

    async fn launch(&self, index: usize) -> Result<Instance, Fault> {
        Ok(Instance {
            id: format!("exec-{index}"),
            upstream_url: Some(self.origin.as_str().into()),
        })
    }

    async fn exec(
        &self,
        _instance: &Instance,
        command: &str,
        timeout: Duration,
    ) -> Result<i32, Fault> {
        self.exec_calls
            .lock()
            .unwrap()
            .push((command.to_owned(), timeout));
        Ok(self.exit_code)
    }

    async fn destroy(&self, _instance: &Instance) -> Result<(), Fault> {
        Ok(())
    }
}

struct GateReadiness {
    wait_calls: AtomicUsize,
    probe_calls: AtomicUsize,
}

#[async_trait]
impl Readiness for GateReadiness {
    async fn probe(&self, _instance: &Instance) -> Result<bool, Fault> {
        self.probe_calls.fetch_add(1, Ordering::SeqCst);
        Ok(true)
    }

    async fn wait_ready(&self, _instance: &Instance, _budget: Duration) -> Result<bool, Fault> {
        self.wait_calls.fetch_add(1, Ordering::SeqCst);
        Ok(true)
    }
}

#[tokio::test]
async fn sandbox_rollout_supports_sigterm_drain_custom_commands_readiness_gate_and_list() {
    assert_eq!(DEFAULT_READINESS_TIMEOUT, Duration::from_secs(120));
    assert_eq!(DEFAULT_READINESS_POLL, Duration::from_secs(2));
    assert_eq!(DEFAULT_PROBE_TIMEOUT, Duration::from_secs(5));
    assert_eq!(DEFAULT_DRAIN_GRACE, Duration::from_secs(15));

    let cmd = sigterm_node_processes_command(Duration::from_millis(25_000));
    assert!(cmd.contains("kill -TERM"));
    assert!(cmd.contains("$(date +%s) + 25"));
    assert!(sigterm_node_processes_command(Duration::from_millis(10)).contains("$(date +%s) + 1"));

    let (origin, _) = service(StatusCode::NOT_FOUND).await;
    assert!(probe_sandbox_readiness(&origin, Duration::from_secs(2)).await);

    let listed = vec![Instance {
        id: "existing-1".into(),
        upstream_url: Some(origin.as_str().into()),
    }];
    let host = Arc::new(ExecHost {
        origin: origin.clone(),
        exit_code: 0,
        exec_calls: Mutex::new(Vec::new()),
        listed: listed.clone(),
    });
    let gate = Arc::new(GateReadiness {
        wait_calls: AtomicUsize::new(0),
        probe_calls: AtomicUsize::new(0),
    });
    let adapter = SandboxRollout::new(host.clone(), Config::default())
        .unwrap()
        .with_readiness(gate.clone());
    assert_eq!(adapter.list().await.unwrap(), listed);
    let inst = adapter.create(0).await.unwrap();
    assert!(
        adapter
            .wait_ready(&inst, Duration::from_secs(1))
            .await
            .unwrap()
    );
    assert_eq!(gate.wait_calls.load(Ordering::SeqCst), 1);
    assert!(adapter.is_serving(&inst).await.unwrap());
    assert_eq!(gate.probe_calls.load(Ordering::SeqCst), 1);

    // Default drain uses sigterm_node_processes_command with budget + 15s grace
    adapter.drain(&inst, Duration::from_secs(25)).await.unwrap();
    {
        let calls = host.exec_calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, cmd);
        assert_eq!(calls[0].1, Duration::from_secs(40));
    }

    // Custom dynamic drain command
    let custom = SandboxRollout::new(host.clone(), Config::default())
        .unwrap()
        .with_drain_command(DrainCommand::Dynamic(Arc::new(|d| {
            format!("kill -TERM 1; sleep {}", d.as_secs())
        })));
    custom.drain(&inst, Duration::from_secs(1)).await.unwrap();
    {
        let calls = host.exec_calls.lock().unwrap();
        assert_eq!(calls[1].0, "kill -TERM 1; sleep 1");
        assert_eq!(calls[1].1, Duration::from_secs(16));
    }

    // Zero budget skips drain
    custom.drain(&inst, Duration::ZERO).await.unwrap();
    assert_eq!(host.exec_calls.lock().unwrap().len(), 2);

    // Non-zero exit code reports failure
    let failing = Arc::new(ExecHost {
        origin,
        exit_code: 2,
        exec_calls: Mutex::new(Vec::new()),
        listed: Vec::new(),
    });
    let failing_adapter = SandboxRollout::new(failing, Config::default()).unwrap();
    assert_eq!(
        failing_adapter
            .drain(&inst, Duration::from_secs(1))
            .await
            .unwrap_err(),
        Fault::Unavailable
    );
}

async fn service(ready: StatusCode) -> (Url, Arc<Probes>) {
    let probes = Arc::new(Probes::default());
    let app = Router::new()
        .route(
            "/rust-app/health/ready",
            get(move |State(probes): State<Arc<Probes>>| async move {
                probes.ready.fetch_add(1, Ordering::SeqCst);
                ready
            }),
        )
        .route(
            "/rust-app/health",
            get(|State(probes): State<Arc<Probes>>| async move {
                probes.fallback.fetch_add(1, Ordering::SeqCst);
                StatusCode::OK
            }),
        )
        .with_state(probes.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = Url::parse(&format!(
        "http://{}/rust-app/",
        listener.local_addr().unwrap()
    ))
    .unwrap();
    assert!(matches!(origin.origin(), Origin::Tuple(..)));
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (origin, probes)
}
