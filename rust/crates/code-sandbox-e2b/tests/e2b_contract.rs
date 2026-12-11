use std::{collections::BTreeMap, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{OriginalUri, Query as QueryParams, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, patch, post},
};
use molecule_api::{
    bond::Registry,
    code_sandbox::{
        EgressFilterState, Query, SANDBOX_INVENTORY, SandboxError, SandboxInventory, Status,
    },
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_code_sandbox_e2b::{
    CreateSandbox, E2b, E2bConfig, EgressProbeCodes, HOSTING_CAPABILITIES, NON_PUBLIC_IPV4_CIDRS,
    classify_egress_probe,
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};
use uuid::Uuid;

struct Call {
    target: String,
    method: Method,
    headers: HeaderMap,
    params: BTreeMap<String, String>,
    body: Value,
}

fn sandbox(id: &str, project: &str, state: &str) -> Value {
    json!({
        "sandboxID":id,"templateID":"rust-template","startedAt":"2026-01-02T03:04:05.001Z",
        "state":state,"metadata":{"projectId":project,"purpose":"rust-conformance"},
        "volumeMounts":[{"name":"rust-volume","path":"/workspace/project"}]
    })
}

async fn vendor(
    State(observed): State<mpsc::UnboundedSender<Call>>,
    OriginalUri(uri): OriginalUri,
    QueryParams(params): QueryParams<BTreeMap<String, String>>,
    method: Method,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let path = uri.path();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    let reply = match (path, &method) {
        ("/api/v2/sandboxes", &Method::POST) => Json(json!({
            "sandboxID":"rust-created","envdVersion":"1.0.0","envdAccessToken":"rust-guest-secret"
        }))
        .into_response(),
        ("/api/v2/sandboxes", &Method::GET)
            if params
                .get("metadata")
                .is_some_and(|m| m.contains("rust-stale-cursor")) =>
        {
            ([("x-next-token", "rust-stale")], Json(json!([]))).into_response()
        }
        ("/api/v2/sandboxes", &Method::GET)
            if params
                .get("nextToken")
                .is_some_and(|cursor| cursor == "rust-next+1") =>
        {
            Json(json!([sandbox(
                "rust-running",
                "rust-conformance",
                "running"
            )]))
            .into_response()
        }
        ("/api/v2/sandboxes", &Method::GET) => (
            [("x-next-token", "rust-next+1")],
            Json(json!([
                sandbox("rust-paused", "rust-conformance", "paused"),
                sandbox("rust-unrelated", "rust-other-project", "running")
            ])),
        )
            .into_response(),
        ("/api/sandboxes/rust%2Fpaused", &Method::GET) => {
            Json(sandbox("rust/paused", "rust-conformance", "paused")).into_response()
        }
        ("/api/sandboxes/rust-missing", _) => StatusCode::NOT_FOUND.into_response(),
        ("/api/sandboxes/rust-created", &Method::DELETE) => StatusCode::NO_CONTENT.into_response(),
        ("/api/sandboxes/rust-created/pause", &Method::POST) => {
            StatusCode::NO_CONTENT.into_response()
        }
        ("/api/sandboxes/rust-already-paused/pause", &Method::POST) => {
            StatusCode::CONFLICT.into_response()
        }
        ("/api/sandboxes/rust-missing/pause", &Method::POST) => {
            StatusCode::NOT_FOUND.into_response()
        }
        ("/api/sandboxes/rust-created/connect", &Method::POST) => Json(json!({
            "sandboxID": "rust-created",
            "domain": "e2b.app",
            "envdVersion": "1.0.0"
        }))
        .into_response(),
        ("/api/sandboxes/rust-missing/connect", &Method::POST) => {
            StatusCode::NOT_FOUND.into_response()
        }
        ("/api/sandboxes/rust-created/timeout", &Method::POST) => {
            StatusCode::NO_CONTENT.into_response()
        }
        ("/api/sandboxes/rust-created/network", &Method::PATCH) => {
            StatusCode::NO_CONTENT.into_response()
        }
        _ => (StatusCode::FORBIDDEN, "rust-credential-echo").into_response(),
    };
    observed
        .send(Call {
            target: path.to_owned(),
            method,
            headers,
            params,
            body,
        })
        .unwrap();
    reply
}

async fn fixture() -> (
    Arc<E2b>,
    mpsc::UnboundedReceiver<Call>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, calls) = mpsc::unbounded_channel();
    let router = Router::new()
        .route("/api/v2/sandboxes", get(vendor).post(vendor))
        .route("/api/sandboxes/{id}", get(vendor).delete(vendor))
        .route("/api/sandboxes/{id}/pause", post(vendor))
        .route("/api/sandboxes/{id}/connect", post(vendor))
        .route("/api/sandboxes/{id}/timeout", post(vendor))
        .route("/api/sandboxes/{id}/network", patch(vendor))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/api", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let provider = E2b::new(
        "rust-e2b-fixture",
        E2bConfig {
            base_url,
            ..E2bConfig::default()
        },
    )
    .unwrap();
    (Arc::new(provider), calls, server)
}

#[tokio::test]
async fn e2b_inventory_is_passive_and_exactly_scopes_all_cursor_pages() {
    let (provider, mut calls, server) = fixture().await;
    let registry = Registry::default();
    assert!(
        registry
            .bond_named(SANDBOX_INVENTORY, "e2b", provider)
            .is_none()
    );
    let provider = registry.require_named(SANDBOX_INVENTORY, "e2b").unwrap();
    let found = provider.describe("rust/paused").await.unwrap().unwrap();
    assert_eq!(found.status, Status::Sleeping);
    assert_eq!(found.created_at, found.started_at);
    assert_eq!(found.volume_name.as_deref(), Some("rust-volume"));
    assert_eq!(found.project_id.as_deref(), Some("rust-conformance"));
    assert!(found.ports.is_empty());
    assert_eq!(
        calls.try_recv().unwrap().target,
        "/api/sandboxes/rust%2Fpaused"
    );
    assert!(provider.describe("rust-missing").await.unwrap().is_none());
    assert_eq!(calls.try_recv().unwrap().method, Method::GET);
    let error = provider.describe("rust-denied").await.unwrap_err();
    assert_eq!(error, SandboxError::Transport(HttpError::Rejected(403)));
    assert!(!format!("{error:?}").contains("rust-credential-echo"));
    calls.try_recv().unwrap();
    let query = Query {
        project_id: Some("rust-conformance".to_owned()),
        statuses: Some(vec![Status::Running]),
        labels: BTreeMap::from([("purpose".to_owned(), "rust-conformance".to_owned())]),
    };
    let result = provider.find(&query).await.unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].id, "rust-running");
    let first = calls.try_recv().unwrap();
    assert_eq!(first.method, Method::GET);
    assert_eq!(first.headers["x-api-key"], "rust-e2b-fixture");
    assert_eq!(
        first.params["metadata"],
        "purpose=rust-conformance&projectId=rust-conformance"
    );
    assert!(!first.params.contains_key("nextToken"));
    let next = calls.try_recv().unwrap();
    assert_eq!(next.params["nextToken"], "rust-next+1");
    assert_eq!(next.params["metadata"], first.params["metadata"]);
    let query = Query {
        project_id: Some("rust-stale-cursor".to_owned()),
        ..Query::default()
    };
    assert_eq!(
        provider.find(&query).await.unwrap_err(),
        SandboxError::RepeatedPage
    );
    server.abort();
}

#[tokio::test]
async fn e2b_create_uses_an_idempotency_key_and_private_default_network() {
    let (provider, mut calls, server) = fixture().await;
    let mut options = CreateSandbox {
        project_id: "rust-conformance".to_owned(),
        template_id: Some("rust-template".to_owned()),
        env: BTreeMap::from([(
            "TEST_VALUE".to_owned(),
            SecretValue::new("rust-private-value"),
        )]),
        labels: BTreeMap::from([("projectId".to_owned(), "rust-overridden".to_owned())]),
        volume_name: Some("rust-volume".to_owned()),
        ..CreateSandbox::default()
    };
    assert_eq!(
        provider.create(&options, "rust-retry-1").await.unwrap_err(),
        SandboxError::MissingVolumeMount
    );
    assert!(calls.try_recv().is_err());
    options.volume_mount_path = Some("/workspace/project".to_owned());
    let created = provider.create(&options, "rust-retry-1").await.unwrap();
    assert!(!format!("{created:?}").contains("rust-guest-secret"));
    assert!(!format!("{options:?}").contains("rust-private-value"));
    assert_eq!(created.id, "rust-created");
    let call = calls.try_recv().unwrap();
    assert_eq!(call.headers["idempotency-key"], "rust-retry-1");
    assert_eq!(
        call.body,
        json!({
            "templateID":"rust-template","timeout":3600,"metadata":{"projectId":"rust-conformance"},
            "envVars":{"TEST_VALUE":"rust-private-value"},"allow_internet_access":false,
            "network":{"allowPublicTraffic":false},"autoPause":true,"autoPauseMemory":true,
            "autoResume":{"enabled":false},"volumeMounts":[{"name":"rust-volume","path":"/workspace/project"}]
        })
    );
    provider.destroy(&created.id).await.unwrap();
    assert_eq!(calls.try_recv().unwrap().method, Method::DELETE);
    provider.destroy("rust-missing").await.unwrap();
    server.abort();
}

#[tokio::test]
#[ignore = "requires an explicitly configured E2B sandbox account"]
async fn e2b_live_creates_describes_lists_and_removes_an_isolated_sandbox() {
    let key = std::env::var("E2B_API_KEY").expect("E2B sandbox credential must be configured");
    let provider = E2b::new(
        &key,
        E2bConfig {
            lifetime_seconds: 90,
            ..E2bConfig::default()
        },
    )
    .unwrap();
    let project = format!("rust-{}", Uuid::new_v4().simple());
    let query = Query {
        project_id: Some(project.clone()),
        ..Query::default()
    };
    assert!(provider.find(&query).await.unwrap().is_empty());
    let created = provider
        .create(
            &CreateSandbox {
                project_id: project.clone(),
                discard_at_timeout: true,
                ..CreateSandbox::default()
            },
            &project,
        )
        .await
        .unwrap();
    let described = provider.describe(&created.id).await;
    let mut listed = provider.find(&query).await;
    for _ in 0..10 {
        if listed.as_ref().is_err()
            || listed
                .as_ref()
                .is_ok_and(|rows| rows.iter().any(|row| row.id == created.id))
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        listed = provider.find(&query).await;
    }
    let deleted = provider.destroy(&created.id).await;
    if deleted.is_err() {
        provider.destroy(&created.id).await.unwrap();
    }
    let absent = provider.describe(&created.id).await;
    let description = described.unwrap().unwrap();
    assert_eq!(description.project_id.as_deref(), Some(project.as_str()));
    assert_eq!(description.status, Status::Running);
    assert!(listed.unwrap().iter().any(|row| row.id == created.id));
    assert!(absent.unwrap().is_none());
}

#[tokio::test]
async fn e2b_control_plane_pause_connect_timeout_network_and_egress_verdicts_match_contract() {
    let (provider, mut calls, server) = fixture().await;

    assert!(!HOSTING_CAPABILITIES.can_host_production());
    const {
        assert!(!HOSTING_CAPABILITIES.long_lived);
        assert!(!HOSTING_CAPABILITIES.routable);
    }
    assert_eq!(
        provider.preview_url("sbx-1", None, None),
        "https://5173-sbx-1.e2b.app"
    );
    assert_eq!(
        provider.preview_url("sbx-1", Some(3000), Some("custom.dev")),
        "https://3000-sbx-1.custom.dev"
    );

    // Pause: 204 -> true, 409 already paused -> false, 404 -> NotFound
    assert!(provider.pause("rust-created").await.unwrap());
    assert_eq!(
        calls.try_recv().unwrap().target,
        "/api/sandboxes/rust-created/pause"
    );
    assert!(!provider.pause("rust-already-paused").await.unwrap());
    calls.try_recv().unwrap();
    assert_eq!(
        provider.pause("rust-missing").await.unwrap_err(),
        SandboxError::NotFound
    );
    calls.try_recv().unwrap();

    // Connect with and without deadline reset
    let resumed = provider.connect("rust-created", Some(1800)).await.unwrap();
    assert_eq!(resumed.id, "rust-created");
    let call = calls.try_recv().unwrap();
    assert_eq!(call.target, "/api/sandboxes/rust-created/connect");
    assert_eq!(call.body, json!({ "timeout": 1800 }));

    provider.connect("rust-created", None).await.unwrap();
    let sweep = calls.try_recv().unwrap();
    assert_eq!(sweep.body, Value::Null);
    assert_eq!(
        provider.connect("rust-missing", None).await.unwrap_err(),
        SandboxError::NotFound
    );
    calls.try_recv().unwrap();

    // Timeout extension
    provider.set_timeout("rust-created", 900).await.unwrap();
    let timeout_call = calls.try_recv().unwrap();
    assert_eq!(timeout_call.target, "/api/sandboxes/rust-created/timeout");
    assert_eq!(timeout_call.body, json!({ "timeout": 900 }));

    // Network policy: empty non-open is a no-op, allow_out enforces deny-by-default, open denies non-public CIDRs
    provider
        .update_network("rust-created", &[], false)
        .await
        .unwrap();
    assert!(calls.try_recv().is_err());

    provider
        .update_network(
            "rust-created",
            &["github.com".into(), "*.npmjs.org".into()],
            false,
        )
        .await
        .unwrap();
    let net_deny = calls.try_recv().unwrap();
    assert_eq!(net_deny.method, Method::PATCH);
    assert_eq!(
        net_deny.body,
        json!({ "allowOut": ["github.com", "*.npmjs.org"], "denyOut": ["0.0.0.0/0"] })
    );

    provider
        .update_network("rust-created", &["ignored.example".into()], true)
        .await
        .unwrap();
    let net_open = calls.try_recv().unwrap();
    assert_eq!(net_open.body, json!({ "denyOut": NON_PUBLIC_IPV4_CIDRS }));

    // Egress verdict classification
    let filtered = classify_egress_probe(&EgressProbeCodes {
        allowed: "200".into(),
        denied_host: "000".into(),
        denied_ip: "000".into(),
    });
    assert_eq!(filtered.state, EgressFilterState::Filtered);

    let open = classify_egress_probe(&EgressProbeCodes {
        allowed: "200".into(),
        denied_host: "200".into(),
        denied_ip: "000".into(),
    });
    assert_eq!(open.state, EgressFilterState::Open);

    let open_ip = classify_egress_probe(&EgressProbeCodes {
        allowed: "200".into(),
        denied_host: "000".into(),
        denied_ip: "301".into(),
    });
    assert_eq!(open_ip.state, EgressFilterState::Open);

    let no_net = classify_egress_probe(&EgressProbeCodes {
        allowed: "000".into(),
        denied_host: "000".into(),
        denied_ip: "000".into(),
    });
    assert_eq!(no_net.state, EgressFilterState::Inconclusive);

    server.abort();
}

fn connect_frame(flag: u8, payload: &Value) -> Vec<u8> {
    let bytes = serde_json::to_vec(payload).unwrap();
    let mut out = Vec::with_capacity(5 + bytes.len());
    out.push(flag);
    out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(&bytes);
    out
}

fn connect_exec_reply(stdout: &str, stderr: &str, exit_code: i32) -> Vec<u8> {
    fn b64(input: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::new();
        for chunk in input.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
            let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
            let n = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((n >> 18) & 63) as usize] as char);
            out.push(TABLE[((n >> 12) & 63) as usize] as char);
            out.push(if chunk.len() > 1 {
                TABLE[((n >> 6) & 63) as usize] as char
            } else {
                '='
            });
            out.push(if chunk.len() > 2 {
                TABLE[(n & 63) as usize] as char
            } else {
                '='
            });
        }
        out
    }

    let mut raw = Vec::new();
    raw.extend_from_slice(&connect_frame(
        0,
        &json!({ "event": { "start": { "pid": 42 } } }),
    ));
    if !stdout.is_empty() || !stderr.is_empty() {
        raw.extend_from_slice(&connect_frame(
            0,
            &json!({
                "event": {
                    "data": {
                        "stdout": b64(stdout.as_bytes()),
                        "stderr": b64(stderr.as_bytes()),
                    }
                }
            }),
        ));
    }
    raw.extend_from_slice(&connect_frame(
        0,
        &json!({ "event": { "end": { "exitCode": exit_code } } }),
    ));
    raw.extend_from_slice(&connect_frame(2, &json!({})));
    raw
}

#[tokio::test]
async fn e2b_provider_sandbox_apply_network_keep_alive_volumes_snapshots_and_envd_contract() {
    use std::sync::Mutex;

    use molecule_api::{
        ai_agents::CancellationToken,
        code_sandbox::{
            CommitTemplateOptions, DirEntryType, ListTemplatesOptions, ListVolumesOptions,
            ProviderCapability, SandboxArchiveExportOptions, SandboxCapability, SandboxConfig,
            SandboxDirectTransferOptions, SandboxProvider,
        },
    };

    #[derive(Default)]
    struct FullStub {
        volumes: Vec<(String, String)>,
        snapshots: Vec<(String, String)>,
        files: BTreeMap<String, Vec<u8>>,
        last_timeout: Option<u64>,
        last_network: Option<Value>,
        connect_bodies: Vec<Value>,
        removed_paths: Vec<String>,
        destroyed_ids: Vec<String>,
        sandbox_live: bool,
    }

    let state = Arc::new(Mutex::new(FullStub {
        sandbox_live: true,
        ..FullStub::default()
    }));

    let handler = {
        let state = Arc::clone(&state);
        move |OriginalUri(uri): OriginalUri,
              QueryParams(params): QueryParams<BTreeMap<String, String>>,
              method: Method,
              headers: HeaderMap,
              bytes: Bytes| {
            let state = Arc::clone(&state);
            async move {
                let path = uri.path();
                let mut st = state.lock().unwrap();
                match (path, method) {
                    ("/api/v2/sandboxes", Method::POST) => Json(json!({
                        "sandboxID": "sbx-full-1",
                        "domain": "e2b.app",
                        "envdVersion": "1.2.0",
                        "envdAccessToken": "fixture-envd-token"
                    }))
                    .into_response(),
                    ("/api/v2/sandboxes", Method::GET) => {
                        let mut rows = vec![json!({
                            "sandboxID": "sbx-paused-skip",
                            "templateID": "base",
                            "state": "paused",
                            "metadata": { "projectId": "p-paused" }
                        })];
                        if st.sandbox_live {
                            rows.push(json!({
                                "sandboxID": "sbx-full-1",
                                "templateID": "team/tpl-1:latest",
                                "alias": "tpl-1",
                                "state": "running",
                                "metadata": { "projectId": "p-1" },
                                "volumeMounts": [{ "name": "vol-alpha", "path": "/workspace/data" }]
                            }));
                        }
                        Json(Value::Array(rows)).into_response()
                    }
                    ("/api/sandboxes/sbx-full-1", Method::GET) => Json(json!({
                        "sandboxID": "sbx-full-1",
                        "templateID": "base",
                        "state": "running",
                        "metadata": { "projectId": "p-1" },
                        "volumeMounts": [{ "name": "vol-alpha", "path": "/workspace/data" }]
                    }))
                    .into_response(),
                    ("/api/sandboxes/sbx-full-1/connect", Method::POST) => {
                        let body = if bytes.is_empty() {
                            Value::Null
                        } else {
                            serde_json::from_slice(&bytes).unwrap()
                        };
                        st.connect_bodies.push(body);
                        Json(json!({
                            "sandboxID": "sbx-full-1",
                            "domain": "e2b.app",
                            "envdVersion": "1.2.0",
                            "envdAccessToken": "fixture-envd-token"
                        }))
                        .into_response()
                    }
                    ("/api/sandboxes/sbx-full-1/pause", Method::POST) => {
                        StatusCode::NO_CONTENT.into_response()
                    }
                    ("/api/sandboxes/sbx-full-1/timeout", Method::POST) => {
                        let body: Value = serde_json::from_slice(&bytes).unwrap();
                        st.last_timeout = body["timeout"].as_u64();
                        StatusCode::NO_CONTENT.into_response()
                    }
                    ("/api/sandboxes/sbx-full-1/network", Method::PATCH) => {
                        let body: Value = serde_json::from_slice(&bytes).unwrap();
                        st.last_network = Some(body);
                        StatusCode::NO_CONTENT.into_response()
                    }
                    ("/api/sandboxes/sbx-full-1", Method::DELETE) => {
                        st.sandbox_live = false;
                        st.destroyed_ids.push("sbx-full-1".to_owned());
                        StatusCode::NO_CONTENT.into_response()
                    }
                    ("/api/volumes", Method::GET) => {
                        let rows: Vec<Value> = st
                            .volumes
                            .iter()
                            .map(|(id, name)| json!({ "volumeID": id, "name": name }))
                            .collect();
                        Json(Value::Array(rows)).into_response()
                    }
                    ("/api/volumes", Method::POST) => {
                        let body: Value = serde_json::from_slice(&bytes).unwrap();
                        let name = body["name"].as_str().unwrap().to_owned();
                        let id = format!("volid-{}", st.volumes.len() + 1);
                        st.volumes.push((id.clone(), name.clone()));
                        Json(json!({ "volumeID": id, "name": name })).into_response()
                    }
                    (p, Method::DELETE) if p.starts_with("/api/volumes/") => {
                        let id = p.trim_start_matches("/api/volumes/");
                        st.volumes.retain(|(vid, _)| vid != id);
                        StatusCode::NO_CONTENT.into_response()
                    }
                    ("/api/sandboxes/sbx-full-1/snapshots", Method::POST) => {
                        let body: Value = serde_json::from_slice(&bytes).unwrap();
                        let name = body["name"].as_str().unwrap().to_owned();
                        let ref_id = format!("team/{name}:v1");
                        st.snapshots.push((ref_id.clone(), name));
                        Json(json!({ "snapshotID": ref_id, "names": [ref_id] })).into_response()
                    }
                    ("/api/snapshots", Method::GET) => {
                        let rows: Vec<Value> = st
                            .snapshots
                            .iter()
                            .map(|(ref_id, _)| json!({ "snapshotID": ref_id, "names": [ref_id] }))
                            .collect();
                        Json(Value::Array(rows)).into_response()
                    }
                    (p, Method::DELETE) if p.starts_with("/api/templates/") => {
                        let raw = p.trim_start_matches("/api/templates/");
                        let decoded = raw.replace("%2F", "/").replace("%3A", ":");
                        st.snapshots.retain(|(rid, _)| rid != &decoded);
                        StatusCode::NO_CONTENT.into_response()
                    }
                    ("/guest/files", Method::POST) => {
                        assert_eq!(headers["x-access-token"], "fixture-envd-token");
                        assert_eq!(headers["e2b-sandbox-id"], "sbx-full-1");
                        let target = params["path"].clone();
                        let raw = bytes.to_vec();
                        let start = raw
                            .windows(4)
                            .position(|w| w == b"\r\n\r\n")
                            .map(|p| p + 4)
                            .unwrap_or(0);
                        let end = raw[start..]
                            .windows(4)
                            .position(|w| w == b"\r\n--")
                            .map(|p| start + p)
                            .unwrap_or(raw.len());
                        st.files.insert(target, raw[start..end].to_vec());
                        StatusCode::OK.into_response()
                    }
                    ("/guest/files", Method::GET) => {
                        let target = params["path"].clone();
                        if let Some(data) = st.files.get(&target) {
                            data.clone().into_response()
                        } else if target.starts_with("/tmp/mol-export-") {
                            b"fake-tar-bytes".to_vec().into_response()
                        } else {
                            StatusCode::NOT_FOUND.into_response()
                        }
                    }
                    ("/guest/filesystem.Filesystem/Remove", Method::POST) => {
                        let body: Value = serde_json::from_slice(&bytes).unwrap();
                        let target = body["path"].as_str().unwrap().to_owned();
                        st.files.remove(&target);
                        st.removed_paths.push(target);
                        Json(json!({})).into_response()
                    }
                    ("/guest/process.Process/Start", Method::POST) => {
                        assert_eq!(headers["connect-protocol-version"], "1");
                        let req_json: Value = serde_json::from_slice(&bytes[5..]).unwrap();
                        let cmd = req_json["process"]["args"][2].as_str().unwrap_or("");
                        let framed = if cmd.contains("ls -la") {
                            connect_exec_reply(
                                "total 8\ndrwxr-xr-x 2 user user 4096 1700000000 src\n-rw-r--r-- 1 user user 12 1700000000 app.ts\nlrwxrwxrwx 1 user user 6 1700000000 link -> app.ts\n",
                                "",
                                0,
                            )
                        } else if cmd.contains("registry.npmjs.org") {
                            connect_exec_reply("200", "", 0)
                        } else if cmd.contains("example.com") || cmd.contains("1.1.1.1") {
                            connect_exec_reply("000", "", 0)
                        } else {
                            connect_exec_reply(&format!("ran:{cmd}"), "err-line", 0)
                        };
                        (
                            [(axum::http::header::CONTENT_TYPE, "application/connect+json")],
                            framed,
                        )
                            .into_response()
                    }
                    _ => (StatusCode::NOT_FOUND, format!("unhandled {path}")).into_response(),
                }
            }
        }
    };

    let router = Router::new().fallback(handler);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let provider: Arc<dyn SandboxProvider> = Arc::new(
        E2b::new(
            "fixture-e2b-key",
            E2bConfig {
                base_url: format!("http://{addr}/api"),
                guest_url: Some(format!("http://{addr}/guest")),
                ..E2bConfig::default()
            },
        )
        .unwrap(),
    );

    assert_eq!(provider.name(), "e2b");
    assert!(provider.supports(ProviderCapability::ReadOnly));
    assert!(provider.supports(ProviderCapability::CreateVolume));
    assert!(provider.supports(ProviderCapability::CommitTemplate));
    assert!(provider.supports(ProviderCapability::VerifyEgress));

    // Volumes
    provider.create_volume("vol-alpha").await.unwrap();
    assert!(provider.volume_exists("vol-alpha").await.unwrap());
    let vols = provider
        .list_volumes(Some(ListVolumesOptions {
            name_prefix: Some("vol-".to_owned()),
            attached: Some(true),
        }))
        .await
        .unwrap();
    assert_eq!(vols.len(), 1);

    // Create + Sandbox trait methods
    let sandbox = provider
        .create(SandboxConfig {
            project_id: "p-1".to_owned(),
            volume_name: Some("vol-alpha".to_owned()),
            volume_mount_path: Some("/workspace/data".to_owned()),
            ..SandboxConfig::default()
        })
        .await
        .unwrap();
    assert!(sandbox.supports(SandboxCapability::ApplyNetwork));
    assert!(sandbox.supports(SandboxCapability::KeepAlive));
    assert!(sandbox.supports(SandboxCapability::Hibernate));
    assert!(sandbox.supports(SandboxCapability::ExportArchive));
    assert!(!sandbox.supports(SandboxCapability::Spawn));
    assert_eq!(
        sandbox.get_preview_url(Some(5173)).as_deref(),
        Some("https://5173-sbx-full-1.e2b.app")
    );

    // apply_network & keep_alive via Sandbox trait
    sandbox
        .apply_network(&["registry.npmjs.org".to_owned()])
        .await
        .unwrap();
    assert_eq!(
        state.lock().unwrap().last_network,
        Some(json!({ "allowOut": ["registry.npmjs.org"], "denyOut": ["0.0.0.0/0"] }))
    );
    sandbox.keep_alive(Duration::from_secs(720)).await.unwrap();
    assert_eq!(state.lock().unwrap().last_timeout, Some(720));
    assert_eq!(
        sandbox.keep_alive(Duration::ZERO).await.unwrap_err(),
        SandboxError::InvalidConfiguration
    );

    // Guest envd: exec, read/write/delete files, read_dir w/ symlinks
    let exec_res = sandbox.exec("echo hi", None).await.unwrap();
    assert_eq!(exec_res.exit_code, 0);
    assert_eq!(exec_res.stdout, "ran:echo hi");
    assert_eq!(exec_res.stderr, "err-line");

    sandbox
        .write_file("/workspace/hello.txt", "hello-e2b")
        .await
        .unwrap();
    assert_eq!(
        sandbox.read_file("/workspace/hello.txt").await.unwrap(),
        "hello-e2b"
    );
    let entries = sandbox.read_dir("/workspace").await.unwrap();
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0].entry_type, DirEntryType::Directory);
    assert_eq!(entries[2].symlink_target.as_deref(), Some("app.ts"));

    // Read-only passive handle: reads without /connect and refuses mutations
    let ro = provider.read_only(sandbox.id()).await.unwrap().unwrap();
    assert_eq!(
        ro.read_file("/workspace/hello.txt").await.unwrap(),
        "hello-e2b"
    );
    assert_eq!(
        ro.write_file("/workspace/hello.txt", "blocked")
            .await
            .unwrap_err(),
        SandboxError::Unsupported
    );
    assert_eq!(
        ro.exec("id", None).await.unwrap_err(),
        SandboxError::Unsupported
    );

    sandbox.delete_file("/workspace/hello.txt").await.unwrap();
    assert_eq!(
        sandbox.read_file("/workspace/hello.txt").await.unwrap_err(),
        SandboxError::NotFound
    );

    // Archive export, signed lease + dispose, and import
    let exported = sandbox
        .export_files(&SandboxArchiveExportOptions {
            max_bytes: 1024 * 1024,
            max_archive_bytes: Some(1024 * 1024),
            timeout_ms: 10_000,
        })
        .await
        .unwrap();
    assert_eq!(exported, b"fake-tar-bytes");

    let lease = sandbox
        .export_archive(&SandboxArchiveExportOptions {
            max_bytes: 1024 * 1024,
            max_archive_bytes: Some(1024 * 1024),
            timeout_ms: 30_000,
        })
        .await
        .unwrap();
    assert!(lease.url().expose().contains("signature=v1_"));
    assert!(lease.expires_at() > 0);
    lease.dispose().await.unwrap();

    sandbox
        .import_files(
            b"tar-payload",
            &SandboxDirectTransferOptions {
                max_bytes: 1024 * 1024,
                max_archive_bytes: Some(1024 * 1024),
                timeout_ms: 10_000,
                cancellation: CancellationToken::new(),
                after_extract: Some("echo done".to_owned()),
            },
        )
        .await
        .unwrap();

    // Hibernate + resume
    let hib = sandbox.hibernate().await.unwrap();
    assert!(hib.processes_preserved);
    assert_eq!(hib.mechanism, "pause");
    assert_eq!(sandbox.status(), Status::Sleeping);
    sandbox.resume().await.unwrap();
    assert_eq!(sandbox.status(), Status::Running);

    // list() skips paused sandboxes and connects without deadline reset
    let listed = provider.list("any").await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id(), "sbx-full-1");
    assert_eq!(
        state.lock().unwrap().connect_bodies.last(),
        Some(&Value::Null)
    );

    // Templates / snapshots: refuses mounted volume capture, blocks delete while in_use
    assert_eq!(
        provider
            .commit_template(CommitTemplateOptions {
                sandbox_id: "sbx-full-1".to_owned(),
                template_id: "tpl-bad".to_owned(),
                capture_paths: Some(vec!["/workspace/data/sub".to_owned()]),
                label: None,
            })
            .await
            .unwrap_err(),
        SandboxError::Unsupported
    );
    let tpl = provider
        .commit_template(CommitTemplateOptions {
            sandbox_id: "sbx-full-1".to_owned(),
            template_id: "tpl-1".to_owned(),
            capture_paths: Some(vec!["/opt/app".to_owned()]),
            label: Some("snap".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(tpl.id, "tpl-1");
    assert_eq!(
        provider
            .list_templates(Some(ListTemplatesOptions {
                id_prefix: Some("tpl-".to_owned())
            }))
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(matches!(
        provider.remove_template("tpl-1").await.unwrap_err(),
        SandboxError::ExecutionFailed(_)
    ));

    // verify_egress proves filtered and cleans up probe sandbox
    let verdict = provider.verify_egress().await.unwrap();
    assert_eq!(verdict.state, EgressFilterState::Filtered);
    assert!(!state.lock().unwrap().destroyed_ids.is_empty());

    // Now sandbox is no longer live -> remove_template & remove_volume succeed
    provider.remove_template("tpl-1").await.unwrap();
    assert!(provider.get_template("tpl-1").await.unwrap().is_none());
    provider.remove_volume("vol-alpha").await.unwrap();
    assert!(!provider.volume_exists("vol-alpha").await.unwrap());

    server.abort();
}
