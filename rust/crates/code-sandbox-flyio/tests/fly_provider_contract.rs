use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Path, Query as HttpQuery, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{delete, get, post},
};
use molecule_api::{
    code_sandbox::{
        DirEntryType, EgressFilterState, ExecOptions, ProviderCapability, SandboxCapability,
        SandboxConfig, SandboxError, SandboxIdleAction, SandboxProvider, SandboxResources, Status,
    },
    secrets::{Definitions, SecretValue},
};
use molecule_api_code_sandbox_flyio::{
    Config, FlySandbox, MAX_RETRY_DELAY_MS,
    egress::{
        EgressProbeContext, EgressProbeTarget, FlyNetworkPolicyPort, NetworkProtocol,
        build_egress_probe_command, describe_public_reach, extract_policy_id, extract_policy_ports,
        format_egress_probe_target, parse_egress_allowed_ports, parse_egress_probe_targets,
        unexpected_policy_ports, verdict_for_probe_exit,
    },
    exec::{
        FlyExecResponse, INDETERMINATE_EXIT_CODE, is_transient_exec_precondition, to_exec_result,
    },
    flycast::{
        FlyPrivateService, assert_private_routes_for_env, decode_private_routes,
        encode_private_routes, merge_egress_ports, parse_private_services,
    },
    ids::{
        app_name_for_project, app_name_namespace, is_failed_state, is_machine_warming_up,
        map_machine_state, parse_sandbox_id, to_sandbox_id, workspace_volume_name,
    },
    is_retryable_status, normalize_api_url, retry_delay,
    utilities::{render_env_exports, shell_quote},
};
use serde_json::{Value, json};

#[test]
fn fly_ids_egress_flycast_and_utilities_contract() {
    // IDs and app/volume naming.
    assert_eq!(
        to_sandbox_id("my-app", "deadbeef001122"),
        "my-app:deadbeef001122"
    );
    assert_eq!(
        parse_sandbox_id("my-app:deadbeef001122").unwrap(),
        ("my-app", "deadbeef001122")
    );
    assert!(parse_sandbox_id("bare-id").is_err());
    assert!(parse_sandbox_id(":missing-app").is_err());
    assert!(parse_sandbox_id("missing-machine:").is_err());

    let ns = app_name_namespace("Mol_Sandbox");
    assert_eq!(ns.prefix, "mol-sandbox");
    assert_eq!(
        app_name_for_project("mol-sandbox", "Proj_123").unwrap(),
        "mol-sandbox-proj-123"
    );
    let long_id = "a".repeat(80);
    let hashed = app_name_for_project("mol-sandbox", &long_id).unwrap();
    assert!(hashed.len() <= 63);
    assert!(hashed.starts_with("mol-sandbox-"));
    assert_eq!(hashed.len(), "mol-sandbox-".len() + 20);
    assert!(app_name_for_project("mol-sandbox", "!!!").is_err());

    let short_vol = workspace_volume_name("mol-abc");
    assert_eq!(short_vol, "mol_abc");
    let long_vol = workspace_volume_name("mol-project-workspace-volume-with-long-name");
    assert_eq!(long_vol.len(), 30);

    assert_eq!(map_machine_state("started"), Status::Running);
    assert_eq!(map_machine_state("suspended"), Status::Sleeping);
    assert_eq!(map_machine_state("starting"), Status::Creating);
    assert_eq!(map_machine_state("failed"), Status::Stopped);
    assert!(is_failed_state("failed"));
    assert!(is_failed_state("launch_failed"));
    assert!(!is_failed_state("stopped"));
    assert!(is_machine_warming_up(Some("started")));
    assert!(is_machine_warming_up(Some("starting")));
    assert!(is_machine_warming_up(Some("replacing")));
    assert!(!is_machine_warming_up(Some("stopped")));
    assert!(!is_machine_warming_up(None));

    // URL normalization, retry status, and Retry-After capping.
    assert_eq!(
        normalize_api_url(None).unwrap(),
        "https://api.machines.dev/v1"
    );
    assert_eq!(
        normalize_api_url(Some("http://_api.internal:4280")).unwrap(),
        "http://_api.internal:4280/v1"
    );
    assert_eq!(
        normalize_api_url(Some("https://proxy.example/custom/")).unwrap(),
        "https://proxy.example/custom"
    );
    assert!(normalize_api_url(Some("not-a-url")).is_err());

    assert!(is_retryable_status(0));
    assert!(is_retryable_status(429));
    assert!(is_retryable_status(503));
    assert!(!is_retryable_status(404));
    assert_eq!(retry_delay(1, Some("2")), Duration::from_secs(2));
    assert_eq!(
        retry_delay(1, Some("999")),
        Duration::from_millis(MAX_RETRY_DELAY_MS)
    );
    assert_eq!(retry_delay(1, None), Duration::from_secs(1));
    assert_eq!(retry_delay(2, None), Duration::from_secs(2));

    // Shell quoting and env export validation.
    assert_eq!(shell_quote("it's safe"), "'it'\\''s safe'");
    let valid_env = BTreeMap::from([("NODE_ENV".into(), "test's".into())]);
    assert_eq!(
        render_env_exports(Some(&valid_env)).unwrap(),
        vec!["export NODE_ENV='test'\\''s'"]
    );
    let bad_env = BTreeMap::from([("BAD-NAME".into(), "1".into())]);
    assert!(render_env_exports(Some(&bad_env)).is_err());

    // Egress parsing, policy extraction, drift detection, and verdicts.
    let ports = parse_egress_allowed_ports(Some("tcp:3128, udp:53, 8080"))
        .unwrap()
        .unwrap();
    assert_eq!(
        ports,
        vec![
            FlyNetworkPolicyPort {
                protocol: NetworkProtocol::Tcp,
                port: 3128
            },
            FlyNetworkPolicyPort {
                protocol: NetworkProtocol::Udp,
                port: 53
            },
            FlyNetworkPolicyPort {
                protocol: NetworkProtocol::Tcp,
                port: 8080
            },
        ]
    );
    assert!(parse_egress_allowed_ports(Some("   ")).unwrap().is_none());
    assert!(parse_egress_allowed_ports(Some("icmp:80")).is_err());

    let targets = parse_egress_probe_targets(Some(
        "1.1.1.1:443, example.com:443, [2606:4700:4700::1111]:443",
    ));
    assert_eq!(targets.len(), 2);
    assert_eq!(
        format_egress_probe_target(&EgressProbeTarget {
            host: "2606:4700:4700::1111".into(),
            port: 443
        }),
        "[2606:4700:4700::1111]:443"
    );
    assert!(build_egress_probe_command(&targets, 3000).starts_with("node -e '"));

    let policy_list = json!({
        "policies": [{
            "id": "pol-123",
            "name": "molecule-sandbox-egress",
            "rules": [{
                "action": "allow",
                "direction": "egress",
                "ports": [
                    {"protocol": "tcp", "port": 3128},
                    {"protocol": "tcp", "port": 443}
                ]
            }]
        }]
    });
    assert_eq!(
        extract_policy_id(&policy_list, "molecule-sandbox-egress").as_deref(),
        Some("pol-123")
    );
    let applied = extract_policy_ports(&policy_list, "molecule-sandbox-egress").unwrap();
    let intended = vec![FlyNetworkPolicyPort {
        protocol: NetworkProtocol::Tcp,
        port: 3128,
    }];
    assert_eq!(
        unexpected_policy_ports(Some(&applied), Some(&intended)),
        vec![FlyNetworkPolicyPort {
            protocol: NetworkProtocol::Tcp,
            port: 443
        }]
    );
    assert!(
        describe_public_reach(Some(&[FlyNetworkPolicyPort {
            protocol: NetworkProtocol::Udp,
            port: 53
        }]))
        .is_empty()
    );
    assert!(describe_public_reach(Some(&intended)).contains("tcp/3128"));

    // Drift outranks blocked exit code 0.
    let drift_verdict = verdict_for_probe_exit(
        0,
        &EgressProbeContext {
            app: "probe-app".into(),
            targets: targets.clone(),
            policy_ports: Some(intended.clone()),
            applied_policy_ports: Some(applied),
        },
    );
    assert_eq!(drift_verdict.state, EgressFilterState::Open);

    let blocked_verdict = verdict_for_probe_exit(
        0,
        &EgressProbeContext {
            app: "probe-app".into(),
            targets: targets.clone(),
            policy_ports: Some(intended.clone()),
            applied_policy_ports: Some(intended),
        },
    );
    assert_eq!(blocked_verdict.state, EgressFilterState::Filtered);

    let inconclusive = verdict_for_probe_exit(
        127,
        &EgressProbeContext {
            app: "probe-app".into(),
            targets,
            policy_ports: None,
            applied_policy_ports: None,
        },
    );
    assert_eq!(inconclusive.state, EgressFilterState::Inconclusive);

    // Flycast parsing, unioning, route encoding, and env validation.
    let services = parse_private_services(Some("molecule-pg-tenant:5432, molecule-api:3129"))
        .unwrap()
        .unwrap();
    assert_eq!(services.len(), 2);
    let merged = merge_egress_ports(
        Some(&[FlyNetworkPolicyPort {
            protocol: NetworkProtocol::Udp,
            port: 53,
        }]),
        Some(&services),
    )
    .unwrap();
    assert_eq!(merged.len(), 3);
    assert!(merge_egress_ports(None, Some(&services)).is_none());

    let routes = BTreeMap::from([("molecule-pg-tenant".into(), "fdaa:0:1::3".into())]);
    let encoded = encode_private_routes(&routes);
    assert_eq!(decode_private_routes(Some(&encoded)), routes);

    let ok_env = BTreeMap::from([(
        "DATABASE_URL".into(),
        "postgres://u:p@molecule-pg-tenant.flycast:5432/db".into(),
    )]);
    assert!(assert_private_routes_for_env(Some(&ok_env), Some(&services)).is_ok());
    let wrong_port_env = BTreeMap::from([(
        "DATABASE_URL".into(),
        "postgres://u:p@molecule-pg-tenant.flycast:5433/db".into(),
    )]);
    assert!(assert_private_routes_for_env(Some(&wrong_port_env), Some(&services)).is_err());
    let undeclared_env = BTreeMap::from([(
        "DATABASE_URL".into(),
        "postgres://u:p@secret-db.flycast:5432/db".into(),
    )]);
    assert!(assert_private_routes_for_env(Some(&undeclared_env), Some(&services)).is_err());

    // Exec response normalization + 412 precondition classification.
    assert_eq!(
        to_exec_result(FlyExecResponse {
            stdout: Some("ok".into()),
            stderr: None,
            exit_code: Some(0),
            exit_signal: None,
        })
        .exit_code,
        0
    );
    assert_eq!(
        to_exec_result(FlyExecResponse {
            stdout: None,
            stderr: None,
            exit_code: None,
            exit_signal: Some(9),
        })
        .exit_code,
        137
    );
    assert_eq!(
        to_exec_result(FlyExecResponse {
            stdout: None,
            stderr: Some("Unhandled rejection: Rejection([PayloadTooLarge])".into()),
            exit_code: Some(0),
            exit_signal: None,
        })
        .exit_code,
        INDETERMINATE_EXIT_CODE
    );
    assert!(is_transient_exec_precondition(
        412,
        "failed_precondition: exec request failed: EOF",
        Some("stopped")
    ));
    assert!(is_transient_exec_precondition(
        412,
        "failed_precondition: machine not running",
        Some("starting")
    ));
    assert!(!is_transient_exec_precondition(
        412,
        "failed_precondition: machine not running",
        Some("stopped")
    ));

    // Secret definitions.
    let defs = Definitions::default();
    FlySandbox::register_secrets(&defs);
    assert!(defs.get("FLY_API_TOKEN").is_some_and(|d| !d.required));
    assert!(defs.get("FLY_ACCESS_TOKEN").is_some_and(|d| !d.required));
}

#[derive(Default)]
struct StubState {
    apps: Mutex<BTreeMap<String, Value>>,
    policies: Mutex<BTreeMap<String, Vec<Value>>>,
    ip_assignments: Mutex<BTreeMap<String, Vec<Value>>>,
    machines: Mutex<BTreeMap<(String, String), Value>>,
    machine_create_attempts: AtomicUsize,
    exec_attempts: AtomicUsize,
    recorded_ops: Mutex<Vec<String>>,
    files: Mutex<BTreeMap<String, String>>,
    drift_policy: Mutex<bool>,
}

async fn start_stub() -> (String, Arc<StubState>, tokio::task::JoinHandle<()>) {
    let state = Arc::new(StubState::default());
    let app = Router::new()
        .route(
            "/v1/apps",
            post(|State(st): State<Arc<StubState>>, Json(body): Json<Value>| async move {
                let name = body["name"].as_str().unwrap().to_owned();
                st.recorded_ops.lock().unwrap().push(format!("POST /apps {name}"));
                st.apps.lock().unwrap().insert(name.clone(), body);
                (StatusCode::CREATED, Json(json!({"name": name})))
            }),
        )
        .route(
            "/v1/apps/{app}",
            get(|State(st): State<Arc<StubState>>, Path(app): Path<String>| async move {
                if let Some(found) = st.apps.lock().unwrap().get(&app).cloned() {
                    (StatusCode::OK, Json(found)).into_response()
                } else {
                    StatusCode::NOT_FOUND.into_response()
                }
            })
            .delete(|State(st): State<Arc<StubState>>, Path(app): Path<String>| async move {
                st.recorded_ops.lock().unwrap().push(format!("DELETE /apps/{app}"));
                st.apps.lock().unwrap().remove(&app);
                StatusCode::ACCEPTED
            }),
        )
        .route(
            "/v1/apps/{app}/network_policies",
            get(|State(st): State<Arc<StubState>>, Path(app): Path<String>| async move {
                let mut list = st.policies.lock().unwrap().get(&app).cloned().unwrap_or_default();
                if *st.drift_policy.lock().unwrap()
                    && let Some(first) = list.first_mut()
                {
                    first["rules"][0]["ports"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!({"protocol": "tcp", "port": 9999}));
                }
                Json(Value::Array(list))
            })
            .post(
                |State(st): State<Arc<StubState>>, Path(app): Path<String>, Json(mut body): Json<Value>| async move {
                    if body.get("id").is_none() {
                        body["id"] = json!("pol-1");
                    }
                    st.recorded_ops
                        .lock()
                        .unwrap()
                        .push(format!("POST /apps/{app}/network_policies"));
                    st.policies.lock().unwrap().insert(app, vec![body.clone()]);
                    Json(body)
                },
            ),
        )
        .route(
            "/v1/apps/{app}/ip_assignments",
            get(|State(st): State<Arc<StubState>>, Path(app): Path<String>| async move {
                let ips = st
                    .ip_assignments
                    .lock()
                    .unwrap()
                    .get(&app)
                    .cloned()
                    .unwrap_or_default();
                Json(json!({ "ips": ips }))
            })
            .post(
                |State(st): State<Arc<StubState>>, Path(app): Path<String>, Json(body): Json<Value>| async move {
                    let net = body["network"].as_str().unwrap_or("").to_owned();
                    let ip = format!("fdaa:0:1::{net}");
                    let entry = json!({
                        "ip": ip,
                        "network": { "name": net, "org_slug": "rust-org" }
                    });
                    st.ip_assignments
                        .lock()
                        .unwrap()
                        .entry(app.clone())
                        .or_default()
                        .push(entry.clone());
                    st.recorded_ops
                        .lock()
                        .unwrap()
                        .push(format!("POST /apps/{app}/ip_assignments"));
                    Json(entry)
                },
            ),
        )
        .route(
            "/v1/apps/{app}/ip_assignments/{ip}",
            delete(
                |State(st): State<Arc<StubState>>, Path((app, ip)): Path<(String, String)>| async move {
                    st.recorded_ops
                        .lock()
                        .unwrap()
                        .push(format!("DELETE /apps/{app}/ip_assignments/{ip}"));
                    if let Some(list) = st.ip_assignments.lock().unwrap().get_mut(&app) {
                        list.retain(|item| item["ip"].as_str() != Some(ip.as_str()));
                    }
                    StatusCode::NO_CONTENT
                },
            ),
        )
        .route(
            "/v1/apps/{app}/volumes",
            get(|| async { Json(json!([])) }).post(
                |State(st): State<Arc<StubState>>, Path(app): Path<String>, Json(body): Json<Value>| async move {
                    st.recorded_ops
                        .lock()
                        .unwrap()
                        .push(format!("POST /apps/{app}/volumes"));
                    Json(json!({
                        "id": "vol_001",
                        "name": body["name"],
                        "state": "created",
                        "size_gb": body["size_gb"]
                    }))
                },
            ),
        )
        .route(
            "/v1/apps/{app}/machines",
            get(|State(st): State<Arc<StubState>>, Path(app): Path<String>| async move {
                let list: Vec<Value> = st
                    .machines
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|((a, _), _)| a == &app)
                    .map(|(_, v)| v.clone())
                    .collect();
                Json(Value::Array(list))
            })
            .post(
                |State(st): State<Arc<StubState>>, Path(app): Path<String>, Json(body): Json<Value>| async move {
                    let n = st.machine_create_attempts.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        // Simulate Fly app-propagation 404 on first POST /machines.
                        return (StatusCode::NOT_FOUND, Json(json!({"error": "app not found"})))
                            .into_response();
                    }
                    let id = format!("aabbccddee00{:02x}", n);
                    let machine = json!({
                        "id": id,
                        "name": format!("m-{n}"),
                        "state": "starting",
                        "region": body["region"],
                        "config": body["config"],
                        "created_at": "2026-12-11T00:00:00Z",
                        "events": [{"type": "start", "timestamp": 1_700_000_000_000_i64}]
                    });
                    st.machines
                        .lock()
                        .unwrap()
                        .insert((app, id), machine.clone());
                    (StatusCode::OK, Json(machine)).into_response()
                },
            ),
        )
        .route(
            "/v1/apps/{app}/machines/{id}",
            get(
                |State(st): State<Arc<StubState>>, Path((app, id)): Path<(String, String)>| async move {
                    if id == "50000000000000" {
                        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                    }
                    if id == "dddddddddddddd" {
                        return Json(json!({
                            "id": id,
                            "state": "destroyed",
                            "config": {}
                        }))
                        .into_response();
                    }
                    if let Some(m) = st.machines.lock().unwrap().get(&(app, id)).cloned() {
                        Json(m).into_response()
                    } else {
                        StatusCode::NOT_FOUND.into_response()
                    }
                },
            )
            .post(
                |State(st): State<Arc<StubState>>,
                 Path((app, id)): Path<(String, String)>,
                 Json(body): Json<Value>| async move {
                    st.recorded_ops
                        .lock()
                        .unwrap()
                        .push(format!("POST /apps/{app}/machines/{id}"));
                    if let Some(m) = st.machines.lock().unwrap().get_mut(&(app, id)) {
                        m["config"] = body["config"].clone();
                    }
                    StatusCode::OK.into_response()
                },
            )
            .delete(
                |State(st): State<Arc<StubState>>, Path((app, id)): Path<(String, String)>| async move {
                    st.recorded_ops
                        .lock()
                        .unwrap()
                        .push(format!("DELETE /apps/{app}/machines/{id}"));
                    st.machines.lock().unwrap().remove(&(app, id));
                    StatusCode::OK
                },
            ),
        )
        .route(
            "/v1/apps/{app}/machines/{id}/wait",
            get(
                |State(st): State<Arc<StubState>>, Path((app, id)): Path<(String, String)>| async move {
                    if let Some(m) = st.machines.lock().unwrap().get_mut(&(app, id)) {
                        m["state"] = json!("started");
                    }
                    Json(json!({"ok": true}))
                },
            ),
        )
        .route(
            "/v1/apps/{app}/machines/{id}/start",
            post(
                |State(st): State<Arc<StubState>>, Path((app, id)): Path<(String, String)>| async move {
                    if let Some(m) = st.machines.lock().unwrap().get_mut(&(app, id)) {
                        m["state"] = json!("starting");
                    }
                    Json(json!({"ok": true}))
                },
            ),
        )
        .route(
            "/v1/apps/{app}/machines/{id}/stop",
            post(
                |State(st): State<Arc<StubState>>, Path((app, id)): Path<(String, String)>| async move {
                    if let Some(m) = st.machines.lock().unwrap().get_mut(&(app, id)) {
                        m["state"] = json!("stopped");
                    }
                    Json(json!({"ok": true}))
                },
            ),
        )
        .route(
            "/v1/apps/{app}/machines/{id}/suspend",
            post(
                |State(st): State<Arc<StubState>>, Path((app, id)): Path<(String, String)>| async move {
                    if let Some(m) = st.machines.lock().unwrap().get_mut(&(app, id)) {
                        m["state"] = json!("suspended");
                    }
                    Json(json!({"ok": true}))
                },
            ),
        )
        .route(
            "/v1/apps/{app}/machines/{id}/exec",
            post(
                |State(st): State<Arc<StubState>>,
                 Path((_app, _id)): Path<(String, String)>,
                 Json(body): Json<Value>| async move {
                    let cmd = body["command"]
                        .as_array()
                        .and_then(|a| a.get(2))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if cmd.contains("net.connect") {
                        return Json(json!({"stdout": "", "stderr": "", "exit_code": 0}))
                            .into_response();
                    }
                    let attempt = st.exec_attempts.fetch_add(1, Ordering::SeqCst);
                    if attempt == 0 {
                        let mut headers = HeaderMap::new();
                        headers.insert("retry-after", "0".parse().unwrap());
                        return (StatusCode::TOO_MANY_REQUESTS, headers, "rate limited")
                            .into_response();
                    }
                    if attempt == 1 {
                        return (
                            StatusCode::PRECONDITION_FAILED,
                            Json(json!({"error": "failed_precondition: exec request failed: EOF"})),
                        )
                            .into_response();
                    }
                    if cmd.contains("ls -la") {
                        let out = concat!(
                            "total 8\n",
                            "drwxr-xr-x 2 root root 4096 1700000000 .\n",
                            "drwxr-xr-x 2 root root 4096 1700000000 ..\n",
                            "drwxr-xr-x 2 root root 4096 1700000000 src\n",
                            "-rw-r--r-- 1 root root 42 1700000000 index.ts\n",
                            "lrwxrwxrwx 1 root root 8 1700000000 link -> index.ts\n"
                        );
                        return Json(json!({"stdout": out, "stderr": "", "exit_code": 0}))
                            .into_response();
                    }
                    if cmd.contains("base64 -d >") {
                        st.files
                            .lock()
                            .unwrap()
                            .insert("/workspace/hello.txt".into(), "hello fly".into());
                        return Json(json!({"stdout": "", "stderr": "", "exit_code": 0}))
                            .into_response();
                    }
                    if cmd.contains("cat '/workspace/hello.txt'") {
                        let text = st
                            .files
                            .lock()
                            .unwrap()
                            .get("/workspace/hello.txt")
                            .cloned()
                            .unwrap_or_default();
                        return Json(json!({"stdout": text, "stderr": "", "exit_code": 0}))
                            .into_response();
                    }
                    if cmd.contains("rm -rf") {
                        st.files.lock().unwrap().remove("/workspace/hello.txt");
                        return Json(json!({"stdout": "", "stderr": "", "exit_code": 0}))
                            .into_response();
                    }
                    Json(json!({"stdout": "ran-ok\n", "stderr": "", "exit_code": 0}))
                        .into_response()
                },
            ),
        )
        .route(
            "/v1/orgs/{org}/machines",
            get(
                |State(st): State<Arc<StubState>>,
                 HttpQuery(params): HttpQuery<BTreeMap<String, String>>| async move {
                    if !params.contains_key("cursor") {
                        let first: Vec<Value> = st
                            .machines
                            .lock()
                            .unwrap()
                            .iter()
                            .map(|((app, _), m)| {
                                let mut obj = m.clone();
                                obj["app_name"] = json!(app);
                                obj
                            })
                            .collect();
                        Json(json!({"machines": first, "next_cursor": "page2"}))
                    } else {
                        Json(json!({"machines": [], "next_cursor": ""}))
                    }
                },
            ),
        )
        .with_state(state.clone());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let handle = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (endpoint, state, handle)
}

#[tokio::test]
async fn fly_provider_lifecycle_retries_exec_and_egress_contract() {
    let (endpoint, state, server) = start_stub().await;
    let mut config = Config::for_org("rust-org", "mol-sandbox");
    config.endpoint = endpoint;
    config.request_gap = Duration::ZERO;
    config.retry_base_delay = Duration::from_millis(5);
    config.egress_allowed_ports = Some(vec![
        FlyNetworkPolicyPort {
            protocol: NetworkProtocol::Tcp,
            port: 3128,
        },
        FlyNetworkPolicyPort {
            protocol: NetworkProtocol::Udp,
            port: 53,
        },
    ]);
    config.private_services = Some(vec![FlyPrivateService {
        app: "molecule-pg-tenant".into(),
        port: 5432,
    }]);

    let provider = FlySandbox::new(&SecretValue::new("rust-fly-token"), config).unwrap();
    assert_eq!(SandboxProvider::name(&provider), "flyio");
    assert!(
        provider
            .hosting_capabilities()
            .unwrap()
            .can_host_production()
    );
    assert_eq!(provider.default_idle_action(), Some(SandboxIdleAction::Off));
    assert!(provider.supports(ProviderCapability::VerifyEgress));
    assert!(provider.supports(ProviderCapability::Find));
    assert!(!provider.supports(ProviderCapability::CreateVolume));

    // Undeclared .flycast env fails before touching Fly API.
    let bad_create = provider
        .create(SandboxConfig {
            project_id: "proj-1".into(),
            env: Some(BTreeMap::from([(
                "DATABASE_URL".into(),
                "postgres://u:p@undeclared-db.flycast:5432/app".into(),
            )])),
            ..SandboxConfig::default()
        })
        .await;
    assert!(matches!(
        bad_create,
        Err(SandboxError::InvalidConfiguration)
    ));

    // Full per-project create: app + policy (with 5432 unioned) + Flycast IP + volume + retry 404 + wait.
    let sandbox = provider
        .create(SandboxConfig {
            project_id: "proj-1".into(),
            volume_name: Some("vol-proj-1".into()),
            env: Some(BTreeMap::from([(
                "DATABASE_URL".into(),
                "postgres://u:p@molecule-pg-tenant.flycast:5432/app".into(),
            )])),
            resources: Some(SandboxResources {
                cpu: 2.0,
                cpu_kind: None,
                memory_mb: 2048,
                disk_mb: 2500,
                pids_limit: None,
            }),
            ..SandboxConfig::default()
        })
        .await
        .unwrap();
    assert_eq!(sandbox.status(), Status::Running);
    assert_eq!(
        sandbox.preview_url().as_deref(),
        Some("https://mol-sandbox-proj-1.fly.dev")
    );
    assert!(sandbox.supports(SandboxCapability::SetIdleAction));
    assert!(!sandbox.supports(SandboxCapability::Spawn));

    // Policy applied with private service port 5432 unioned in.
    {
        let policies = state.policies.lock().unwrap();
        let ports = extract_policy_ports(
            &policies["mol-sandbox-proj-1"][0],
            "molecule-sandbox-egress",
        )
        .unwrap_or_else(|| {
            extract_policy_ports(
                &Value::Array(policies["mol-sandbox-proj-1"].clone()),
                "molecule-sandbox-egress",
            )
            .unwrap()
        });
        assert!(ports.contains(&FlyNetworkPolicyPort {
            protocol: NetworkProtocol::Tcp,
            port: 5432
        }));
    }

    // Absence vs failure contract on get(): malformed / 404 / destroyed -> Ok(None), 500 -> Err.
    assert!(provider.get("bad-id").await.unwrap().is_none());
    assert!(
        provider
            .get("mol-sandbox-proj-1:00000000000000")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        provider
            .get("mol-sandbox-proj-1:dddddddddddddd")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        provider
            .get("mol-sandbox-proj-1:50000000000000")
            .await
            .is_err()
    );
    assert!(provider.get(sandbox.id()).await.unwrap().is_some());

    // list() paginates across /orgs/{org}/machines.
    let listed = provider.list("user-1").await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id(), sandbox.id());

    // exec retries 429 (Retry-After: 0) AND 412 EOF, then succeeds.
    let exec_res = sandbox
        .exec(
            "echo ok",
            Some(ExecOptions {
                timeout: Some(5_000),
                ..ExecOptions::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(exec_res.exit_code, 0);
    assert_eq!(exec_res.stdout, "ran-ok\n");

    // File operations: write, read, readDir (including symlink + filtering . / ..), delete.
    sandbox
        .write_file("/workspace/hello.txt", "hello fly")
        .await
        .unwrap();
    assert_eq!(
        sandbox.read_file("/workspace/hello.txt").await.unwrap(),
        "hello fly"
    );
    let entries = sandbox.read_dir("/workspace").await.unwrap();
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0].name, "src");
    assert_eq!(entries[0].entry_type, DirEntryType::Directory);
    assert_eq!(entries[1].name, "index.ts");
    assert_eq!(entries[1].size, Some(42));
    assert_eq!(entries[2].name, "link");
    assert_eq!(entries[2].symlink_target.as_deref(), Some("index.ts"));
    sandbox.delete_file("/workspace/hello.txt").await.unwrap();

    // sleep (suspend) -> wake (start + wait) -> stop -> set_idle_action (skip_launch when stopped).
    sandbox.sleep().await.unwrap();
    assert_eq!(sandbox.status(), Status::Sleeping);
    sandbox.wake().await.unwrap();
    assert_eq!(sandbox.status(), Status::Running);
    sandbox
        .set_idle_action(SandboxIdleAction::Suspend)
        .await
        .unwrap();
    assert_eq!(sandbox.status(), Status::Running);
    sandbox.stop().await.unwrap();
    assert_eq!(sandbox.status(), Status::Stopped);

    // verify_egress: filtered when policy matches, open when policy drifted.
    let filtered = provider.verify_egress().await.unwrap();
    assert_eq!(filtered.state, EgressFilterState::Filtered);
    *state.drift_policy.lock().unwrap() = true;
    let drifted = provider.verify_egress().await.unwrap();
    assert_eq!(drifted.state, EgressFilterState::Open);
    *state.drift_policy.lock().unwrap() = false;

    // destroy: deletes Machine, deletes per-project app, validates network & releases Flycast IP.
    provider.destroy(sandbox.id()).await.unwrap();
    assert!(
        state
            .ip_assignments
            .lock()
            .unwrap()
            .get("molecule-pg-tenant")
            .unwrap()
            .is_empty()
    );
    assert!(
        !state
            .apps
            .lock()
            .unwrap()
            .contains_key("mol-sandbox-proj-1")
    );

    server.abort();
}
