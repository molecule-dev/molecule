#![cfg(unix)]

use std::{collections::BTreeMap, path::PathBuf, process::Command};

use molecule_api::code_sandbox::{Query, SandboxError, SandboxInventory, Status};
use molecule_api_model_hosting_docker::sandbox_inventory::{Config, DockerSandboxInventory};
use uuid::Uuid;

#[tokio::test]
async fn docker_sandbox_inventory_rejects_noncanonical_container_identifiers() {
    let inventory = DockerSandboxInventory::new(Config::default()).unwrap();
    assert_eq!(
        inventory.describe("../container").await,
        Err(SandboxError::InvalidConfiguration)
    );
    assert_eq!(
        inventory.describe("").await,
        Err(SandboxError::InvalidConfiguration)
    );
}

struct Fixture {
    docker: PathBuf,
    socket: String,
    id: String,
}

impl Fixture {
    fn run(&self, arguments: &[&str]) -> bool {
        Command::new(&self.docker)
            .env_clear()
            .args(["--host", &self.socket])
            .args(arguments)
            .output()
            .is_ok_and(|output| output.status.success())
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.run(&["rm", "--force", &self.id]);
    }
}

#[tokio::test]
#[ignore = "requires an isolated Docker socket and pinned Mailpit fixture image"]
async fn docker_sandbox_inventory_reads_real_managed_container_without_mutation() {
    let docker = PathBuf::from(std::env::var_os("MOLECULE_TEST_DOCKER").unwrap());
    let socket = std::env::var_os("MOLECULE_TEST_DOCKER_SOCKET")
        .map_or_else(|| PathBuf::from("/var/run/docker.sock"), PathBuf::from);
    let address = format!("unix://{}", socket.display());
    let namespace = format!("rust-sandbox-{}", Uuid::new_v4().simple());
    let label = format!("{namespace}.managed=true");
    let project_label = format!("{namespace}.projectId={namespace}");
    let result = Command::new(&docker)
        .env_clear()
        .args([
            "--host",
            &address,
            "create",
            "--pull=never",
            "--network",
            "none",
            "--name",
            &namespace,
            "--label",
            &label,
            "--label",
            &project_label,
            "--label",
            "rust-inventory-fixture=present",
            "axllent/mailpit:v1.24.0",
        ])
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "isolated Docker fixture creation failed"
    );
    let id = String::from_utf8(result.stdout).unwrap().trim().to_owned();
    let fixture = Fixture {
        docker,
        socket: address,
        id,
    };
    let inventory = DockerSandboxInventory::new(Config {
        socket: socket.clone(),
        label_prefix: namespace.clone(),
        ..Config::default()
    })
    .unwrap();

    let stopped = inventory.describe(&fixture.id).await.unwrap().unwrap();
    assert_eq!(stopped.status, Status::Stopped);
    assert!(stopped.started_at.is_none() && stopped.created_at.is_some());
    assert_eq!(stopped.project_id.as_deref(), Some(namespace.as_str()));
    assert_eq!(
        stopped.template_ref.as_deref(),
        Some("axllent/mailpit:v1.24.0")
    );
    assert!(fixture.run(&["start", &fixture.id]));
    let result = inventory
        .find(&Query {
            labels: BTreeMap::from([("rust-inventory-fixture".into(), "present".into())]),
            statuses: Some(vec![Status::Running]),
            project_id: Some(namespace),
        })
        .await
        .unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].id, fixture.id);
    assert!(result[0].started_at.is_some());
    let separate = DockerSandboxInventory::new(Config {
        socket,
        ..Config::default()
    })
    .unwrap();
    assert!(separate.describe(&fixture.id).await.unwrap().is_none());
}

#[tokio::test]
async fn docker_sandbox_inventory_stub_socket_covers_describe_find_volumes_and_resource_updates() {
    use std::sync::{Arc, Mutex};

    use molecule_api::code_sandbox::{ListVolumesOptions, SandboxResourcesPatch};
    use serde_json::{Value, json};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::UnixListener,
    };

    let updates = Arc::new(Mutex::new(Vec::<Value>::new()));
    let fail_dangling = Arc::new(Mutex::new(false));

    let sock_dir = std::env::temp_dir().join(format!(
        "mol-docker-sbx-inv-stub-{}",
        Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&sock_dir).unwrap();
    let sock_path = sock_dir.join("docker.sock");
    let unix_listener = UnixListener::bind(&sock_path).unwrap();
    let updates_srv = Arc::clone(&updates);
    let fail_dangling_srv = Arc::clone(&fail_dangling);
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = unix_listener.accept().await else {
                break;
            };
            let updates = Arc::clone(&updates_srv);
            let fail_dangling = Arc::clone(&fail_dangling_srv);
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
                let method = parts.next().unwrap_or("GET");
                let target = parts.next().unwrap_or("/");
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
                let body = &raw[header_end..raw.len().min(header_end + content_len)];
                let (path_only, query) = target.split_once('?').unwrap_or((target, ""));
                let api_path = path_only.strip_prefix("/v1.47").unwrap_or(path_only);

                let (status_line, resp_body) = match (method, api_path) {
                    ("GET", "/containers/json") => (
                        "200 OK",
                        json!([
                            { "Id": "sbx-running" },
                            { "Id": "sbx-never-started" },
                            { "Id": "sbx-unmanaged" }
                        ])
                        .to_string(),
                    ),
                    ("GET", "/containers/sbx-running/json") => (
                        "200 OK",
                        json!({
                            "Id": "sbx-running",
                            "Created": "2026-12-08T10:00:00Z",
                            "Config": {
                                "Image": "node:22-slim",
                                "Labels": {
                                    "molecule-sandbox.managed": "true",
                                    "molecule-sandbox.projectId": "proj-1",
                                    "env": "dev"
                                }
                            },
                            "State": { "Running": true, "StartedAt": "2026-12-08T10:01:00Z" },
                            "Mounts": [{ "Type": "volume", "Name": "vol-proj-1" }],
                            "NetworkSettings": {
                                "Ports": {
                                    "5173/tcp": [{ "HostIp": "0.0.0.0", "HostPort": "41000" }]
                                }
                            }
                        })
                        .to_string(),
                    ),
                    ("GET", "/containers/sbx-never-started/json") => (
                        "200 OK",
                        json!({
                            "Id": "sbx-never-started",
                            "Created": "2026-12-08T09:00:00Z",
                            "Config": {
                                "Image": "node:22-slim",
                                "Labels": {
                                    "molecule-sandbox.managed": "true",
                                    "molecule-sandbox.projectId": "proj-2"
                                }
                            },
                            "State": { "Running": false, "StartedAt": "0001-01-01T00:00:00Z" },
                            "Mounts": [],
                            "NetworkSettings": { "Ports": {} }
                        })
                        .to_string(),
                    ),
                    ("GET", "/containers/sbx-unmanaged/json") => (
                        "200 OK",
                        json!({ "Id": "sbx-unmanaged", "Config": { "Labels": {} } }).to_string(),
                    ),
                    ("GET", "/volumes") if query.contains("dangling") => {
                        if *fail_dangling.lock().unwrap() {
                            ("500 Internal Server Error", "{\"message\":\"boom\"}".to_owned())
                        } else {
                            (
                                "200 OK",
                                json!({ "Volumes": [{ "Name": "proj-orphan" }] }).to_string(),
                            )
                        }
                    }
                    ("GET", "/volumes") => (
                        "200 OK",
                        json!({
                            "Volumes": [
                                { "Name": "proj-active", "CreatedAt": "2026-12-08T10:00:00Z", "UsageData": { "Size": 4096 } },
                                { "Name": "proj-orphan", "UsageData": { "Size": -1 } },
                                { "Name": "other-vol" }
                            ]
                        })
                        .to_string(),
                    ),
                    ("POST", "/containers/sbx-running/update") => {
                        let parsed: Value = serde_json::from_slice(body).unwrap();
                        updates.lock().unwrap().push(parsed);
                        ("200 OK", json!({ "Warnings": [] }).to_string())
                    }
                    _ => ("404 Not Found", String::new()),
                };
                let resp = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let inv = DockerSandboxInventory::new(Config {
        socket: sock_path.clone(),
        ..Config::default()
    })
    .unwrap();

    // describe + find filtering
    assert!(inv.describe("sbx-unmanaged").await.unwrap().is_none());
    assert!(inv.describe("sbx-missing").await.unwrap().is_none());
    let running = inv.describe("sbx-running").await.unwrap().unwrap();
    assert_eq!(running.status, Status::Running);
    assert_eq!(running.volume_name.as_deref(), Some("vol-proj-1"));
    assert_eq!(running.ports[0].host, "127.0.0.1");
    assert_eq!(running.ports[0].port, 41000);

    let found = inv
        .find(&Query {
            project_id: Some("proj-1".into()),
            statuses: Some(vec![Status::Running]),
            labels: BTreeMap::from([("env".into(), "dev".into())]),
        })
        .await
        .unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].id, "sbx-running");

    let never = inv.describe("sbx-never-started").await.unwrap().unwrap();
    assert_eq!(never.status, Status::Stopped);
    assert!(never.started_at.is_none());

    // Volume listing + size_bytes -1 -> None + fail-safe attachment when dangling fails
    let vols = inv
        .list_volumes(Some(&ListVolumesOptions {
            name_prefix: Some("proj-".into()),
            attached: None,
        }))
        .await
        .unwrap();
    assert_eq!(vols.len(), 2);
    assert!(
        vols.iter()
            .any(|v| v.name == "proj-active" && v.attached && v.size_bytes == Some(4096))
    );
    assert!(
        vols.iter()
            .any(|v| v.name == "proj-orphan" && !v.attached && v.size_bytes.is_none())
    );

    *fail_dangling.lock().unwrap() = true;
    let fail_safe = inv
        .list_volumes(Some(&ListVolumesOptions {
            name_prefix: Some("proj-".into()),
            attached: None,
        }))
        .await
        .unwrap();
    assert!(fail_safe.iter().all(|v| v.attached));

    // Live resource updates: disk_mb refused, Memory always pairs MemorySwap = 2 * Memory
    assert_eq!(
        inv.update_resources(
            "sbx-running",
            &SandboxResourcesPatch {
                disk_mb: Some(1024),
                ..SandboxResourcesPatch::default()
            }
        )
        .await
        .unwrap_err(),
        SandboxError::Unsupported
    );
    inv.update_resources(
        "sbx-running",
        &SandboxResourcesPatch {
            cpu: Some(1.5),
            memory_mb: Some(512),
            pids_limit: Some(256),
            ..SandboxResourcesPatch::default()
        },
    )
    .await
    .unwrap();
    let recorded = updates.lock().unwrap();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0]["NanoCPUs"], 1_500_000_000u64);
    assert_eq!(recorded[0]["Memory"], 512 * 1024 * 1024u64);
    assert_eq!(recorded[0]["MemorySwap"], 1024 * 1024 * 1024u64);
    assert_eq!(recorded[0]["PidsLimit"], 256);

    server.abort();
    let _ = std::fs::remove_dir_all(&sock_dir);
}
