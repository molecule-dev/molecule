#![cfg(unix)]

use std::{num::NonZeroU32, path::Path, sync::Arc, time::Duration};

use molecule_api::model_hosting::{
    DeployOptions, EndpointSpec, EndpointStatus, Error, Provider, Scaling,
};
use molecule_api_model_hosting_docker::{Config, Docker, PullPolicy, split_image};
use serde_json::{Value, json};
use uuid::Uuid;

const IMAGE: &str = "axllent/mailpit:v1.24.0";

#[test]
fn docker_model_hosting_parses_registry_ports_tags_and_digests() {
    assert_eq!(
        split_image("registry.example.test:5000/rust-model:v1"),
        ("registry.example.test:5000/rust-model", Some("v1"))
    );
    assert_eq!(
        split_image("registry.example.test:5000/rust-model"),
        ("registry.example.test:5000/rust-model", Some("latest"))
    );
    let digest = "registry.example.test:5000/rust-model@sha256:sample";
    assert_eq!(split_image(digest), (digest, None));
}

#[tokio::test]
#[ignore = "requires the isolated Docker socket and the preloaded mailpit fixture image"]
async fn docker_model_hosting_live_deploys_scales_rolls_back_and_removes_scoped_container() {
    let run = format!("rust-model-{}", Uuid::new_v4().simple());
    let id = format!("molecule-model-{run}");
    let scope = format!("rust-{}", Uuid::new_v4().simple());
    let provider = Arc::new(make(&scope));
    let outcome = tokio::spawn({
        let provider = provider.clone();
        let id = id.clone();
        let run = run.clone();
        let scope = scope.clone();
        async move { exercise(provider, &id, &run, &scope).await }
    })
    .await;
    provider.remove(&id).await.unwrap();
    assert!(provider.get(&id).await.unwrap().is_none());
    assert!(provider.list().await.unwrap().is_empty());
    let native = outcome.expect("isolated Docker model hosting contract passed");
    if let Some(module) = std::env::var_os("MOLECULE_TEST_DOCKER_HOSTING_JS_MODULE") {
        let result = tokio::time::timeout(
            Duration::from_secs(60),
            tokio::process::Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .kill_on_drop(true)
                .arg(
                    Path::new(env!("CARGO_MANIFEST_DIR"))
                        .join("tests/docker-hosting-reference.mjs"),
                )
                .arg(module)
                .arg(docker_socket())
                .arg(format!("{run}-node"))
                .arg(IMAGE)
                .output(),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(result.status.success(), "published Docker fixture failed");
        assert_eq!(
            native,
            serde_json::from_slice::<Value>(&result.stdout).unwrap()
        );
    }
}

fn docker_socket() -> std::path::PathBuf {
    std::env::var_os("MOLECULE_TEST_DOCKER_SOCKET")
        .map_or_else(|| "/var/run/docker.sock".into(), Into::into)
}

fn make(scope: &str) -> Docker {
    Docker::new(Config {
        scope: scope.to_owned(),
        pull: PullPolicy::IfMissing,
        health_interval: Duration::from_millis(50),
        timeout: Duration::from_secs(10),
        socket: docker_socket(),
        ..Config::default()
    })
    .unwrap()
}

async fn exercise(provider: Arc<Docker>, id: &str, name: &str, scope: &str) -> Value {
    let mut spec: EndpointSpec = serde_json::from_value(json!({
        "name":name,"image":IMAGE,"port":8025,"healthPath":"/livez","accelerator":{"kind":"cpu"},
        "access":"public","region":"local","scaling":{"minInstances":1,"maxInstances":1,"idleTimeoutSeconds":0},
    })).unwrap();
    let options = DeployOptions {
        timeout: Some(Duration::from_secs(15)),
        ..DeployOptions::default()
    };
    let first = provider.deploy(&spec, options.clone()).await.unwrap();
    assert_eq!(first.id, id);
    assert_eq!(first.status, EndpointStatus::Ready);
    assert!(first.url.starts_with("http://127.0.0.1:"));
    assert_eq!(provider.list().await.unwrap().len(), 1);
    let foreign = make(&format!("{scope}-other"));
    assert_eq!(foreign.remove(id).await, Err(Error::Rejected(403)));
    assert!(foreign.list().await.unwrap().is_empty());
    let stopped = provider.scale(id, scaling(0)).await.unwrap();
    assert_eq!(stopped.status, EndpointStatus::ScaledToZero);
    let started = provider.scale(id, scaling(1)).await.unwrap();
    assert_eq!(started.status, EndpointStatus::Ready);
    spec.health_path = "/rust-missing-health".into();
    let rejected = provider
        .deploy(
            &spec,
            DeployOptions {
                timeout: Some(Duration::from_millis(300)),
                ..DeployOptions::default()
            },
        )
        .await;
    assert_eq!(rejected.err(), Some(Error::TimedOut));
    let surviving = provider.get(id).await.unwrap().unwrap();
    assert_eq!(surviving.status, EndpointStatus::Ready);
    assert_eq!(surviving.url, started.url);
    spec.health_path = "/readyz".into();
    let replaced = provider.deploy(&spec, options).await.unwrap();
    assert_eq!(replaced.id, id);
    assert_eq!(replaced.status, EndpointStatus::Ready);
    assert_eq!(provider.list().await.unwrap().len(), 1);
    assert!(
        provider
            .auth_headers(id)
            .await
            .unwrap()
            .into_headers()
            .is_empty()
    );
    json!({
        "provider":provider.name(), "platformAuth":provider.capabilities().platform_auth,
        "scaleToZero":provider.capabilities().scale_to_zero, "accelerator":first.accelerator,
        "region":first.region, "states":[first.status, stopped.status, started.status],
        "listed":true, "authHeadersEmpty":true,
    })
}

fn scaling(min_instances: u32) -> Scaling {
    Scaling {
        min_instances,
        max_instances: NonZeroU32::MIN,
        idle_timeout_seconds: 0,
        concurrency: None,
    }
}

#[tokio::test]
async fn docker_model_hosting_stub_socket_covers_deploy_pull_errors_scale_rollback_and_secrets() {
    use std::{collections::BTreeMap, sync::Mutex};

    use molecule_api::{model_hosting::Accelerator, secrets::Definitions};
    use molecule_api_model_hosting_docker::{CONTAINER_PREFIX, MANAGED_LABEL, to_create_body};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, UnixListener},
    };

    // 1. Secret definitions & create body
    let definitions = Definitions::default();
    Docker::register_secrets(&definitions);
    for key in ["DOCKER_SOCKET", "MODEL_HOST_PUBLIC_HOST"] {
        let def = definitions.get(key).expect("Docker secret registered");
        assert!(!def.required);
    }
    assert_eq!(MANAGED_LABEL, "molecule-model-hosting");
    assert_eq!(CONTAINER_PREFIX, "molecule-model-");

    let gpu_spec: EndpointSpec = serde_json::from_value(json!({
        "name": "laya",
        "image": "ghcr.io/acme/laya-serve:0.3.1",
        "port": 8000,
        "healthPath": "/health",
        "env": { "LAYA_PRELOAD": "1" },
        "accelerator": { "kind": "gpu", "minVramGb": 16 },
        "region": "local",
        "scaling": { "minInstances": 1, "maxInstances": 1, "idleTimeoutSeconds": 0 },
        "access": "public"
    }))
    .unwrap();
    let gpu_body = to_create_body(&gpu_spec, &Config::default()).unwrap();
    assert_eq!(gpu_body["Image"], "ghcr.io/acme/laya-serve:0.3.1");
    assert_eq!(gpu_body["ExposedPorts"], json!({ "8000/tcp": {} }));
    assert_eq!(
        gpu_body["HostConfig"]["DeviceRequests"],
        json!([{ "Driver": "nvidia", "Count": 1, "Capabilities": [["gpu"]] }])
    );
    let mut cpu_spec = gpu_spec.clone();
    cpu_spec.accelerator = Accelerator::Cpu;
    let cpu_body = to_create_body(&cpu_spec, &Config::default()).unwrap();
    assert!(cpu_body["HostConfig"].get("DeviceRequests").is_none());

    // 2. Real local TCP health server (fails first request, succeeds after)
    let health_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let health_port = health_listener.local_addr().unwrap().port();
    let health_hits = Arc::new(Mutex::new(0usize));
    let health_hits_srv = Arc::clone(&health_hits);
    let health_task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = health_listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 1024];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let path = req.split_whitespace().nth(1).unwrap_or("/");
            let status = {
                let mut hits = health_hits_srv.lock().unwrap();
                *hits += 1;
                if (path == "/health" && *hits >= 2) || path == "/readyz" {
                    "200 OK"
                } else {
                    "503 Service Unavailable"
                }
            };
            let resp =
                format!("HTTP/1.1 {status}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
            let _ = stream.write_all(resp.as_bytes()).await;
        }
    });

    // 3. Real local Unix-socket Docker Engine HTTP/1.1 stub
    #[derive(Clone)]
    struct Container {
        id: String,
        name: String,
        labels: BTreeMap<String, String>,
        status: String,
        error: String,
        has_gpu: bool,
    }
    struct StubState {
        containers: Vec<Container>,
        next_id: usize,
        pull_error: Option<String>,
        calls: Vec<(String, String)>,
        health_port: u16,
    }
    let state = Arc::new(Mutex::new(StubState {
        containers: Vec::new(),
        next_id: 1,
        pull_error: None,
        calls: Vec::new(),
        health_port,
    }));

    let sock_dir = std::env::temp_dir().join(format!(
        "mol-docker-hosting-stub-{}",
        Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&sock_dir).unwrap();
    let sock_path = sock_dir.join("docker.sock");
    let unix_listener = UnixListener::bind(&sock_path).unwrap();
    let stub_state = Arc::clone(&state);
    let unix_task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = unix_listener.accept().await else {
                break;
            };
            let st = Arc::clone(&stub_state);
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut chunk = [0u8; 4096];
                let header_end;
                loop {
                    let n = stream.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    raw.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = pos + 4;
                        break;
                    }
                }
                let head = String::from_utf8_lossy(&raw[..header_end]).to_string();
                let mut lines = head.lines();
                let first = lines.next().unwrap_or("");
                let mut parts = first.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_owned();
                let target = parts.next().unwrap_or("/").to_owned();
                let content_len: usize = lines
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while raw.len() < header_end + content_len {
                    let n = stream.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&chunk[..n]);
                }
                let body_bytes = &raw[header_end..raw.len().min(header_end + content_len)];
                let (path_only, query) = target.split_once('?').unwrap_or((&target, ""));
                let api_path = path_only.strip_prefix("/v1.47").unwrap_or(path_only);

                let (status_line, resp_body) = {
                    let mut g = st.lock().unwrap();
                    g.calls.push((method.clone(), target.clone()));
                    if method == "POST" && api_path == "/images/create" {
                        if let Some(err) = g.pull_error.take() {
                            (
                                "200 OK",
                                format!("{{\"status\":\"Pulling\"}}\n{{\"error\":\"{err}\"}}\n"),
                            )
                        } else {
                            (
                                "200 OK",
                                "{\"status\":\"Pulling\"}\n{\"status\":\"Done\"}\n".to_owned(),
                            )
                        }
                    } else if method == "GET" && api_path.starts_with("/images/") {
                        (
                            "404 Not Found",
                            "{\"message\":\"no such image\"}".to_owned(),
                        )
                    } else if method == "POST" && api_path == "/containers/create" {
                        let name = query
                            .split('&')
                            .find_map(|kv| kv.strip_prefix("name="))
                            .unwrap_or("unnamed")
                            .to_owned();
                        let payload: Value = serde_json::from_slice(body_bytes).unwrap();
                        let labels: BTreeMap<String, String> =
                            serde_json::from_value(payload["Labels"].clone()).unwrap_or_default();
                        let has_gpu = payload["HostConfig"]["DeviceRequests"]
                            .as_array()
                            .is_some_and(|a| !a.is_empty());
                        let id = format!("cid-{}", g.next_id);
                        g.next_id += 1;
                        g.containers.push(Container {
                            id: id.clone(),
                            name,
                            labels,
                            status: "created".into(),
                            error: String::new(),
                            has_gpu,
                        });
                        (
                            "201 Created",
                            json!({ "Id": id, "Warnings": [] }).to_string(),
                        )
                    } else if method == "POST" && api_path.ends_with("/start") {
                        let key = api_path
                            .strip_prefix("/containers/")
                            .and_then(|s| s.strip_suffix("/start"))
                            .unwrap_or("");
                        if let Some(c) = g
                            .containers
                            .iter_mut()
                            .find(|c| c.id == key || c.name == key)
                        {
                            c.status = "running".into();
                            ("204 No Content", String::new())
                        } else {
                            ("404 Not Found", String::new())
                        }
                    } else if method == "POST" && api_path.ends_with("/stop") {
                        let key = api_path
                            .strip_prefix("/containers/")
                            .and_then(|s| s.strip_suffix("/stop"))
                            .unwrap_or("");
                        if let Some(c) = g
                            .containers
                            .iter_mut()
                            .find(|c| c.id == key || c.name == key)
                        {
                            c.status = "exited".into();
                            ("204 No Content", String::new())
                        } else {
                            ("404 Not Found", String::new())
                        }
                    } else if method == "POST" && api_path.ends_with("/rename") {
                        let key = api_path
                            .strip_prefix("/containers/")
                            .and_then(|s| s.strip_suffix("/rename"))
                            .unwrap_or("");
                        let new_name = query
                            .split('&')
                            .find_map(|kv| kv.strip_prefix("name="))
                            .unwrap_or("")
                            .to_owned();
                        if let Some(c) = g
                            .containers
                            .iter_mut()
                            .find(|c| c.id == key || c.name == key)
                        {
                            c.name = new_name;
                            ("204 No Content", String::new())
                        } else {
                            ("404 Not Found", String::new())
                        }
                    } else if method == "DELETE" && api_path.starts_with("/containers/") {
                        let key = api_path.strip_prefix("/containers/").unwrap_or("");
                        let before = g.containers.len();
                        g.containers.retain(|c| c.id != key && c.name != key);
                        if g.containers.len() < before {
                            ("204 No Content", String::new())
                        } else {
                            ("404 Not Found", String::new())
                        }
                    } else if method == "GET" && api_path == "/containers/json" {
                        let rows: Vec<Value> = g
                            .containers
                            .iter()
                            .map(|c| json!({ "Names": [format!("/{}", c.name)] }))
                            .collect();
                        ("200 OK", Value::Array(rows).to_string())
                    } else if method == "GET"
                        && api_path.starts_with("/containers/")
                        && api_path.ends_with("/json")
                    {
                        let key = api_path
                            .strip_prefix("/containers/")
                            .and_then(|s| s.strip_suffix("/json"))
                            .unwrap_or("");
                        if let Some(c) = g.containers.iter().find(|c| c.id == key || c.name == key)
                        {
                            let port = c
                                .labels
                                .get("molecule.model-hosting.port")
                                .cloned()
                                .unwrap_or_else(|| "8000".into());
                            let inspect = json!({
                                "Id": c.id,
                                "Name": format!("/{}", c.name),
                                "Created": "2026-10-01T00:00:00Z",
                                "Config": { "Labels": c.labels },
                                "HostConfig": {
                                    "DeviceRequests": if c.has_gpu { json!([{ "Count": 1 }]) } else { Value::Null }
                                },
                                "State": { "Status": c.status, "Error": c.error },
                                "NetworkSettings": {
                                    "Ports": {
                                        format!("{port}/tcp"): [{ "HostIp": "127.0.0.1", "HostPort": g.health_port.to_string() }]
                                    }
                                }
                            });
                            ("200 OK", inspect.to_string())
                        } else {
                            ("404 Not Found", String::new())
                        }
                    } else {
                        ("404 Not Found", String::new())
                    }
                };
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let docker = Docker::new(Config {
        socket: sock_path.clone(),
        scope: "stub-scope".into(),
        pull: PullPolicy::Always,
        health_interval: Duration::from_millis(5),
        timeout: Duration::from_secs(5),
        ..Config::default()
    })
    .unwrap();

    // Scale-to-zero refused before touching Docker
    let mut s0 = gpu_spec.clone();
    s0.scaling.min_instances = 0;
    assert_eq!(
        docker.deploy(&s0, DeployOptions::default()).await.err(),
        Some(Error::InvalidScaling)
    );
    assert!(state.lock().unwrap().calls.is_empty());

    // Pull error hidden in 200 progress stream fails cleanly before container create
    state.lock().unwrap().pull_error = Some("manifest unknown".into());
    assert_eq!(
        docker
            .deploy(
                &gpu_spec,
                DeployOptions {
                    timeout: Some(Duration::from_secs(2)),
                    ..DeployOptions::default()
                }
            )
            .await
            .err(),
        Some(Error::Unavailable)
    );
    assert!(state.lock().unwrap().containers.is_empty());

    // Full deploy + health retry + list + foreign scope 403 + scale(0)/scale(1) + rollback + remove
    let ep = docker
        .deploy(
            &gpu_spec,
            DeployOptions {
                timeout: Some(Duration::from_secs(2)),
                ..DeployOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(ep.id, "molecule-model-laya");
    assert_eq!(ep.status, EndpointStatus::Ready);
    assert_eq!(ep.url, format!("http://127.0.0.1:{health_port}"));
    assert_eq!(docker.list().await.unwrap().len(), 1);

    let foreign = Docker::new(Config {
        socket: sock_path.clone(),
        scope: "other-scope".into(),
        ..Config::default()
    })
    .unwrap();
    assert_eq!(foreign.remove(&ep.id).await, Err(Error::Rejected(403)));

    let stopped = docker.scale(&ep.id, scaling(0)).await.unwrap();
    assert_eq!(stopped.status, EndpointStatus::ScaledToZero);
    let restarted = docker.scale(&ep.id, scaling(1)).await.unwrap();
    assert_eq!(restarted.status, EndpointStatus::Ready);

    // Failed health check on new deploy rolls back stage container and leaves running container intact
    let mut bad_health = gpu_spec.clone();
    bad_health.health_path = "/never-healthy".into();
    assert_eq!(
        docker
            .deploy(
                &bad_health,
                DeployOptions {
                    timeout: Some(Duration::from_millis(60)),
                    ..DeployOptions::default()
                }
            )
            .await
            .err(),
        Some(Error::TimedOut)
    );
    assert_eq!(
        docker.get(&ep.id).await.unwrap().unwrap().status,
        EndpointStatus::Ready
    );

    // TS-shaped container without accelerator label infers GPU from HostConfig.DeviceRequests and surfaces State.Error
    {
        let mut g = state.lock().unwrap();
        let c = g.containers.iter_mut().find(|c| c.name == ep.id).unwrap();
        c.labels.remove("molecule.model-hosting.accelerator");
        c.status = "dead".into();
        c.error = "OOMKilled".into();
    }
    let failed_view = docker.get(&ep.id).await.unwrap().unwrap();
    assert_eq!(failed_view.status, EndpointStatus::Failed);
    assert_eq!(failed_view.error.as_deref(), Some("OOMKilled"));
    assert!(matches!(failed_view.accelerator, Accelerator::Gpu { .. }));

    assert!(
        docker
            .auth_headers(&ep.id)
            .await
            .unwrap()
            .into_headers()
            .is_empty()
    );
    docker.remove(&ep.id).await.unwrap();
    assert!(docker.get(&ep.id).await.unwrap().is_none());

    unix_task.abort();
    health_task.abort();
    let _ = std::fs::remove_dir_all(&sock_dir);
}
