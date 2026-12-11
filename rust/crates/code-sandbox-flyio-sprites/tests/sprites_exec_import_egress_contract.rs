use std::{
    collections::BTreeMap,
    io::Write,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, Query as HttpQuery},
    http::{StatusCode, header},
    response::IntoResponse,
    routing::{delete, get, post, put},
};
use flate2::{Compression, write::GzEncoder};
use futures_util::{SinkExt, StreamExt};
use molecule_api::{
    ai_agents::CancellationToken,
    code_sandbox::{
        EgressFilterState, ExecOptions, ProviderCapability, SandboxCapability, SandboxConfig,
        SandboxDirectTransferOptions, SandboxError, SandboxProvider,
    },
    http::HttpError,
    secrets::SecretValue,
};
use molecule_api_code_sandbox_flyio_sprites::{
    Config, CreateSandboxConfig, PolicyRule, STREAM_ID_EXIT, STREAM_ID_STDERR, STREAM_ID_STDIN,
    STREAM_ID_STDIN_EOF, STREAM_ID_STDOUT, Sprites,
};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{
    WebSocketStream, accept_hdr_async,
    tungstenite::{
        Message,
        handshake::server::{ErrorResponse, Request as WsRequest, Response as WsResponse},
    },
};

fn synthetic_token() -> String {
    ["sprites", "loopback", "test", "token"].join("-")
}

#[derive(Clone, Debug)]
struct RecordedExec {
    path: String,
    authorization: Option<String>,
    cmd: Vec<String>,
    exec_path: Option<String>,
    dir: Option<String>,
    env: Vec<String>,
    stdin_flag: Option<String>,
    stdin_bytes: Vec<u8>,
    saw_stdin_eof: bool,
    received_signals: Vec<String>,
}

#[derive(Clone, Debug)]
enum WsOutcome {
    Binary {
        stdout_chunks: Vec<Vec<u8>>,
        stderr_chunks: Vec<Vec<u8>>,
        exit_code: u8,
    },
    TextExit {
        stdout_chunks: Vec<Vec<u8>>,
        stderr_chunks: Vec<Vec<u8>>,
        info_frames: Vec<String>,
        exit_frame: String,
    },
    TextError {
        error_frame: String,
    },
    PrematureClose,
    Stall {
        duration: Duration,
    },
    RejectHandshake(StatusCode),
}

type WsHandler = Arc<dyn Fn(&RecordedExec) -> WsOutcome + Send + Sync>;

#[derive(Default)]
struct StubState {
    created: Vec<Value>,
    deleted_sprites: Vec<String>,
    files: BTreeMap<String, Vec<u8>>,
    deleted_files: Vec<String>,
    network_policies: Vec<(String, Value)>,
    execs: Vec<RecordedExec>,
    fail_create_status: Option<StatusCode>,
}

async fn is_websocket_upgrade(stream: &TcpStream) -> bool {
    let mut buf = [0u8; 4096];
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        let Ok(Ok(n)) = tokio::time::timeout_at(deadline, stream.peek(&mut buf)).await else {
            return false;
        };
        if n == 0 {
            return false;
        }
        let head = String::from_utf8_lossy(&buf[..n]);
        if head.contains("\r\n\r\n") || n == buf.len() {
            let lower = head.to_ascii_lowercase();
            return lower.contains("\r\nupgrade: websocket")
                || lower.contains("\r\nupgrade:websocket");
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

fn parse_exec_request(req: &WsRequest) -> RecordedExec {
    let path = req.uri().path().to_owned();
    let authorization = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .map(ToOwned::to_owned);
    let mut cmd = Vec::new();
    let mut exec_path = None;
    let mut dir = None;
    let mut env = Vec::new();
    let mut stdin_flag = None;
    if let Some(raw_query) = req.uri().query() {
        for (key, value) in url::form_urlencoded::parse(raw_query.as_bytes()) {
            match key.as_ref() {
                "cmd" => cmd.push(value.into_owned()),
                "path" => exec_path = Some(value.into_owned()),
                "dir" => dir = Some(value.into_owned()),
                "env" => env.push(value.into_owned()),
                "stdin" => stdin_flag = Some(value.into_owned()),
                _ => {}
            }
        }
    }
    RecordedExec {
        path,
        authorization,
        cmd,
        exec_path,
        dir,
        env,
        stdin_flag,
        stdin_bytes: Vec::new(),
        saw_stdin_eof: false,
        received_signals: Vec::new(),
    }
}

async fn drive_ws_client(
    mut ws: WebSocketStream<TcpStream>,
    mut recorded: RecordedExec,
    outcome: WsOutcome,
    state: Arc<Mutex<StubState>>,
    signal_notify: Arc<tokio::sync::Notify>,
) {
    // Drain client stdin / stdin-EOF frames sent on open (bounded wait so we never block tests).
    let drain_deadline = tokio::time::Instant::now() + Duration::from_millis(150);
    while let Ok(Some(Ok(msg))) = tokio::time::timeout_at(drain_deadline, ws.next()).await {
        match msg {
            Message::Binary(data) if !data.is_empty() => match data[0] {
                STREAM_ID_STDIN => recorded.stdin_bytes.extend_from_slice(&data[1..]),
                STREAM_ID_STDIN_EOF => {
                    recorded.saw_stdin_eof = true;
                    break;
                }
                _ => {}
            },
            Message::Close(_) => break,
            _ => {}
        }
    }

    // Record the request + stdin state BEFORE emitting terminal frames so client-side
    // assertions immediately after `exec().await` observe a race-free snapshot.
    let exec_index = {
        let mut guard = state.lock().unwrap();
        let idx = guard.execs.len();
        guard.execs.push(recorded);
        idx
    };

    match outcome {
        WsOutcome::Binary {
            stdout_chunks,
            stderr_chunks,
            exit_code,
        } => {
            for chunk in stdout_chunks {
                let mut frame = Vec::with_capacity(1 + chunk.len());
                frame.push(STREAM_ID_STDOUT);
                frame.extend_from_slice(&chunk);
                let _ = ws.send(Message::Binary(frame.into())).await;
            }
            for chunk in stderr_chunks {
                let mut frame = Vec::with_capacity(1 + chunk.len());
                frame.push(STREAM_ID_STDERR);
                frame.extend_from_slice(&chunk);
                let _ = ws.send(Message::Binary(frame.into())).await;
            }
            let _ = ws
                .send(Message::Binary(vec![STREAM_ID_EXIT, exit_code].into()))
                .await;
            // Hold briefly to verify the client exits immediately on EXIT without waiting for close.
            let _ = tokio::time::timeout(Duration::from_millis(50), ws.next()).await;
        }
        WsOutcome::TextExit {
            stdout_chunks,
            stderr_chunks,
            info_frames,
            exit_frame,
        } => {
            for info in info_frames {
                let _ = ws.send(Message::Text(info.into())).await;
            }
            for chunk in stdout_chunks {
                let mut frame = Vec::with_capacity(1 + chunk.len());
                frame.push(STREAM_ID_STDOUT);
                frame.extend_from_slice(&chunk);
                let _ = ws.send(Message::Binary(frame.into())).await;
            }
            for chunk in stderr_chunks {
                let mut frame = Vec::with_capacity(1 + chunk.len());
                frame.push(STREAM_ID_STDERR);
                frame.extend_from_slice(&chunk);
                let _ = ws.send(Message::Binary(frame.into())).await;
            }
            let _ = ws.send(Message::Text(exit_frame.into())).await;
            let _ = tokio::time::timeout(Duration::from_millis(50), ws.next()).await;
        }
        WsOutcome::TextError { error_frame } => {
            let _ = ws.send(Message::Text(error_frame.into())).await;
            let _ = tokio::time::timeout(Duration::from_millis(50), ws.next()).await;
        }
        WsOutcome::PrematureClose => {
            let mut frame = vec![STREAM_ID_STDOUT];
            frame.extend_from_slice(b"partial-before-drop");
            let _ = ws.send(Message::Binary(frame.into())).await;
            let _ = ws.send(Message::Close(None)).await;
        }
        WsOutcome::Stall { duration } => {
            let stall_deadline = tokio::time::Instant::now() + duration;
            while let Ok(Some(Ok(msg))) = tokio::time::timeout_at(stall_deadline, ws.next()).await {
                match msg {
                    Message::Text(text) => {
                        state.lock().unwrap().execs[exec_index]
                            .received_signals
                            .push(text.to_string());
                        signal_notify.notify_waiters();
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
        WsOutcome::RejectHandshake(_) => {}
    }
}

struct StubServer {
    endpoint: String,
    state: Arc<Mutex<StubState>>,
    signal_notify: Arc<tokio::sync::Notify>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Drop for StubServer {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

async fn start_stub_server(ws_handler: WsHandler) -> StubServer {
    let state = Arc::new(Mutex::new(StubState::default()));
    let s_create = Arc::clone(&state);
    let s_get = Arc::clone(&state);
    let s_del_sprite = Arc::clone(&state);
    let s_write = Arc::clone(&state);
    let s_read = Arc::clone(&state);
    let s_del_file = Arc::clone(&state);
    let s_net = Arc::clone(&state);

    let app = Router::new()
        .route(
            "/v1/sprites",
            post(move |Json(body): Json<Value>| {
                let s = Arc::clone(&s_create);
                async move {
                    let mut guard = s.lock().unwrap();
                    if let Some(status) = guard.fail_create_status {
                        return status.into_response();
                    }
                    let name = body["name"].as_str().unwrap().to_owned();
                    guard.created.push(body);
                    Json(json!({
                        "name": name,
                        "status": "running",
                        "url": format!("https://{name}.sprites.app")
                    }))
                    .into_response()
                }
            }),
        )
        .route(
            "/v1/sprites/{name}",
            get(move |Path(name): Path<String>| {
                let s = Arc::clone(&s_get);
                async move {
                    let guard = s.lock().unwrap();
                    if guard
                        .created
                        .iter()
                        .any(|item| item["name"].as_str() == Some(name.as_str()))
                    {
                        return Json(json!({
                            "name": name,
                            "status": "running",
                            "url": format!("https://{name}.sprites.app")
                        }))
                        .into_response();
                    }
                    StatusCode::NOT_FOUND.into_response()
                }
            })
            .delete(move |Path(name): Path<String>| {
                let s = Arc::clone(&s_del_sprite);
                async move {
                    s.lock().unwrap().deleted_sprites.push(name);
                    StatusCode::NO_CONTENT.into_response()
                }
            }),
        )
        .route(
            "/v1/sprites/{name}/fs/write",
            put(
                move |HttpQuery(q): HttpQuery<BTreeMap<String, String>>, body: Bytes| {
                    let s = Arc::clone(&s_write);
                    async move {
                        s.lock()
                            .unwrap()
                            .files
                            .insert(q["path"].clone(), body.to_vec());
                        StatusCode::OK
                    }
                },
            ),
        )
        .route(
            "/v1/sprites/{name}/fs/read",
            get(move |HttpQuery(q): HttpQuery<BTreeMap<String, String>>| {
                let s = Arc::clone(&s_read);
                async move {
                    match s.lock().unwrap().files.get(&q["path"]).cloned() {
                        Some(data) => (StatusCode::OK, data).into_response(),
                        None => StatusCode::NOT_FOUND.into_response(),
                    }
                }
            }),
        )
        .route(
            "/v1/sprites/{name}/fs/delete",
            delete(move |HttpQuery(q): HttpQuery<BTreeMap<String, String>>| {
                let s = Arc::clone(&s_del_file);
                async move {
                    let path = q["path"].clone();
                    let mut guard = s.lock().unwrap();
                    guard.deleted_files.push(path.clone());
                    if guard.files.remove(&path).is_some() {
                        StatusCode::NO_CONTENT
                    } else {
                        StatusCode::NOT_FOUND
                    }
                }
            }),
        )
        .route(
            "/v1/sprites/{name}/policy/network",
            post(move |Path(name): Path<String>, Json(body): Json<Value>| {
                let s = Arc::clone(&s_net);
                async move {
                    s.lock().unwrap().network_policies.push((name, body));
                    StatusCode::OK
                }
            }),
        );

    let axum_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let axum_addr = axum_listener.local_addr().unwrap();
    let axum_task = tokio::spawn(async move {
        let _ = axum::serve(axum_listener, app).await;
    });

    let front_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", front_listener.local_addr().unwrap());
    let ws_state = Arc::clone(&state);
    let signal_notify = Arc::new(tokio::sync::Notify::new());
    let ws_notify = Arc::clone(&signal_notify);
    let front_task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = front_listener.accept().await {
            let handler = Arc::clone(&ws_handler);
            let st = Arc::clone(&ws_state);
            let notify = Arc::clone(&ws_notify);
            tokio::spawn(async move {
                if is_websocket_upgrade(&stream).await {
                    let captured: Arc<Mutex<Option<(RecordedExec, WsOutcome)>>> =
                        Arc::new(Mutex::new(None));
                    let cap_cb = Arc::clone(&captured);
                    let accept = accept_hdr_async(
                        stream,
                        move |req: &WsRequest,
                              resp: WsResponse|
                              -> Result<WsResponse, ErrorResponse> {
                            let recorded = parse_exec_request(req);
                            let outcome = handler(&recorded);
                            if let WsOutcome::RejectHandshake(status) = outcome {
                                let err = http::Response::builder()
                                    .status(status)
                                    .body(Some("rejected".to_owned()))
                                    .unwrap();
                                return Err(err);
                            }
                            *cap_cb.lock().unwrap() = Some((recorded, outcome));
                            Ok(resp)
                        },
                    )
                    .await;
                    if let Ok(ws) = accept {
                        let taken = captured.lock().unwrap().take();
                        if let Some((recorded, outcome)) = taken {
                            drive_ws_client(ws, recorded, outcome, st, notify).await;
                        }
                    }
                } else if let Ok(mut upstream) = TcpStream::connect(axum_addr).await {
                    let _ = tokio::io::copy_bidirectional(&mut stream, &mut upstream).await;
                }
            });
        }
    });

    StubServer {
        endpoint,
        state,
        signal_notify,
        tasks: vec![front_task, axum_task],
    }
}

fn gzip_bytes(raw: &[u8]) -> Vec<u8> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(raw).unwrap();
    encoder.finish().unwrap()
}

#[tokio::test]
async fn sprites_ws_exec_streams_stdout_stderr_exit_env_dir_stdin_and_text_frames() {
    let expected_auth = format!("Bearer {}", synthetic_token());
    let ws_handler: WsHandler = Arc::new(|rec| {
        let cmd = rec.cmd.get(2).map(String::as_str).unwrap_or("");
        match cmd {
            "echo ok" => WsOutcome::Binary {
                stdout_chunks: vec![b"hello ".to_vec(), b"world\n".to_vec()],
                stderr_chunks: vec![b"warn: ".to_vec(), b"minor\n".to_vec()],
                exit_code: 0,
            },
            "exit 42" => WsOutcome::Binary {
                stdout_chunks: vec![b"before-fail".to_vec()],
                stderr_chunks: vec![b"boom\n".to_vec()],
                exit_code: 42,
            },
            "cat" => WsOutcome::Binary {
                stdout_chunks: vec![b"stdin-echo".to_vec()],
                stderr_chunks: vec![],
                exit_code: 0,
            },
            "json-exit" => WsOutcome::TextExit {
                stdout_chunks: vec![b"json-out".to_vec()],
                stderr_chunks: vec![b"json-err".to_vec()],
                info_frames: vec![r#"{"type":"session_info","tty":false}"#.to_owned()],
                exit_frame: r#"{"type":"exit","exit_code":7}"#.to_owned(),
            },
            "json-error" => WsOutcome::TextError {
                error_frame: r#"{"type":"error","error":"command launch denied"}"#.to_owned(),
            },
            "drop-early" => WsOutcome::PrematureClose,
            "sleep 10" => WsOutcome::Stall {
                duration: Duration::from_secs(2),
            },
            "unauthorized" => WsOutcome::RejectHandshake(StatusCode::UNAUTHORIZED),
            "missing" => WsOutcome::RejectHandshake(StatusCode::NOT_FOUND),
            _ => WsOutcome::Binary {
                stdout_chunks: vec![],
                stderr_chunks: vec![],
                exit_code: 0,
            },
        }
    });

    let server = start_stub_server(ws_handler).await;
    let sprites = Sprites::new(
        &SecretValue::new(synthetic_token()),
        Config {
            endpoint: server.endpoint.clone(),
            ..Config::default()
        },
    )
    .unwrap();
    let provider: Arc<dyn SandboxProvider> = Arc::new(sprites.clone());
    let sandbox = provider
        .create(SandboxConfig {
            project_id: "ws-exec".to_owned(),
            ..SandboxConfig::default()
        })
        .await
        .unwrap();

    // 1. Standard binary-framed exec with stdout + stderr + cwd + env + auth + stdin=true
    let res = sandbox
        .exec(
            "echo ok",
            Some(ExecOptions {
                cwd: Some("/workspace/app".to_owned()),
                timeout: Some(5_000),
                env: Some(BTreeMap::from([
                    ("FOO".to_owned(), "bar".to_owned()),
                    ("NODE_ENV".to_owned(), "test".to_owned()),
                ])),
            }),
        )
        .await
        .unwrap();
    assert_eq!(res.stdout, "hello world\n");
    assert_eq!(res.stderr, "warn: minor\n");
    assert_eq!(res.exit_code, 0);

    {
        let guard = server.state.lock().unwrap();
        let rec = &guard.execs[0];
        assert_eq!(rec.path, "/v1/sprites/mol-ws-exec/exec");
        assert_eq!(rec.authorization.as_deref(), Some(expected_auth.as_str()));
        assert_eq!(rec.cmd, vec!["sh", "-c", "echo ok"]);
        assert_eq!(rec.exec_path.as_deref(), Some("sh"));
        assert_eq!(rec.dir.as_deref(), Some("/workspace/app"));
        assert_eq!(rec.env, vec!["FOO=bar", "NODE_ENV=test"]);
        assert_eq!(rec.stdin_flag.as_deref(), Some("true"));
        assert!(rec.saw_stdin_eof);
    }

    // 2. Non-zero exit code resolves as Ok(ExecResult) with exit_code == 42
    let nonzero = sandbox.exec("exit 42", None).await.unwrap();
    assert_eq!(nonzero.stdout, "before-fail");
    assert_eq!(nonzero.stderr, "boom\n");
    assert_eq!(nonzero.exit_code, 42);

    // 3. Stdin streaming (stream ID 0 followed by stream ID 4 EOF) via inherent facade
    let borrowed = sprites.get("mol-ws-exec").await.unwrap().unwrap();
    let stdin_res = borrowed
        .exec_with_stdin("cat", b"payload-via-stdin", None)
        .await
        .unwrap();
    assert_eq!(stdin_res.stdout, "stdin-echo");
    assert_eq!(stdin_res.exit_code, 0);
    {
        let guard = server.state.lock().unwrap();
        let rec = guard
            .execs
            .iter()
            .find(|item| item.cmd.get(2).map(String::as_str) == Some("cat"))
            .unwrap();
        assert_eq!(rec.stdin_bytes, b"payload-via-stdin");
        assert!(rec.saw_stdin_eof);
    }

    // 4. JSON text informational + exit frame
    let text_exit = sandbox.exec("json-exit", None).await.unwrap();
    assert_eq!(text_exit.stdout, "json-out");
    assert_eq!(text_exit.stderr, "json-err");
    assert_eq!(text_exit.exit_code, 7);

    // 5. JSON text error frame -> ExecutionFailed
    assert_eq!(
        sandbox.exec("json-error", None).await.unwrap_err(),
        SandboxError::ExecutionFailed("command launch denied".to_owned())
    );

    // 6. Premature close without exit frame -> InvalidResponse (never silent exit_code 0)
    assert_eq!(
        sandbox.exec("drop-early", None).await.unwrap_err(),
        SandboxError::Transport(HttpError::InvalidResponse)
    );

    // 7. Handshake HTTP rejection -> Rejected(401) and NotFound(404)
    assert_eq!(
        sandbox.exec("unauthorized", None).await.unwrap_err(),
        SandboxError::Transport(HttpError::Rejected(401))
    );
    assert_eq!(
        sandbox.exec("missing", None).await.unwrap_err(),
        SandboxError::NotFound
    );

    // 8. Timeout sends SIGTERM and returns SandboxError::Timeout; zero timeout is invalid
    assert_eq!(
        sandbox
            .exec(
                "echo ok",
                Some(ExecOptions {
                    timeout: Some(0),
                    ..ExecOptions::default()
                }),
            )
            .await
            .unwrap_err(),
        SandboxError::InvalidConfiguration
    );
    assert_eq!(
        sandbox
            .exec(
                "sleep 10",
                Some(ExecOptions {
                    timeout: Some(120),
                    ..ExecOptions::default()
                }),
            )
            .await
            .unwrap_err(),
        SandboxError::Timeout
    );
    // Wait deterministically for the stub task to record the SIGTERM signal frame.
    let wait_deadline = tokio::time::Instant::now() + Duration::from_millis(500);
    loop {
        let notified = server.signal_notify.notified();
        let saw_sigterm = {
            let guard = server.state.lock().unwrap();
            guard
                .execs
                .iter()
                .find(|item| item.cmd.get(2).map(String::as_str) == Some("sleep 10"))
                .is_some_and(|stalled| {
                    stalled
                        .received_signals
                        .iter()
                        .any(|sig| sig.contains("SIGTERM"))
                })
        };
        if saw_sigterm {
            break;
        }
        tokio::time::timeout_at(wait_deadline, notified)
            .await
            .expect("expected SIGTERM signal frame on exec timeout");
    }
}

#[tokio::test]
async fn sprites_import_files_uploads_tar_and_targz_enforces_limits_and_cleans_up() {
    let fail_extract = Arc::new(Mutex::new(false));
    let fail_flag = Arc::clone(&fail_extract);
    let ws_handler: WsHandler = Arc::new(move |_rec| {
        if *fail_flag.lock().unwrap() {
            WsOutcome::Binary {
                stdout_chunks: vec![],
                stderr_chunks: vec![b"tar: archive corrupt\n".to_vec()],
                exit_code: 2,
            }
        } else {
            WsOutcome::Binary {
                stdout_chunks: vec![b"extracted\n".to_vec()],
                stderr_chunks: vec![],
                exit_code: 0,
            }
        }
    });

    let server = start_stub_server(ws_handler).await;
    let sprites = Sprites::new(
        &SecretValue::new(synthetic_token()),
        Config {
            endpoint: server.endpoint.clone(),
            ..Config::default()
        },
    )
    .unwrap();
    let provider: Arc<dyn SandboxProvider> = Arc::new(sprites.clone());
    assert!(provider.supports(ProviderCapability::Describe));
    assert!(provider.supports(ProviderCapability::Find));
    assert!(provider.supports(ProviderCapability::VerifyEgress));
    assert!(!provider.supports(ProviderCapability::CommitTemplate));
    assert!(!provider.supports(ProviderCapability::CreateVolume));

    let sandbox = provider
        .create(SandboxConfig {
            project_id: "import-test".to_owned(),
            ..SandboxConfig::default()
        })
        .await
        .unwrap();

    // Verify Sandbox capabilities advertised cleanly
    assert!(sandbox.supports(SandboxCapability::ReadFileBytes));
    assert!(sandbox.supports(SandboxCapability::WriteFileBytes));
    assert!(sandbox.supports(SandboxCapability::SetResources));
    assert!(sandbox.supports(SandboxCapability::ImportFiles));
    assert!(sandbox.supports(SandboxCapability::ApplyNetwork));
    assert!(!sandbox.supports(SandboxCapability::KeepAlive));
    assert!(!sandbox.supports(SandboxCapability::Spawn));
    assert!(!sandbox.supports(SandboxCapability::Hibernate));

    // 1. Plain .tar upload + hardened extraction + after_extract hook
    let raw_tar = b"plain-tar-payload-bytes";
    sandbox
        .import_files(
            raw_tar,
            &SandboxDirectTransferOptions {
                max_bytes: 1024,
                max_archive_bytes: Some(1024),
                timeout_ms: 5_000,
                cancellation: CancellationToken::new(),
                after_extract: Some("echo post-import-ok".to_owned()),
            },
        )
        .await
        .unwrap();

    {
        let guard = server.state.lock().unwrap();
        let tar_cmd = guard.execs[0].cmd[2].as_str();
        assert!(tar_cmd.contains("mkdir -p '/workspace'"));
        assert!(tar_cmd.contains("tar -xf '/tmp/mol-import-"));
        assert!(tar_cmd.contains(".tar' -C '/workspace' --no-same-owner --no-same-permissions"));
        assert!(tar_cmd.contains("&& rm -f '/tmp/mol-import-"));
        assert!(tar_cmd.ends_with("&& (echo post-import-ok)"));
        assert!(
            guard
                .deleted_files
                .iter()
                .any(|p| p.starts_with("/tmp/mol-import-") && p.ends_with(".tar"))
        );
    }

    // 2. Real gzipped .tar.gz archive -> validates with flate2 and runs `tar -xzf`
    let gz_archive = gzip_bytes(&vec![b'A'; 2048]);
    assert!(gz_archive.len() < 256);
    sandbox
        .import_files(
            &gz_archive,
            &SandboxDirectTransferOptions {
                max_bytes: 4096,
                max_archive_bytes: Some(1024),
                timeout_ms: 5_000,
                cancellation: CancellationToken::new(),
                after_extract: None,
            },
        )
        .await
        .unwrap();

    {
        let guard = server.state.lock().unwrap();
        let gz_cmd = guard.execs[1].cmd[2].as_str();
        assert!(gz_cmd.contains("tar -xzf '/tmp/mol-import-"));
        assert!(gz_cmd.contains(".tar.gz' -C '/workspace' --no-same-owner --no-same-permissions"));
    }

    // 3. Inherent SpriteSandbox::import_files targets explicit path with shell single-quote escaping
    let borrowed = sprites
        .create(&CreateSandboxConfig {
            project_id: "import-path".to_owned(),
            ..CreateSandboxConfig::default()
        })
        .await
        .unwrap();
    borrowed
        .import_files("/workspace/user's-app", raw_tar)
        .await
        .unwrap();
    {
        let guard = server.state.lock().unwrap();
        let path_cmd = guard.execs[2].cmd[2].as_str();
        assert!(path_cmd.contains("-C '/workspace/user'\\''s-app'"));
    }

    // 4. Security & budget guards reject BEFORE uploading to the sprite
    let writes_before = server.state.lock().unwrap().deleted_files.len();
    let execs_before = server.state.lock().unwrap().execs.len();

    // 4a. Gzip bomb: compressed < max_archive_bytes (1024), uncompressed (2048) > max_bytes (512)
    assert_eq!(
        sandbox
            .import_files(
                &gz_archive,
                &SandboxDirectTransferOptions {
                    max_bytes: 512,
                    max_archive_bytes: Some(1024),
                    timeout_ms: 5_000,
                    cancellation: CancellationToken::new(),
                    after_extract: None,
                },
            )
            .await
            .unwrap_err(),
        SandboxError::InvalidConfiguration
    );

    // 4b. Corrupt gzip bytes
    assert_eq!(
        sandbox
            .import_files(
                &[0x1f, 0x8b, 0xff, 0x00, 0xde, 0xad],
                &SandboxDirectTransferOptions {
                    max_bytes: 4096,
                    max_archive_bytes: Some(4096),
                    timeout_ms: 5_000,
                    cancellation: CancellationToken::new(),
                    after_extract: None,
                },
            )
            .await
            .unwrap_err(),
        SandboxError::InvalidConfiguration
    );

    // 4c. Oversized compressed archive
    assert_eq!(
        sandbox
            .import_files(
                raw_tar,
                &SandboxDirectTransferOptions {
                    max_bytes: 4096,
                    max_archive_bytes: Some(4),
                    timeout_ms: 5_000,
                    cancellation: CancellationToken::new(),
                    after_extract: None,
                },
            )
            .await
            .unwrap_err(),
        SandboxError::InvalidConfiguration
    );

    // 4d. Pre-cancelled transfer
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert_eq!(
        sandbox
            .import_files(
                raw_tar,
                &SandboxDirectTransferOptions {
                    max_bytes: 4096,
                    max_archive_bytes: Some(4096),
                    timeout_ms: 5_000,
                    cancellation: cancelled,
                    after_extract: None,
                },
            )
            .await
            .unwrap_err(),
        SandboxError::Timeout
    );

    assert_eq!(server.state.lock().unwrap().execs.len(), execs_before);
    assert_eq!(
        server.state.lock().unwrap().deleted_files.len(),
        writes_before
    );

    // 5. Extraction failure returns ExecutionFailed AND cleans up temp archive via FS delete
    *fail_extract.lock().unwrap() = true;
    let err = sandbox
        .import_files(
            raw_tar,
            &SandboxDirectTransferOptions {
                max_bytes: 4096,
                max_archive_bytes: Some(4096),
                timeout_ms: 5_000,
                cancellation: CancellationToken::new(),
                after_extract: None,
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(err, SandboxError::ExecutionFailed(msg) if msg.contains("archive corrupt")));
    assert_eq!(
        server.state.lock().unwrap().deleted_files.len(),
        writes_before + 1
    );
}

#[tokio::test]
async fn sprites_verify_egress_proves_filtered_open_propagation_inconclusive_and_reaps_probe() {
    #[derive(Clone, Default)]
    struct ProbeBehavior {
        example_outcomes: Vec<bool>,
        allowed_reachable: bool,
        fail_exec: bool,
    }

    let behavior = Arc::new(Mutex::new(ProbeBehavior::default()));
    let probe_counts = Arc::new(Mutex::new(BTreeMap::<String, usize>::new()));
    let b_ws = Arc::clone(&behavior);
    let c_ws = Arc::clone(&probe_counts);

    let ws_handler: WsHandler = Arc::new(move |rec| {
        let cmd = rec.cmd.get(2).map(String::as_str).unwrap_or("");
        let guard = b_ws.lock().unwrap();
        if guard.fail_exec {
            return WsOutcome::RejectHandshake(StatusCode::INTERNAL_SERVER_ERROR);
        }
        let host = cmd
            .split("https://")
            .nth(1)
            .and_then(|rest| rest.split_whitespace().next())
            .unwrap_or("")
            .to_owned();
        let count = {
            let mut counts = c_ws.lock().unwrap();
            let entry = counts.entry(host.clone()).or_insert(0);
            let current = *entry;
            *entry += 1;
            current
        };
        let reachable = if host == "example.com" {
            if count < guard.example_outcomes.len() {
                guard.example_outcomes[count]
            } else {
                guard.example_outcomes.last().copied().unwrap_or(false)
            }
        } else {
            guard.allowed_reachable
        };
        let out = if reachable {
            b"OK\n".to_vec()
        } else {
            b"BLOCKED\n".to_vec()
        };
        WsOutcome::Binary {
            stdout_chunks: vec![out],
            stderr_chunks: vec![],
            exit_code: 0,
        }
    });

    let server = start_stub_server(ws_handler).await;
    let rules = vec![PolicyRule {
        domain: "registry.npmjs.org".to_owned(),
        action: "allow".to_owned(),
    }];

    let make_provider =
        |network_rules: Vec<PolicyRule>, propagation: Duration| -> Arc<dyn SandboxProvider> {
            Arc::new(
                Sprites::new(
                    &SecretValue::new(synthetic_token()),
                    Config {
                        endpoint: server.endpoint.clone(),
                        default_network_rules: network_rules,
                        egress_propagation: propagation,
                        ..Config::default()
                    },
                )
                .unwrap(),
            )
        };

    // Case 1: Filtered (allowed connects, canary blocked), probe sprite created with auth=sprite & reaped
    *behavior.lock().unwrap() = ProbeBehavior {
        example_outcomes: vec![false],
        allowed_reachable: true,
        fail_exec: false,
    };
    probe_counts.lock().unwrap().clear();
    let verdict = make_provider(rules.clone(), Duration::ZERO)
        .verify_egress()
        .await
        .unwrap();
    assert_eq!(verdict.state, EgressFilterState::Filtered);
    assert!(verdict.detail.contains("registry.npmjs.org"));
    {
        let guard = server.state.lock().unwrap();
        assert_eq!(
            guard.created.last().unwrap()["url_settings"]["auth"],
            "sprite"
        );
        assert_eq!(guard.network_policies.len(), 1);
        assert!(
            guard
                .deleted_sprites
                .iter()
                .any(|name| name.starts_with("mol-egress-probe-"))
        );
    }

    // Case 2: Policy propagation race -> canary OK once, then BLOCKED -> retries and returns Filtered
    *behavior.lock().unwrap() = ProbeBehavior {
        example_outcomes: vec![true, false],
        allowed_reachable: true,
        fail_exec: false,
    };
    probe_counts.lock().unwrap().clear();
    let verdict = make_provider(rules.clone(), Duration::from_millis(300))
        .verify_egress()
        .await
        .unwrap();
    assert_eq!(verdict.state, EgressFilterState::Filtered);
    assert!(probe_counts.lock().unwrap()["example.com"] >= 2);

    // Case 3: Open despite configured policy (canary stays reachable)
    *behavior.lock().unwrap() = ProbeBehavior {
        example_outcomes: vec![true],
        allowed_reachable: true,
        fail_exec: false,
    };
    probe_counts.lock().unwrap().clear();
    let verdict = make_provider(rules.clone(), Duration::ZERO)
        .verify_egress()
        .await
        .unwrap();
    assert_eq!(verdict.state, EgressFilterState::Open);
    assert!(verdict.remediation.is_some());

    // Case 4: Open when no rules configured and canary connects
    *behavior.lock().unwrap() = ProbeBehavior {
        example_outcomes: vec![true],
        allowed_reachable: false,
        fail_exec: false,
    };
    probe_counts.lock().unwrap().clear();
    let verdict = make_provider(Vec::new(), Duration::from_secs(30))
        .verify_egress()
        .await
        .unwrap();
    assert_eq!(verdict.state, EgressFilterState::Open);
    assert!(
        verdict
            .remediation
            .as_deref()
            .unwrap()
            .contains("default_network_rules")
    );
    assert_eq!(probe_counts.lock().unwrap()["example.com"], 1);

    // Case 5: Inconclusive when both allowed target and canary fail
    *behavior.lock().unwrap() = ProbeBehavior {
        example_outcomes: vec![false],
        allowed_reachable: false,
        fail_exec: false,
    };
    probe_counts.lock().unwrap().clear();
    let verdict = make_provider(rules.clone(), Duration::ZERO)
        .verify_egress()
        .await
        .unwrap();
    assert_eq!(verdict.state, EgressFilterState::Inconclusive);

    // Case 6: Inconclusive when no rules configured and canary fails
    *behavior.lock().unwrap() = ProbeBehavior {
        example_outcomes: vec![false],
        allowed_reachable: false,
        fail_exec: false,
    };
    probe_counts.lock().unwrap().clear();
    let verdict = make_provider(Vec::new(), Duration::ZERO)
        .verify_egress()
        .await
        .unwrap();
    assert_eq!(verdict.state, EgressFilterState::Inconclusive);

    // Case 7: Inconclusive when exec WebSocket fails — probe sprite is STILL reaped
    let deletes_before = server.state.lock().unwrap().deleted_sprites.len();
    *behavior.lock().unwrap() = ProbeBehavior {
        example_outcomes: vec![],
        allowed_reachable: false,
        fail_exec: true,
    };
    let verdict = make_provider(rules.clone(), Duration::ZERO)
        .verify_egress()
        .await
        .unwrap();
    assert_eq!(verdict.state, EgressFilterState::Inconclusive);
    assert!(verdict.detail.contains("could not run"));
    assert_eq!(
        server.state.lock().unwrap().deleted_sprites.len(),
        deletes_before + 1
    );

    // Case 8: Inconclusive when probe sprite creation fails (503) — never Filtered, no spurious DELETE
    let deletes_before_503 = server.state.lock().unwrap().deleted_sprites.len();
    server.state.lock().unwrap().fail_create_status = Some(StatusCode::SERVICE_UNAVAILABLE);
    let verdict = make_provider(rules, Duration::ZERO)
        .verify_egress()
        .await
        .unwrap();
    assert_eq!(verdict.state, EgressFilterState::Inconclusive);
    assert!(verdict.detail.contains("could not run"));
    assert_eq!(
        server.state.lock().unwrap().deleted_sprites.len(),
        deletes_before_503
    );
}
