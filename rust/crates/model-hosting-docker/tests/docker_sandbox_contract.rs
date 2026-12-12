#![cfg(unix)]

use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use molecule_api::ai_agents::CancellationToken;
use molecule_api::{
    code_sandbox::{
        CommitTemplateOptions, DirEntryType, EgressFilterState, ExecOptions, FileChangeType,
        ListTemplatesOptions, ListVolumesOptions, ProviderCapability, PtySize, Query,
        RestartPolicy, SandboxArchiveExportOptions, SandboxCapability, SandboxConfig,
        SandboxDirectTransferOptions, SandboxError, SandboxProvider, SandboxResources,
        SandboxResourcesPatch, SpawnOptions, Status,
    },
    secrets::SecretValue,
};
use molecule_api_model_hosting_docker::sandbox::{
    DockerEndpoint, DockerSandboxConfig, DockerSandboxProvider, HibernationMode, RegistryAuth,
    classify_egress_probe, demux_docker_stream, parse_docker_host, resolve_publish_host_ip,
    resolve_publish_ports, validate_posix_tar_archive,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixListener,
};

fn docker_frame(stream_type: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + payload.len());
    out.push(stream_type);
    out.extend_from_slice(&[0, 0, 0]);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

fn make_tar_entry(name: &str, typeflag: u8, linkname: &str, data: &[u8]) -> Vec<u8> {
    let mut header = [0u8; 512];
    header[..name.len()].copy_from_slice(name.as_bytes());
    header[100..107].copy_from_slice(b"0000644");
    header[108..115].copy_from_slice(b"0000000");
    header[116..123].copy_from_slice(b"0000000");
    let size_oct = format!("{:011o}", data.len());
    header[124..135].copy_from_slice(size_oct.as_bytes());
    header[156] = typeflag;
    if !linkname.is_empty() {
        header[157..157 + linkname.len()].copy_from_slice(linkname.as_bytes());
    }
    header[257..263].copy_from_slice(b"ustar\0");
    header[263..265].copy_from_slice(b"00");

    let mut out = Vec::new();
    out.extend_from_slice(&header);
    out.extend_from_slice(data);
    let rem = data.len() % 512;
    if rem != 0 {
        out.extend_from_slice(&vec![0u8; 512 - rem]);
    }
    out.extend_from_slice(&[0u8; 1024]);
    out
}

#[tokio::test]
async fn docker_sandbox_host_network_ports_and_tar_guards_contract() {
    assert_eq!(
        parse_docker_host("unix:///var/run/docker.sock", true, false).unwrap(),
        DockerEndpoint::Unix(PathBuf::from("/var/run/docker.sock"))
    );
    assert_eq!(
        parse_docker_host("/tmp/custom.sock", true, false).unwrap(),
        DockerEndpoint::Unix(PathBuf::from("/tmp/custom.sock"))
    );
    assert!(matches!(
        parse_docker_host("tcp://127.0.0.1:2375", false, false).unwrap(),
        DockerEndpoint::Tcp(_)
    ));
    assert_eq!(
        parse_docker_host("tcp://127.0.0.1:2375", true, false).unwrap_err(),
        SandboxError::InvalidConfiguration
    );
    assert!(matches!(
        parse_docker_host("tcp://127.0.0.1:2375", true, true).unwrap(),
        DockerEndpoint::Tcp(_)
    ));
    assert!(matches!(
        parse_docker_host("https://docker.internal:2376", true, false).unwrap(),
        DockerEndpoint::Tcp(_)
    ));

    assert_eq!(
        resolve_publish_host_ip(None, true, false)
            .unwrap()
            .to_string(),
        "127.0.0.1"
    );
    assert_eq!(
        resolve_publish_host_ip(Some("0.0.0.0"), true, false).unwrap_err(),
        SandboxError::InvalidConfiguration
    );
    assert_eq!(
        resolve_publish_host_ip(Some("::"), true, false).unwrap_err(),
        SandboxError::InvalidConfiguration
    );
    assert_eq!(
        resolve_publish_host_ip(Some("0.0.0.0"), true, true)
            .unwrap()
            .to_string(),
        "0.0.0.0"
    );

    assert_eq!(
        resolve_publish_ports(Some(&[5173, 3000, 5173]), &[8080]).unwrap(),
        vec![5173, 3000]
    );
    assert_eq!(
        resolve_publish_ports(Some(&[0]), &[8080]).unwrap_err(),
        SandboxError::InvalidConfiguration
    );

    let mut muxed = docker_frame(1, b"hello ");
    muxed.extend_from_slice(&docker_frame(2, b"warn\n"));
    muxed.extend_from_slice(&docker_frame(1, b"world"));
    assert_eq!(
        demux_docker_stream(&muxed),
        ("hello world".to_owned(), "warn\n".to_owned())
    );

    assert_eq!(
        classify_egress_probe("200", "000", "000").state,
        EgressFilterState::Filtered
    );
    assert_eq!(
        classify_egress_probe("200", "200", "000").state,
        EgressFilterState::Open
    );
    assert_eq!(
        classify_egress_probe("200", "000", "301").state,
        EgressFilterState::Open
    );
    assert_eq!(
        classify_egress_probe("000", "000", "000").state,
        EgressFilterState::Inconclusive
    );

    let valid_tar = make_tar_entry("src/index.ts", b'0', "", b"export const ok = true;\n");
    validate_posix_tar_archive(&valid_tar, 1024).unwrap();
    assert_eq!(
        validate_posix_tar_archive(&valid_tar, 4).unwrap_err(),
        SandboxError::InvalidConfiguration
    );
    let abs_tar = make_tar_entry("/etc/passwd", b'0', "", b"bad");
    assert_eq!(
        validate_posix_tar_archive(&abs_tar, 1024).unwrap_err(),
        SandboxError::InvalidConfiguration
    );
    let trav_tar = make_tar_entry("a/../../escape", b'0', "", b"bad");
    assert_eq!(
        validate_posix_tar_archive(&trav_tar, 1024).unwrap_err(),
        SandboxError::InvalidConfiguration
    );
    let link_tar = make_tar_entry("link", b'2', "/etc/shadow", b"");
    assert_eq!(
        validate_posix_tar_archive(&link_tar, 1024).unwrap_err(),
        SandboxError::InvalidConfiguration
    );

    let provider = DockerSandboxProvider::new(DockerSandboxConfig {
        socket_path: Some(PathBuf::from("/tmp/does-not-connect.sock")),
        is_production: true,
        network: "bridge".to_owned(),
        ..DockerSandboxConfig::default()
    })
    .unwrap();
    assert_eq!(
        provider.ensure_sandbox_network().await.unwrap_err(),
        SandboxError::InvalidConfiguration
    );
    let cap = provider.capacity().await.unwrap();
    assert!(cap.headroom.memory_bytes.is_some());
    assert!(cap.headroom.disk_bytes.is_some());
}

struct StubState {
    containers: HashMap<String, Value>,
    volumes: HashMap<String, Value>,
    images: HashMap<String, Value>,
    networks: HashMap<String, Value>,
    checkpoints: HashMap<String, Vec<String>>,
    execs: HashMap<String, (String, Option<String>, Vec<u8>, i32)>,
    fail_first_exec_409: bool,
    checkpoint_available: bool,
    egress_open: bool,
    seen_chown_root: bool,
    seen_after_extract: bool,
    seen_registry_auth: bool,
    seen_resize: bool,
    seen_spawn_stdin: String,
    destroyed_ids: Vec<String>,
    next_id: usize,
}

impl StubState {
    fn new() -> Self {
        Self {
            containers: HashMap::new(),
            volumes: HashMap::new(),
            images: HashMap::new(),
            networks: HashMap::new(),
            checkpoints: HashMap::new(),
            execs: HashMap::new(),
            fail_first_exec_409: true,
            checkpoint_available: true,
            egress_open: false,
            seen_chown_root: false,
            seen_after_extract: false,
            seen_registry_auth: false,
            seen_resize: false,
            seen_spawn_stdin: String::new(),
            destroyed_ids: Vec::new(),
            next_id: 1,
        }
    }
}

fn start_stub_docker_socket(
    state: Arc<Mutex<StubState>>,
) -> (PathBuf, tokio::task::JoinHandle<()>) {
    let sock_path = std::env::temp_dir().join(format!(
        "mol-docker-stub-{}.sock",
        uuid::Uuid::new_v4().simple()
    ));
    let _ = std::fs::remove_file(&sock_path);
    let listener = UnixListener::bind(&sock_path).expect("bind unix stub socket");

    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let state = Arc::clone(&state);
            tokio::spawn(async move {
                let Some((method, target, headers, body)) = read_http_request(&mut stream).await
                else {
                    return;
                };
                let path_only = target.split('?').next().unwrap_or(&target);
                let query = target.split_once('?').map(|(_, q)| q).unwrap_or("");
                let clean = path_only.strip_prefix("/v1.47").unwrap_or(path_only);

                if method == "POST"
                    && clean.starts_with("/exec/")
                    && clean.ends_with("/start")
                    && headers
                        .get("upgrade")
                        .is_some_and(|v| v.eq_ignore_ascii_case("tcp"))
                {
                    let response = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n";
                    let _ = stream.write_all(response.as_bytes()).await;
                    let frame1 = docker_frame(1, b"spawn-out\n");
                    let frame2 = docker_frame(2, b"spawn-err\n");
                    let _ = stream.write_all(&frame1).await;
                    let _ = stream.write_all(&frame2).await;
                    let _ = stream.flush().await;

                    let mut in_buf = [0u8; 256];
                    if let Ok(Ok(n)) =
                        tokio::time::timeout(Duration::from_millis(500), stream.read(&mut in_buf))
                            .await
                        && n > 0
                    {
                        let mut st = state.lock().unwrap();
                        st.seen_spawn_stdin
                            .push_str(&String::from_utf8_lossy(&in_buf[..n]));
                    }
                    let _ = stream.shutdown().await;
                    return;
                }

                let (status, content_type, resp_body) =
                    handle_stub_request(&state, &method, clean, query, &headers, &body);
                let reason = match status {
                    200 => "OK",
                    201 => "Created",
                    204 => "No Content",
                    304 => "Not Modified",
                    404 => "Not Found",
                    409 => "Conflict",
                    501 => "Not Implemented",
                    _ => "Error",
                };
                let head = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    resp_body.len()
                );
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&resp_body).await;
                let _ = stream.flush().await;
            });
        }
    });
    (sock_path, handle)
}

async fn read_http_request(
    stream: &mut tokio::net::UnixStream,
) -> Option<(String, String, HashMap<String, String>, Vec<u8>)> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let head = std::str::from_utf8(&buf[..header_end]).ok()?;
    let mut lines = head.lines();
    let first = lines.next()?;
    let mut parts = first.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?.to_owned();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
        }
    }
    let content_length = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = buf[header_end..].to_vec();
    while body.len() < content_length {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_length);
    Some((method, target, headers, body))
}

fn query_param(query: &str, key: &str) -> Option<String> {
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

fn handle_stub_request(
    state: &Arc<Mutex<StubState>>,
    method: &str,
    path: &str,
    query: &str,
    headers: &HashMap<String, String>,
    body: &[u8],
) -> (u16, &'static str, Vec<u8>) {
    let mut st = state.lock().unwrap();
    let json_resp =
        |code: u16, val: Value| (code, "application/json", serde_json::to_vec(&val).unwrap());

    if method == "GET" && path.starts_with("/networks/") {
        let name = path.trim_start_matches("/networks/");
        return if let Some(net) = st.networks.get(name) {
            json_resp(200, net.clone())
        } else {
            json_resp(404, json!({ "message": "not found" }))
        };
    }
    if method == "POST" && path == "/networks/create" {
        let payload: Value = serde_json::from_slice(body).unwrap_or_default();
        let name = payload["Name"].as_str().unwrap_or("net").to_owned();
        assert_eq!(
            payload["Options"]["com.docker.network.bridge.enable_icc"],
            json!("false")
        );
        st.networks.insert(name.clone(), payload);
        return json_resp(201, json!({ "Id": format!("net-{name}") }));
    }

    if method == "POST" && path == "/containers/create" {
        let payload: Value = serde_json::from_slice(body).unwrap_or_default();
        let id = format!("ctr-{:04}", st.next_id);
        st.next_id += 1;
        let binds = payload["HostConfig"]["Binds"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mounts: Vec<Value> = binds
            .iter()
            .filter_map(|b| b.as_str())
            .filter_map(|b| b.split_once(':'))
            .map(|(vol, dest)| json!({ "Type": "volume", "Name": vol, "Destination": dest }))
            .collect();
        let mut ports = serde_json::Map::new();
        if let Some(exposed) = payload["ExposedPorts"].as_object() {
            for key in exposed.keys() {
                ports.insert(
                    key.clone(),
                    json!([{ "HostIp": "127.0.0.1", "HostPort": "45173" }]),
                );
            }
        }
        let inspect = json!({
            "Id": id,
            "Created": "2026-12-11T10:00:00Z",
            "Image": payload["Image"],
            "Config": {
                "Image": payload["Image"],
                "Labels": payload["Labels"],
                "Env": payload["Env"]
            },
            "State": { "Running": false, "Paused": false, "Status": "created", "StartedAt": "0001-01-01T00:00:00Z" },
            "Mounts": mounts,
            "NetworkSettings": { "Ports": ports }
        });
        st.containers.insert(id.clone(), inspect);
        return json_resp(201, json!({ "Id": id }));
    }

    if method == "GET" && path == "/containers/json" {
        let items: Vec<Value> = st
            .containers
            .values()
            .map(|c| {
                json!({
                    "Id": c["Id"],
                    "Image": c["Config"]["Image"],
                    "ImageID": c["Image"],
                    "Labels": c["Config"]["Labels"]
                })
            })
            .collect();
        return json_resp(200, Value::Array(items));
    }

    if let Some(rest) = path.strip_prefix("/containers/") {
        let parts: Vec<&str> = rest.split('/').collect();
        let id = parts[0];
        match (method, parts.as_slice()) {
            ("GET", [_, "json"]) => {
                return if let Some(c) = st.containers.get(id) {
                    json_resp(200, c.clone())
                } else {
                    json_resp(404, json!({ "message": "not found" }))
                };
            }
            ("POST", [_, "start"]) => {
                if let Some(c) = st.containers.get_mut(id) {
                    c["State"]["Running"] = json!(true);
                    c["State"]["Paused"] = json!(false);
                    c["State"]["Status"] = json!("running");
                    c["State"]["StartedAt"] = json!("2026-12-11T10:00:05Z");
                    return (204, "application/json", Vec::new());
                }
                return json_resp(404, json!({ "message": "not found" }));
            }
            ("POST", [_, "stop"]) => {
                if let Some(c) = st.containers.get_mut(id) {
                    c["State"]["Running"] = json!(false);
                    c["State"]["Paused"] = json!(false);
                    c["State"]["Status"] = json!("exited");
                    return (204, "application/json", Vec::new());
                }
                return json_resp(404, json!({ "message": "not found" }));
            }
            ("POST", [_, "pause"]) => {
                if let Some(c) = st.containers.get_mut(id) {
                    c["State"]["Paused"] = json!(true);
                    return (204, "application/json", Vec::new());
                }
                return json_resp(404, json!({ "message": "not found" }));
            }
            ("POST", [_, "unpause"]) => {
                if let Some(c) = st.containers.get_mut(id) {
                    c["State"]["Paused"] = json!(false);
                    c["State"]["Running"] = json!(true);
                    return (204, "application/json", Vec::new());
                }
                return json_resp(404, json!({ "message": "not found" }));
            }
            ("DELETE", [_]) => {
                st.destroyed_ids.push(id.to_owned());
                st.containers.remove(id);
                return (204, "application/json", Vec::new());
            }
            ("POST", [_, "update"]) => {
                let payload: Value = serde_json::from_slice(body).unwrap_or_default();
                assert!(payload.get("Memory").is_none() || payload.get("MemorySwap").is_some());
                return json_resp(200, json!({ "Warnings": [] }));
            }
            ("POST", [_, "checkpoints"]) => {
                if !st.checkpoint_available {
                    return json_resp(501, json!({ "message": "CRIU unavailable" }));
                }
                let payload: Value = serde_json::from_slice(body).unwrap_or_default();
                let cp = payload["CheckpointID"].as_str().unwrap_or("cp").to_owned();
                st.checkpoints.entry(id.to_owned()).or_default().push(cp);
                return (201, "application/json", Vec::new());
            }
            ("GET", [_, "checkpoints"]) => {
                let list: Vec<Value> = st
                    .checkpoints
                    .get(id)
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|name| json!({ "Name": name }))
                    .collect();
                return json_resp(200, Value::Array(list));
            }
            ("DELETE", [_, "checkpoints", cp_name]) => {
                if let Some(list) = st.checkpoints.get_mut(id) {
                    list.retain(|x| x != cp_name);
                }
                return (204, "application/json", Vec::new());
            }
            ("GET", [_, "archive"]) => {
                let tar = make_tar_entry("hello.txt", b'0', "", b"archived-content");
                return (200, "application/x-tar", tar);
            }
            ("PUT", [_, "archive"]) => {
                return (200, "application/json", Vec::new());
            }
            ("POST", [_, "exec"]) => {
                let payload: Value = serde_json::from_slice(body).unwrap_or_default();
                let cmd = payload["Cmd"]
                    .as_array()
                    .and_then(|arr| arr.get(2))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let user = payload["User"].as_str().map(str::to_owned);
                if st.fail_first_exec_409 && cmd == "echo first" {
                    st.fail_first_exec_409 = false;
                    return json_resp(409, json!({ "message": "container paused" }));
                }
                if user.as_deref() == Some("0") && cmd.contains("chown -R --reference=/workspace") {
                    st.seen_chown_root = true;
                }
                if cmd == "npm run post-import" {
                    st.seen_after_extract = true;
                }
                let exec_id = format!("exec-{:04}", st.next_id);
                st.next_id += 1;
                let (out, code) = if cmd.contains("base64 < '/workspace/a.txt'") {
                    (docker_frame(1, b"aGVsbG8="), 0)
                } else if cmd.contains("base64 < '/workspace/missing.txt'") {
                    (Vec::new(), 44)
                } else if cmd.contains("readlink") {
                    (
                        docker_frame(
                            1,
                            b"f\t12\tapp.ts\t\nd\t4096\tsrc\t\nf\t5\tlatest\tapp.ts\n",
                        ),
                        0,
                    )
                } else if cmd.contains("registry.npmjs.org") {
                    (docker_frame(1, b"200"), 0)
                } else if cmd.contains("example.com") {
                    let code_str = if st.egress_open { b"200" } else { b"000" };
                    (docker_frame(1, code_str), 0)
                } else if cmd.contains("1.1.1.1") {
                    (docker_frame(1, b"000"), 0)
                } else {
                    let mut framed = docker_frame(1, format!("ok:{cmd}").as_bytes());
                    framed.extend_from_slice(&docker_frame(2, b"stderr-note"));
                    (framed, 0)
                };
                st.execs.insert(exec_id.clone(), (cmd, user, out, code));
                return json_resp(201, json!({ "Id": exec_id }));
            }
            _ => {}
        }
    }

    if let Some(rest) = path.strip_prefix("/exec/") {
        let parts: Vec<&str> = rest.split('/').collect();
        let exec_id = parts[0];
        match (method, parts.as_slice()) {
            ("POST", [_, "start"]) => {
                let bytes = st
                    .execs
                    .get(exec_id)
                    .map(|(_, _, out, _)| out.clone())
                    .unwrap_or_default();
                return (200, "application/vnd.docker.raw-stream", bytes);
            }
            ("GET", [_, "json"]) => {
                let code = st.execs.get(exec_id).map(|(_, _, _, c)| *c).unwrap_or(0);
                return json_resp(200, json!({ "Running": false, "ExitCode": code }));
            }
            ("POST", [_, "resize"]) => {
                st.seen_resize = true;
                return (200, "application/json", Vec::new());
            }
            _ => {}
        }
    }

    if method == "POST" && path == "/volumes/create" {
        let payload: Value = serde_json::from_slice(body).unwrap_or_default();
        let name = payload["Name"].as_str().unwrap_or("vol").to_owned();
        let entry = json!({
            "Name": name,
            "CreatedAt": "2026-12-11T10:00:00Z",
            "UsageData": { "Size": 4096 }
        });
        st.volumes.insert(name, entry.clone());
        return json_resp(201, entry);
    }
    if method == "GET" && path == "/volumes" {
        let dangling_only = query.contains("dangling");
        let mounted: std::collections::HashSet<String> = st
            .containers
            .values()
            .flat_map(|c| c["Mounts"].as_array().cloned().unwrap_or_default())
            .filter_map(|m| m["Name"].as_str().map(str::to_owned))
            .collect();
        let vols: Vec<Value> = st
            .volumes
            .iter()
            .filter(|(name, _)| !dangling_only || !mounted.contains(*name))
            .map(|(_, v)| v.clone())
            .collect();
        return json_resp(200, json!({ "Volumes": vols }));
    }
    if let Some(vol_name) = path.strip_prefix("/volumes/") {
        return match method {
            "GET" => st
                .volumes
                .get(vol_name)
                .cloned()
                .map(|v| json_resp(200, v))
                .unwrap_or_else(|| json_resp(404, json!({ "message": "not found" }))),
            "DELETE" => {
                st.volumes.remove(vol_name);
                (204, "application/json", Vec::new())
            }
            _ => json_resp(404, json!({ "message": "not found" })),
        };
    }

    if method == "POST" && path == "/commit" {
        let repo = query_param(query, "repo").unwrap_or_default();
        let tag = query_param(query, "tag").unwrap_or_else(|| "latest".into());
        let tref = format!("{repo}:{tag}");
        let payload: Value = serde_json::from_slice(body).unwrap_or_default();
        let img = json!({
            "Id": format!("sha256:{repo}"),
            "Created": "2026-12-11T10:05:00Z",
            "Size": 1048576,
            "RepoTags": [tref.clone()],
            "Config": { "Labels": payload["Labels"] }
        });
        st.images.insert(tref, img);
        return json_resp(201, json!({ "Id": format!("sha256:{repo}") }));
    }

    if method == "GET" && path == "/images/json" {
        let items: Vec<Value> = st
            .images
            .values()
            .map(|img| {
                json!({
                    "Id": img["Id"],
                    "Created": 1765447500i64,
                    "Size": img["Size"],
                    "RepoTags": img["RepoTags"],
                    "Labels": img["Config"]["Labels"]
                })
            })
            .collect();
        return json_resp(200, Value::Array(items));
    }

    if method == "POST" && path == "/images/create" {
        if headers.contains_key("x-registry-auth") {
            st.seen_registry_auth = true;
        }
        let from = query_param(query, "fromImage").unwrap_or_default();
        let tag = query_param(query, "tag").unwrap_or_else(|| "latest".into());
        let remote = format!("{from}:{tag}");
        st.images.insert(
            remote.clone(),
            json!({
                "Id": "sha256:pulled",
                "Created": "2026-12-11T10:06:00Z",
                "Size": 2097152,
                "RepoTags": [remote],
                "Config": { "Labels": { "molecule-sandbox.template.id": "fetched-tpl", "molecule-sandbox.template.label": "remote" } }
            }),
        );
        return (
            200,
            "application/json",
            b"{\"status\":\"Pull complete\"}\n".to_vec(),
        );
    }

    if let Some(rest) = path.strip_prefix("/images/") {
        if let Some(image_ref) = rest.strip_suffix("/json") {
            let decoded = url::form_urlencoded::parse(format!("k={image_ref}").as_bytes())
                .next()
                .map(|(_, v)| v.into_owned())
                .unwrap_or_else(|| image_ref.to_owned());
            let decoded = decoded.replace("%3A", ":").replace("%2F", "/");
            return st
                .images
                .get(&decoded)
                .cloned()
                .map(|v| json_resp(200, v))
                .unwrap_or_else(|| json_resp(404, json!({ "message": "not found" })));
        }
        if let Some(image_ref) = rest.strip_suffix("/tag") {
            let decoded = image_ref.replace("%3A", ":").replace("%2F", "/");
            let repo = query_param(query, "repo").unwrap_or_default();
            let tag = query_param(query, "tag").unwrap_or_else(|| "latest".into());
            let target_ref = format!("{repo}:{tag}");
            if let Some(mut img) = st.images.get(&decoded).cloned() {
                img["RepoTags"] = json!([target_ref.clone()]);
                st.images.insert(target_ref, img);
                return (201, "application/json", Vec::new());
            }
            return json_resp(404, json!({ "message": "not found" }));
        }
        if rest.ends_with("/push") {
            if headers.contains_key("x-registry-auth") {
                st.seen_registry_auth = true;
            }
            return (
                200,
                "application/json",
                b"{\"status\":\"Pushed\"}\n".to_vec(),
            );
        }
        if method == "DELETE" {
            let decoded = rest.replace("%3A", ":").replace("%2F", "/");
            st.images.remove(&decoded);
            return json_resp(200, json!([]));
        }
    }

    json_resp(
        404,
        json!({ "message": format!("unhandled {method} {path}") }),
    )
}

#[tokio::test]
async fn docker_sandbox_provider_lifecycle_exec_files_volumes_templates_and_egress() {
    let state = Arc::new(Mutex::new(StubState::new()));
    let (sock_path, server_task) = start_stub_docker_socket(Arc::clone(&state));

    let provider = DockerSandboxProvider::new(DockerSandboxConfig {
        socket_path: Some(sock_path.clone()),
        is_production: false,
        template_registry: Some("ghcr.io/molecule".to_owned()),
        template_registry_auth: Some(RegistryAuth {
            username: "bot".to_owned(),
            password: SecretValue::new("fixture-registry-pass"),
            server_address: "ghcr.io".to_owned(),
        }),
        ..DockerSandboxConfig::default()
    })
    .unwrap();

    assert_eq!(provider.name(), "docker");
    assert!(provider.supports(ProviderCapability::ReadOnly));
    assert!(provider.supports(ProviderCapability::CommitTemplate));
    assert!(provider.supports(ProviderCapability::PublishTemplate));
    assert!(provider.supports(ProviderCapability::FetchTemplate));
    assert!(provider.supports(ProviderCapability::Capacity));
    assert!(provider.supports(ProviderCapability::VerifyEgress));
    assert!(!provider.supports(ProviderCapability::Activate));
    let hosting = provider.hosting_capabilities().unwrap();
    assert!(hosting.long_lived && !hosting.routable);

    provider.create_volume("vol-work").await.unwrap();
    assert!(provider.volume_exists("vol-work").await.unwrap());
    let unattached = provider
        .list_volumes(Some(ListVolumesOptions {
            name_prefix: Some("vol-".to_owned()),
            attached: Some(false),
        }))
        .await
        .unwrap();
    assert_eq!(unattached.len(), 1);

    let mut env = BTreeMap::new();
    env.insert("FOO".to_owned(), "bar".to_owned());
    let sandbox = provider
        .create(SandboxConfig {
            project_id: "proj-1".to_owned(),
            volume_name: Some("vol-work".to_owned()),
            volume_mount_path: Some("/workspace".to_owned()),
            env: Some(env),
            restart_policy: Some(RestartPolicy::OnFailure),
            resources: Some(SandboxResources {
                cpu: 2.0,
                cpu_kind: None,
                memory_mb: 512,
                disk_mb: 0,
                pids_limit: Some(128),
            }),
            ..SandboxConfig::default()
        })
        .await
        .unwrap();

    assert_eq!(sandbox.status(), Status::Running);
    assert_eq!(
        sandbox.get_preview_url(Some(5173)).as_deref(),
        Some("http://127.0.0.1:45173")
    );
    assert!(sandbox.supports(SandboxCapability::Spawn));
    assert!(sandbox.supports(SandboxCapability::Hibernate));
    assert!(sandbox.supports(SandboxCapability::ExportFiles));
    assert!(sandbox.supports(SandboxCapability::ImportFiles));
    assert!(!sandbox.supports(SandboxCapability::ApplyNetwork));
    assert!(!sandbox.supports(SandboxCapability::KeepAlive));
    assert_eq!(
        sandbox
            .apply_network(&["registry.npmjs.org".to_owned()])
            .await
            .unwrap_err(),
        SandboxError::Unsupported
    );
    assert_eq!(
        sandbox
            .keep_alive(Duration::from_secs(60))
            .await
            .unwrap_err(),
        SandboxError::Unsupported
    );

    // 409 auto-wake retry + 8-byte stream demux
    let exec_res = sandbox.exec("echo first", None).await.unwrap();
    assert_eq!(exec_res.exit_code, 0);
    assert_eq!(exec_res.stdout, "ok:echo first");
    assert_eq!(exec_res.stderr, "stderr-note");

    // File operations + change watcher + symlink target
    let watched = Arc::new(Mutex::new(Vec::new()));
    let watched_ref = Arc::clone(&watched);
    sandbox.on_file_change(Arc::new(move |ev| {
        watched_ref
            .lock()
            .unwrap()
            .push((ev.change_type, ev.path.clone()));
    }));
    assert_eq!(
        sandbox.read_file("/workspace/a.txt").await.unwrap(),
        "hello"
    );
    assert_eq!(
        sandbox
            .read_file("/workspace/missing.txt")
            .await
            .unwrap_err(),
        SandboxError::NotFound
    );
    sandbox
        .write_file("/workspace/b.txt", "world")
        .await
        .unwrap();
    sandbox.delete_file("/workspace/b.txt").await.unwrap();
    let entries = sandbox.read_dir("/workspace").await.unwrap();
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0].name, "app.ts");
    assert_eq!(entries[1].name, "latest");
    assert_eq!(entries[1].symlink_target.as_deref(), Some("app.ts"));
    assert_eq!(entries[2].entry_type, DirEntryType::Directory);
    assert_eq!(
        *watched.lock().unwrap(),
        vec![
            (FileChangeType::Modify, "/workspace/b.txt".to_owned()),
            (FileChangeType::Delete, "/workspace/b.txt".to_owned())
        ]
    );

    // Read-only projection refuses mutations while allowing reads and export
    let ro = provider.read_only(sandbox.id()).await.unwrap().unwrap();
    assert_eq!(ro.read_file("/workspace/a.txt").await.unwrap(), "hello");
    assert_eq!(
        ro.write_file("/workspace/a.txt", "nope").await.unwrap_err(),
        SandboxError::Unsupported
    );
    assert_eq!(
        ro.exec("id", None).await.unwrap_err(),
        SandboxError::Unsupported
    );
    assert_eq!(ro.stop().await.unwrap_err(), SandboxError::Unsupported);

    // Interactive spawn over Upgrade: tcp hijack
    let spawn_out = Arc::new(Mutex::new(String::new()));
    let spawn_err = Arc::new(Mutex::new(String::new()));
    let closed = Arc::new(AtomicBool::new(false));
    let handle = sandbox
        .spawn(
            "sh",
            Some(SpawnOptions {
                exec: ExecOptions::default(),
                pty: Some(PtySize { cols: 80, rows: 24 }),
            }),
        )
        .await
        .unwrap();
    let so = Arc::clone(&spawn_out);
    handle.on_stdout(Arc::new(move |s| so.lock().unwrap().push_str(s)));
    let se = Arc::clone(&spawn_err);
    handle.on_stderr(Arc::new(move |s| se.lock().unwrap().push_str(s)));
    let cl = Arc::clone(&closed);
    handle.on_close(Arc::new(move |_code| cl.store(true, Ordering::SeqCst)));
    handle
        .resize(PtySize {
            cols: 120,
            rows: 40,
        })
        .unwrap();
    handle.write("hello-stdin\n").unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert!(state.lock().unwrap().seen_resize);
    assert!(
        state
            .lock()
            .unwrap()
            .seen_spawn_stdin
            .contains("hello-stdin")
    );
    assert!(closed.load(Ordering::SeqCst));

    // Hibernation: CRIU checkpoint + resume, then fallback to stop when CRIU returns 501
    let hib = sandbox.hibernate().await.unwrap();
    assert!(hib.processes_preserved);
    assert_eq!(hib.mechanism, "checkpoint");
    sandbox.resume().await.unwrap();
    assert_eq!(sandbox.status(), Status::Running);

    state.lock().unwrap().checkpoint_available = false;
    let hib_fallback = sandbox.hibernate().await.unwrap();
    assert!(!hib_fallback.processes_preserved);
    assert_eq!(hib_fallback.mechanism, "stop");

    // Resource updates
    sandbox
        .set_resources(SandboxResourcesPatch {
            cpu: Some(1.5),
            memory_mb: Some(768),
            pids_limit: Some(200),
            ..SandboxResourcesPatch::default()
        })
        .await
        .unwrap();
    assert_eq!(
        sandbox
            .set_resources(SandboxResourcesPatch {
                disk_mb: Some(1024),
                ..SandboxResourcesPatch::default()
            })
            .await
            .unwrap_err(),
        SandboxError::Unsupported
    );

    // Export + import archive with root chown and after_extract hook
    let exported = sandbox
        .export_files(&SandboxArchiveExportOptions {
            max_bytes: 1024 * 1024,
            max_archive_bytes: Some(1024 * 1024),
            timeout_ms: 10_000,
        })
        .await
        .unwrap();
    assert!(!exported.is_empty());
    sandbox
        .import_files(
            &exported,
            &SandboxDirectTransferOptions {
                max_bytes: 1024 * 1024,
                max_archive_bytes: Some(1024 * 1024),
                timeout_ms: 10_000,
                cancellation: CancellationToken::new(),
                after_extract: Some("npm run post-import".to_owned()),
            },
        )
        .await
        .unwrap();
    assert!(state.lock().unwrap().seen_chown_root);
    assert!(state.lock().unwrap().seen_after_extract);

    // Templates: refuses capturing mounted volume path, commits cleanly otherwise
    assert_eq!(
        provider
            .commit_template(CommitTemplateOptions {
                sandbox_id: sandbox.id().to_owned(),
                template_id: "tpl-fail".to_owned(),
                capture_paths: Some(vec!["/workspace/src".to_owned()]),
                label: None,
            })
            .await
            .unwrap_err(),
        SandboxError::Unsupported
    );
    let tpl = provider
        .commit_template(CommitTemplateOptions {
            sandbox_id: sandbox.id().to_owned(),
            template_id: "tpl-1".to_owned(),
            capture_paths: Some(vec!["/opt/app".to_owned()]),
            label: Some("v1".to_owned()),
        })
        .await
        .unwrap();
    assert_eq!(tpl.id, "tpl-1");
    assert_eq!(tpl.label.as_deref(), Some("v1"));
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
    provider
        .publish_template("tpl-1", "ghcr.io/molecule/tpl-1:v1")
        .await
        .unwrap();
    assert!(state.lock().unwrap().seen_registry_auth);
    let fetched = provider
        .fetch_template("fetched-tpl", "ghcr.io/molecule/tpl-1:v1")
        .await
        .unwrap();
    assert_eq!(fetched.id, "fetched-tpl");

    // Describe, find, list, destroy, and template/volume cleanup
    let found = provider
        .find(&Query {
            project_id: Some("proj-1".to_owned()),
            ..Query::default()
        })
        .await
        .unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(provider.list("").await.unwrap().len(), 1);

    // Verify egress filtered + open (and probe containers are cleaned up)
    let verdict_filtered = provider.verify_egress().await.unwrap();
    assert_eq!(verdict_filtered.state, EgressFilterState::Filtered);
    state.lock().unwrap().egress_open = true;
    let verdict_open = provider.verify_egress().await.unwrap();
    assert_eq!(verdict_open.state, EgressFilterState::Open);
    assert!(state.lock().unwrap().destroyed_ids.len() >= 2);

    let destroy_count = AtomicUsize::new(0);
    provider.destroy(sandbox.id()).await.unwrap();
    destroy_count.fetch_add(1, Ordering::SeqCst);
    assert_eq!(destroy_count.load(Ordering::SeqCst), 1);
    provider.remove_template("tpl-1").await.unwrap();
    provider.remove_volume("vol-work").await.unwrap();
    assert!(!provider.volume_exists("vol-work").await.unwrap());

    // StopOnly mode check
    let stop_only_provider = DockerSandboxProvider::new(DockerSandboxConfig {
        socket_path: Some(sock_path.clone()),
        hibernation_mode: HibernationMode::StopOnly,
        ..DockerSandboxConfig::default()
    })
    .unwrap();
    let sb2 = stop_only_provider
        .create(SandboxConfig {
            project_id: "proj-2".to_owned(),
            ..SandboxConfig::default()
        })
        .await
        .unwrap();
    let hib2 = sb2.hibernate().await.unwrap();
    assert!(!hib2.processes_preserved);
    assert_eq!(hib2.mechanism, "stop");

    server_task.abort();
    let _ = std::fs::remove_file(&sock_path);
}
