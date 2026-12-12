use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::{
    model_hosting::{Currency, EndpointSpec, Error, ExpectedLoad, Provider},
    secrets::SecretValue,
};
use molecule_api_model_hosting_modal::{Cli, Config, Credentials, Modal, Runner, estimate};
use serde_json::json;

#[derive(Default)]
struct Stub(Mutex<Vec<Vec<String>>>);

#[async_trait]
impl Runner for Stub {
    async fn run(&self, args: &[&str]) -> Result<Vec<u8>, Error> {
        self.0
            .lock()
            .unwrap()
            .push(args.iter().map(|value| (*value).into()).collect());
        match args {
            ["app","list","--json"] => Ok(serde_json::to_vec(&json!([
                {"description":"rust-modal-fixture","state":"deployed","created_at":"2026-12-08T00:00:00Z"},
                {"description":"rust-stopped","state":"stopped"},
                {"Description":"separate-app","State":"deployed"},
            ])).unwrap()),
            ["app","stop","rust-modal-fixture"] => Ok(Vec::new()),
            _=>Err(Error::Unavailable),
        }
    }
}

fn credentials() -> Credentials {
    Credentials {
        id: SecretValue::new("rust-id-fixture"),
        secret: SecretValue::new("rust-secret-fixture"),
    }
}

#[tokio::test]
async fn modal_lists_deployed_apps_and_only_stops_within_the_configured_prefix() {
    let stub = Arc::new(Stub::default());
    let modal = Modal::new(
        stub.clone(),
        Config {
            workspace: "rust-workspace".into(),
            environment_suffix: Some("rust-stage".into()),
            stop_prefix: Some("rust-modal-".into()),
            proxy: Some(credentials()),
        },
    )
    .unwrap();
    let endpoints = modal.list().await.unwrap();
    assert_eq!(endpoints.len(), 2);
    assert_eq!(
        endpoints[0].url,
        "https://rust-workspace-rust-stage--rust-modal-fixture.modal.run"
    );
    assert_eq!(
        endpoints[0].created_at.as_deref(),
        Some("2026-12-08T00:00:00Z")
    );
    assert!(modal.capabilities().scale_to_zero);
    assert!(modal.get("rust-stopped").await.unwrap().is_none());
    let headers = modal
        .auth_headers("rust-modal-fixture")
        .await
        .unwrap()
        .into_headers();
    assert!(headers["modal-key"].is_sensitive() && headers["modal-secret"].is_sensitive());
    assert_eq!(modal.remove("separate-app").await, Err(Error::InvalidName));
    modal.remove("rust-modal-fixture").await.unwrap();
    let requests = stub.0.lock().unwrap();
    assert_eq!(requests.len(), 4);
    assert_eq!(requests[3], ["app", "stop", "rust-modal-fixture"]);
}

#[test]
fn modal_prices_the_documented_gpu_cpu_memory_and_region_contract() {
    let mut spec: EndpointSpec = serde_json::from_value(json!({
        "name":"rust-model","image":"rust-fixture:stable","port":8000,"healthPath":"/health",
        "accelerator":{"kind":"cpu"},"region":"us","access":"public",
        "scaling":{"minInstances":1,"maxInstances":1,"idleTimeoutSeconds":60},
    }))
    .unwrap();
    let load = ExpectedLoad {
        requests_per_day: 1000,
        busy_ms_per_request: 300,
    };
    let cpu = estimate(&spec, load).unwrap();
    assert_eq!(cpu.currency, Currency::Usd);
    assert_eq!(cpu.monthly, 78.10);
    assert_eq!(cpu.basis.len(), 3);
    spec.accelerator =
        serde_json::from_value(json!({"kind":"gpu","minVramGb":24,"model":"L4"})).unwrap();
    spec.scaling.min_instances = 0;
    let gpu = estimate(&spec, load).unwrap();
    assert_eq!(gpu.basis[0].item, "GPU L4");
    assert_eq!(gpu.monthly, 2.3);
    spec.accelerator =
        serde_json::from_value(json!({"kind":"gpu","minVramGb":80,"model":"H100"})).unwrap();
    assert_eq!(estimate(&spec, load), Err(Error::UnsupportedAccelerator));
}

#[cfg(unix)]
#[tokio::test]
async fn modal_cli_runs_the_documented_application_listing_arguments_without_a_shell() {
    let cli = Cli::new(
        PathBuf::from("/bin/echo"),
        Duration::from_secs(2),
        credentials(),
        None,
    )
    .unwrap();
    assert_eq!(
        cli.run(&["app", "list", "--json"]).await.unwrap(),
        b"app list --json\n"
    );
}

#[test]
fn modal_helpers_render_app_source_without_secret_values_and_register_secrets() {
    use molecule_api::secrets::Definitions;
    use molecule_api_model_hosting_modal::{
        MODAL_FUNCTION_NAME, MODAL_GPUS, app_source, endpoint_url, gpu_for,
        modal_secret_environment, region_multiplier, register_secrets, to_python,
    };

    assert_eq!(MODAL_FUNCTION_NAME, "serve");
    assert_eq!(MODAL_GPUS.len(), 9);
    assert_eq!(region_multiplier("us"), 1.15);
    assert_eq!(region_multiplier("eu"), 1.15);
    assert_eq!(region_multiplier("ap-southeast-1"), 1.75);

    assert_eq!(to_python(&json!(null)), "None");
    assert_eq!(to_python(&json!(true)), "True");
    assert_eq!(to_python(&json!(false)), "False");
    assert_eq!(to_python(&json!([1, "a"])), r#"[1, "a"]"#);

    assert_eq!(
        endpoint_url("123team", Some("Dev"), "my-model").unwrap(),
        "https://123team-Dev--my-model.modal.run"
    );
    assert_eq!(endpoint_url("", None, "my-model").unwrap(), "");
    assert_eq!(
        endpoint_url("bad_ws", None, "my-model"),
        Err(Error::InvalidEnvironment)
    );

    let defs = Definitions::default();
    register_secrets(&defs);
    Modal::register_secrets(&defs);
    for key in ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET", "MODAL_WORKSPACE"] {
        assert!(defs.get(key).expect(key).required);
    }
    for key in ["MODAL_PROXY_TOKEN_ID", "MODAL_PROXY_TOKEN_SECRET"] {
        assert!(!defs.get(key).expect(key).required);
    }

    let spec: EndpointSpec = serde_json::from_value(json!({
        "name": "llm-serve",
        "image": "ghcr.io/example/vllm:1",
        "port": 8000,
        "healthPath": "/health",
        "command": ["python3", "-m", "vllm"],
        "env": { "LOG_LEVEL": "info" },
        "secretEnv": { "HF_TOKEN": "hf-super-secret-value" },
        "accelerator": { "kind": "gpu", "minVramGb": 40 },
        "cpu": 4,
        "memoryMb": 16384,
        "region": "us-east-1",
        "access": "private",
        "scaling": { "minInstances": 0, "maxInstances": 2, "idleTimeoutSeconds": 120, "concurrency": 8 }
    }))
    .unwrap();

    assert_eq!(gpu_for(&spec).unwrap().as_deref(), Some("A100-40GB"));
    let secret_env = modal_secret_environment(&spec);
    assert_eq!(
        secret_env
            .get("MOLECULE_MODAL_SECRET_0")
            .map(String::as_str),
        Some("hf-super-secret-value")
    );
    let py = app_source(&spec, Some("3.12"), 300).unwrap();
    assert!(!py.contains("hf-super-secret-value"));
    assert!(py.contains("os.environ[\"MOLECULE_MODAL_SECRET_0\"]"));
    assert!(py.contains(r#"add_python="3.12""#));
    assert!(py.contains(r#"gpu="A100-40GB""#));
    assert!(py.contains("cpu=4"));
    assert!(py.contains("memory=16384"));
    assert!(py.contains(r#"region="us-east-1""#));
    assert!(py.contains("@modal.concurrent(max_inputs=8)"));
    assert!(py.contains(
        r#"@modal.web_server(8000, startup_timeout=300, label="llm-serve", requires_proxy_auth=True)"#
    ));
    assert!(py.contains(r#"subprocess.Popen(["python3", "-m", "vllm"])"#));

    let estimate_res = estimate(
        &serde_json::from_value(json!({
            "name": "t4-model",
            "image": "img:1",
            "port": 8000,
            "healthPath": "/health",
            "accelerator": { "kind": "gpu", "minVramGb": 16 },
            "region": "ap-south-1",
            "access": "public",
            "scaling": { "minInstances": 0, "maxInstances": 1, "idleTimeoutSeconds": 60 }
        }))
        .unwrap(),
        ExpectedLoad {
            requests_per_day: 100,
            busy_ms_per_request: 1000,
        },
    )
    .unwrap();
    assert!(
        estimate_res.basis[2]
            .source
            .contains("Region selection 1.15 - 1.75x base prices")
    );
}

#[tokio::test]
async fn modal_deploys_polls_health_enriches_inventory_scales_and_stops_idempotently() {
    use std::{
        collections::BTreeMap,
        num::NonZeroU32,
        sync::atomic::{AtomicUsize, Ordering},
    };

    use http::{Request, Response, StatusCode};
    use molecule_api::{
        http::{HttpClient, HttpError},
        model_hosting::{DeployOptions, EndpointStatus, Scaling},
    };
    use molecule_api_model_hosting_modal::{RunOptions, RunOutput};

    struct RecordedCall {
        args: Vec<String>,
        program: Option<PathBuf>,
        env: BTreeMap<String, String>,
        app_py: Option<String>,
        app_py_dir: Option<PathBuf>,
    }

    #[derive(Default)]
    struct ScriptedRunner {
        calls: Mutex<Vec<RecordedCall>>,
        stop_not_found: std::sync::atomic::AtomicBool,
    }

    #[async_trait]
    impl Runner for ScriptedRunner {
        async fn run(&self, args: &[&str]) -> Result<Vec<u8>, Error> {
            self.calls.lock().unwrap().push(RecordedCall {
                args: args.iter().map(|a| (*a).to_owned()).collect(),
                program: None,
                env: BTreeMap::new(),
                app_py: None,
                app_py_dir: None,
            });
            match args {
                ["app", "list", "--json"] => Ok(serde_json::to_vec(&json!([
                    { "description": "private-llm", "state": "deployed" },
                    { "description": "public-llm", "state": "deployed" },
                    "ignored-non-object"
                ]))
                .unwrap()),
                _ => Err(Error::Unavailable),
            }
        }

        async fn exec(&self, args: &[&str], options: &RunOptions) -> Result<RunOutput, Error> {
            let app_py = options
                .cwd
                .as_ref()
                .and_then(|dir| std::fs::read_to_string(dir.join("app.py")).ok());
            self.calls.lock().unwrap().push(RecordedCall {
                args: args.iter().map(|a| (*a).to_owned()).collect(),
                program: options.program.clone(),
                env: options.env.clone(),
                app_py,
                app_py_dir: options.cwd.clone(),
            });
            if args.first().copied() == Some("app")
                && args.get(1).copied() == Some("stop")
                && self.stop_not_found.load(Ordering::Relaxed)
            {
                return Ok(RunOutput {
                    exit_code: 1,
                    stdout: Vec::new(),
                    stderr: b"App already stopped or not found".to_vec(),
                });
            }
            Ok(RunOutput {
                exit_code: 0,
                stdout: Vec::new(),
                stderr: Vec::new(),
            })
        }
    }

    struct StubHealthClient {
        attempts: AtomicUsize,
        seen_headers: Mutex<Vec<(String, bool)>>,
    }

    #[async_trait]
    impl HttpClient for StubHealthClient {
        async fn request(
            &self,
            request: Request<Vec<u8>>,
            _timeout: Option<Duration>,
        ) -> Result<Response<Vec<u8>>, HttpError> {
            let has_proxy = request.headers().contains_key("modal-key")
                && request.headers().contains_key("modal-secret");
            self.seen_headers
                .lock()
                .unwrap()
                .push((request.uri().to_string(), has_proxy));
            let n = self.attempts.fetch_add(1, Ordering::Relaxed);
            let status = if n == 0 {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::OK
            };
            Ok(Response::builder().status(status).body(Vec::new()).unwrap())
        }
    }

    let runner = Arc::new(ScriptedRunner::default());
    let health = Arc::new(StubHealthClient {
        attempts: AtomicUsize::new(0),
        seen_headers: Mutex::new(Vec::new()),
    });
    let modal = Modal::new(
        runner.clone(),
        Config {
            workspace: "acme".into(),
            environment_suffix: None,
            stop_prefix: None,
            proxy: Some(credentials()),
        },
    )
    .unwrap()
    .with_python_bin(PathBuf::from("/usr/bin/python3"))
    .with_poll_interval(Duration::from_millis(1))
    .with_http_client(health.clone());

    let model_key_value = ["fixture", "model", "123"].join("-");
    let private_spec: EndpointSpec = serde_json::from_value(json!({
        "name": "private-llm",
        "image": "ghcr.io/acme/model:1",
        "port": 8000,
        "healthPath": "/health",
        "command": ["python3", "server.py"],
        "secretEnv": { "MODEL_KEY": model_key_value },
        "accelerator": { "kind": "gpu", "minVramGb": 16, "model": "T4" },
        "region": "eu",
        "access": "private",
        "scaling": { "minInstances": 0, "maxInstances": 2, "idleTimeoutSeconds": 90 }
    }))
    .unwrap();
    let deployed = modal
        .deploy(
            &private_spec,
            DeployOptions {
                progress: None,
                timeout: Some(Duration::from_secs(2)),
                ..DeployOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(deployed.status, EndpointStatus::Ready);
    assert_eq!(deployed.url, "https://acme--private-llm.modal.run");

    // Temp directory was cleaned up after deploy and app.py held no plaintext secret.
    {
        let calls = runner.calls.lock().unwrap();
        let deploy_call = &calls[0];
        assert_eq!(deploy_call.args, ["deploy", "app.py"]);
        assert_eq!(
            deploy_call
                .env
                .get("MOLECULE_MODAL_SECRET_0")
                .map(String::as_str),
            Some(model_key_value.as_str())
        );
        let py = deploy_call.app_py.as_deref().unwrap();
        assert!(!py.contains(&model_key_value));
        assert!(!deploy_call.app_py_dir.as_ref().unwrap().exists());
    }
    // Health polling retried after 503 and sent proxy auth headers for private endpoint.
    assert_eq!(health.attempts.load(Ordering::Relaxed), 2);
    assert!(health.seen_headers.lock().unwrap()[0].1);

    // Public deploy omits proxy headers even though proxy credentials exist on Config.
    let mut public_spec = private_spec.clone();
    public_spec.name = "public-llm".into();
    public_spec.access = serde_json::from_value(json!("public")).unwrap();
    modal
        .deploy(
            &public_spec,
            DeployOptions {
                progress: None,
                timeout: Some(Duration::from_secs(2)),
                ..DeployOptions::default()
            },
        )
        .await
        .unwrap();
    assert!(
        modal
            .auth_headers("public-llm")
            .await
            .unwrap()
            .into_headers()
            .is_empty()
    );
    assert!(
        modal
            .auth_headers("private-llm")
            .await
            .unwrap()
            .into_headers()
            .contains_key("modal-key")
    );

    // list() enriches metadata from in-process deployed store and ignores non-object JSON rows.
    let listed = modal.list().await.unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].region, "eu");
    assert_eq!(listed[0].scaling.idle_timeout_seconds, 90);

    // scale() refuses concurrency, executes update_autoscaler via python_bin, and updates cache.
    assert_eq!(
        modal
            .scale(
                "private-llm",
                Scaling {
                    min_instances: 1,
                    max_instances: NonZeroU32::new(3).unwrap(),
                    idle_timeout_seconds: 120,
                    concurrency: NonZeroU32::new(4),
                }
            )
            .await
            .err(),
        Some(Error::InvalidScaling)
    );
    let scaled = modal
        .scale(
            "private-llm",
            Scaling {
                min_instances: 1,
                max_instances: NonZeroU32::new(3).unwrap(),
                idle_timeout_seconds: 120,
                concurrency: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(scaled.scaling.min_instances, 1);
    assert_eq!(scaled.scaling.max_instances.get(), 3);
    assert!(runner.calls.lock().unwrap().iter().any(|call| {
        call.program.as_deref() == Some(std::path::Path::new("/usr/bin/python3"))
            && call.args.first().map(String::as_str) == Some("-c")
            && call.args[1].contains("update_autoscaler")
    }));
    assert_eq!(
        modal
            .get("private-llm")
            .await
            .unwrap()
            .unwrap()
            .scaling
            .min_instances,
        1
    );

    // remove() works without stop_prefix and treats "already stopped" stderr as idempotent success.
    runner.stop_not_found.store(true, Ordering::Relaxed);
    modal.remove("private-llm").await.unwrap();

    // Missing proxy credentials for private endpoint fails fast BEFORE calling runner.
    let no_proxy = Modal::new(
        runner.clone(),
        Config {
            workspace: "acme".into(),
            environment_suffix: None,
            stop_prefix: None,
            proxy: None,
        },
    )
    .unwrap();
    assert_eq!(
        no_proxy
            .deploy(&private_spec, DeployOptions::default())
            .await
            .err(),
        Some(Error::MissingEndpointAuth)
    );
}

#[tokio::test]
async fn modal_deploy_emits_progress_logs_and_supports_fractional_cpu() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use http::{Request, Response, StatusCode};
    use molecule_api::{
        http::{HttpClient, HttpError},
        model_hosting::{DeployOptions, EndpointStatus},
    };
    use molecule_api_model_hosting_modal::{RunOptions, RunOutput, app_source};

    #[derive(Default)]
    struct CaptureRunner {
        last_app_py: Mutex<Option<String>>,
    }

    #[async_trait]
    impl Runner for CaptureRunner {
        async fn run(&self, _args: &[&str]) -> Result<Vec<u8>, Error> {
            Ok(b"[]".to_vec())
        }

        async fn exec(&self, _args: &[&str], options: &RunOptions) -> Result<RunOutput, Error> {
            if let Some(dir) = &options.cwd {
                *self.last_app_py.lock().unwrap() =
                    std::fs::read_to_string(dir.join("app.py")).ok();
            }
            Ok(RunOutput {
                exit_code: 0,
                stdout: Vec::new(),
                stderr: Vec::new(),
            })
        }
    }

    struct SequenceHealthClient {
        step: AtomicUsize,
    }

    #[async_trait]
    impl HttpClient for SequenceHealthClient {
        async fn request(
            &self,
            _request: Request<Vec<u8>>,
            _timeout: Option<Duration>,
        ) -> Result<Response<Vec<u8>>, HttpError> {
            match self.step.fetch_add(1, Ordering::Relaxed) {
                0 => Ok(Response::builder()
                    .status(StatusCode::SERVICE_UNAVAILABLE)
                    .body(Vec::new())
                    .unwrap()),
                1 => Err(HttpError::Unavailable),
                _ => Ok(Response::builder()
                    .status(StatusCode::OK)
                    .body(Vec::new())
                    .unwrap()),
            }
        }
    }

    let runner = Arc::new(CaptureRunner::default());
    let health = Arc::new(SequenceHealthClient {
        step: AtomicUsize::new(0),
    });
    let modal = Modal::new(
        runner.clone(),
        Config {
            workspace: "acme".into(),
            environment_suffix: None,
            stop_prefix: None,
            proxy: None,
        },
    )
    .unwrap()
    .with_poll_interval(Duration::from_millis(1))
    .with_http_client(health);

    let spec: EndpointSpec = serde_json::from_value(json!({
        "name": "frac-cpu",
        "image": "ghcr.io/acme/tiny:1",
        "port": 8080,
        "healthPath": "/health",
        "command": ["python3", "serve.py"],
        "accelerator": { "kind": "cpu" },
        "cpu": 0.25,
        "memoryMb": 1024,
        "region": "us",
        "access": "public",
        "scaling": { "minInstances": 1, "maxInstances": 2, "idleTimeoutSeconds": 60 }
    }))
    .unwrap();

    // Fractional CPU renders exact Python float literal and proportional cost basis.
    let rendered = app_source(&spec, None, 600).unwrap();
    assert!(rendered.contains("cpu=0.25"));
    let load = ExpectedLoad {
        requests_per_day: 1000,
        busy_ms_per_request: 100,
    };
    let est_quarter = estimate(&spec, load).unwrap();
    assert_eq!(est_quarter.basis[0].item, "0.25 CPU core(s)");
    let mut spec_half = spec.clone();
    spec_half.cpu = Some(0.5);
    let est_half = estimate(&spec_half, load).unwrap();
    assert_eq!(est_half.basis[0].item, "0.5 CPU core(s)");
    assert!(est_half.monthly > est_quarter.monthly);

    // Invalid explicit CPU allocations fail closed before deploy/app_source/estimate.
    for bad_cpu in [0.0, -0.5, f64::NAN, f64::INFINITY] {
        let mut bad = spec.clone();
        bad.cpu = Some(bad_cpu);
        assert_eq!(app_source(&bad, None, 600), Err(Error::InvalidEnvironment));
        assert_eq!(estimate(&bad, load), Err(Error::InvalidEnvironment));
        assert_eq!(
            modal.deploy(&bad, DeployOptions::default()).await,
            Err(Error::InvalidEnvironment)
        );
    }

    // Deploy wires both DeployOptions.progress and DeployOptions.log callbacks.
    let statuses = Arc::new(Mutex::new(Vec::new()));
    let logs = Arc::new(Mutex::new(Vec::new()));
    let statuses_sink = Arc::clone(&statuses);
    let logs_sink = Arc::clone(&logs);
    let endpoint = modal
        .deploy(
            &spec,
            DeployOptions {
                progress: Some(Arc::new(move |status| {
                    statuses_sink.lock().unwrap().push(status);
                })),
                log: Some(Arc::new(move |line| {
                    logs_sink.lock().unwrap().push(line.to_owned());
                })),
                timeout: Some(Duration::from_secs(2)),
            },
        )
        .await
        .unwrap();
    assert_eq!(endpoint.status, EndpointStatus::Ready);
    assert!(
        runner
            .last_app_py
            .lock()
            .unwrap()
            .as_deref()
            .is_some_and(|py| py.contains("cpu=0.25"))
    );
    assert_eq!(
        *statuses.lock().unwrap(),
        vec![EndpointStatus::Deploying, EndpointStatus::Ready]
    );
    assert_eq!(
        *logs.lock().unwrap(),
        vec![
            "modal: deploying frac-cpu".to_owned(),
            "modal: health 503, retrying".to_owned(),
            "modal: health probe failed, retrying".to_owned(),
            "modal: frac-cpu healthy".to_owned(),
        ]
    );
}
