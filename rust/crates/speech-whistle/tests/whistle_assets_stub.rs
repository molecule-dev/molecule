use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use futures_util::{StreamExt, stream};
use molecule_api::{
    ai_speech::{
        SpeechProvider, SpeechRecording, TranscribeParams, TranscribeStreamParams,
        TranscriptionStreamEvent,
    },
    http::HttpError,
};
use molecule_api_ai_speech_whistle::{
    ModelProgressEvent, ModelProgressStatus, WHISTLE_SAMPLE_RATE, Whistle, WhistleAssetOptions,
    WhistleEngineErrorCode, WhistleSpeechConfig, create_provider_with_config, derive_wasm_url,
    ensure_whistle_assets, ensure_whistle_assets_with_events,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};

static DIR_SEQ: AtomicU64 = AtomicU64::new(0);

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let id = DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("{prefix}-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Clone)]
enum Route {
    Static {
        status: u16,
        body: Vec<u8>,
        chunk_size: usize,
        send_content_length: bool,
    },
    Redirect {
        location: String,
    },
    Hang {
        delay: Duration,
    },
    TruncateMidStream {
        declared_len: usize,
        partial_body: Vec<u8>,
    },
}

struct StubServer {
    base_url: String,
    routes: Arc<Mutex<HashMap<String, Route>>>,
    requests: Arc<Mutex<Vec<String>>>,
    task: JoinHandle<()>,
}

impl StubServer {
    async fn start(initial_routes: HashMap<String, Route>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let routes = Arc::new(Mutex::new(initial_routes));
        let requests = Arc::new(Mutex::new(Vec::new()));

        let routes_bg = Arc::clone(&routes);
        let requests_bg = Arc::clone(&requests);
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let routes_conn = Arc::clone(&routes_bg);
                let requests_conn = Arc::clone(&requests_bg);
                tokio::spawn(async move {
                    handle_connection(stream, routes_conn, requests_conn).await;
                });
            }
        });

        Self {
            base_url: format!("http://{addr}"),
            routes,
            requests,
            task,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base_url)
    }

    fn set_route(&self, path: &str, route: Route) {
        self.routes.lock().unwrap().insert(path.to_owned(), route);
    }

    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }

    fn clear_requests(&self) {
        self.requests.lock().unwrap().clear();
    }
}

impl Drop for StubServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn handle_connection(
    mut stream: TcpStream,
    routes: Arc<Mutex<HashMap<String, Route>>>,
    requests: Arc<Mutex<Vec<String>>>,
) {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        match stream.read(&mut chunk).await {
            Ok(0) => return,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 16_384 {
                    break;
                }
            }
            Err(_) => return,
        }
    }

    let request_text = String::from_utf8_lossy(&buf);
    let first_line = request_text.lines().next().unwrap_or_default();
    let target = first_line.split_whitespace().nth(1).unwrap_or("/");
    let path_only = target.split('?').next().unwrap_or(target).to_owned();
    requests.lock().unwrap().push(path_only.clone());

    let route = routes.lock().unwrap().get(&path_only).cloned();
    match route {
        Some(Route::Static {
            status,
            body,
            chunk_size,
            send_content_length,
        }) => {
            let reason = match status {
                200 => "OK",
                403 => "Forbidden",
                404 => "Not Found",
                500 => "Internal Server Error",
                _ => "Status",
            };
            if send_content_length {
                let header = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                if stream.write_all(header.as_bytes()).await.is_err() {
                    return;
                }
                let step = chunk_size.max(1);
                for piece in body.chunks(step) {
                    if stream.write_all(piece).await.is_err() {
                        return;
                    }
                    let _ = stream.flush().await;
                    tokio::task::yield_now().await;
                }
            } else {
                let header = format!(
                    "HTTP/1.1 {status} {reason}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
                );
                if stream.write_all(header.as_bytes()).await.is_err() {
                    return;
                }
                let step = chunk_size.max(1);
                for piece in body.chunks(step) {
                    let prefix = format!("{:x}\r\n", piece.len());
                    if stream.write_all(prefix.as_bytes()).await.is_err()
                        || stream.write_all(piece).await.is_err()
                        || stream.write_all(b"\r\n").await.is_err()
                    {
                        return;
                    }
                    let _ = stream.flush().await;
                    tokio::task::yield_now().await;
                }
                let _ = stream.write_all(b"0\r\n\r\n").await;
            }
            let _ = stream.shutdown().await;
        }
        Some(Route::Redirect { location }) => {
            let response = format!(
                "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
        Some(Route::Hang { delay }) => {
            tokio::time::sleep(delay).await;
            let _ = stream.shutdown().await;
        }
        Some(Route::TruncateMidStream {
            declared_len,
            partial_body,
        }) => {
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {declared_len}\r\nConnection: close\r\n\r\n"
            );
            let _ = stream.write_all(header.as_bytes()).await;
            let _ = stream.write_all(&partial_body).await;
            let _ = stream.flush().await;
            let _ = stream.shutdown().await;
        }
        None => {
            let response =
                b"HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found";
            let _ = stream.write_all(response).await;
            let _ = stream.shutdown().await;
        }
    }
}

fn find_tmp_files(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(".tmp"))
            {
                found.push(path);
            }
        }
    }
    found
}

fn find_node() -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join("node"))
        .find(|path| path.is_absolute() && path.is_file())
}

fn build_pcm16_wav(sample_rate: u32, samples: &[i16]) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + data_bytes as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for &sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

#[tokio::test]
async fn whistle_assets_stub_downloads_sibling_wasm_reports_progress_and_reuses_cache() {
    let glue_bytes = b"var createNeedle = async function () { return {}; };\n".to_vec();
    let wasm_bytes: Vec<u8> = (0..4096).map(|i| ((i * 13 + 7) % 251) as u8).collect();
    let wasm_v2_bytes: Vec<u8> = (0..2048).map(|i| ((i * 5 + 3) % 241) as u8).collect();
    let weights_bytes: Vec<u8> = (0..8192).map(|i| ((i * 17 + 11) % 239) as u8).collect();

    let mut routes = HashMap::new();
    routes.insert(
        "/engine/v1/needle.js".into(),
        Route::Static {
            status: 200,
            body: glue_bytes.clone(),
            chunk_size: 20,
            send_content_length: true,
        },
    );
    routes.insert(
        "/engine/v1/needle.wasm".into(),
        Route::Static {
            status: 200,
            body: wasm_bytes.clone(),
            chunk_size: 1024,
            send_content_length: true,
        },
    );
    routes.insert(
        "/engine/v2/needle.wasm".into(),
        Route::Static {
            status: 200,
            body: wasm_v2_bytes.clone(),
            chunk_size: 1024,
            send_content_length: true,
        },
    );
    routes.insert(
        "/models/whistle.cact".into(),
        Route::Static {
            status: 200,
            body: weights_bytes.clone(),
            chunk_size: 2048,
            send_content_length: true,
        },
    );
    routes.insert(
        "/chunked/whistle.cact".into(),
        Route::Static {
            status: 200,
            body: weights_bytes.clone(),
            chunk_size: 2048,
            send_content_length: false,
        },
    );

    let server = StubServer::start(routes).await;
    let engine_url = server.url("/engine/v1/needle.js");
    let weights_url = server.url("/models/whistle.cact");
    assert_eq!(
        derive_wasm_url(&engine_url).unwrap(),
        server.url("/engine/v1/needle.wasm")
    );

    let cache = TempDirGuard::new("molecule-whistle-cache");
    let mut options = WhistleAssetOptions::new(cache.path());
    options.engine_url = Some(engine_url.clone());
    options.weights_url = Some(weights_url.clone());
    options.read_env = false;

    let mut progress_samples: Vec<(u64, Option<u64>)> = Vec::new();
    let assets = ensure_whistle_assets(
        &options,
        Some(&mut |downloaded, total| {
            progress_samples.push((downloaded, total));
        }),
    )
    .await
    .unwrap();

    // Sibling needle.wasm derived automatically and all 3 assets fetched in order.
    assert_eq!(
        server.requests(),
        vec![
            "/engine/v1/needle.js",
            "/engine/v1/needle.wasm",
            "/models/whistle.cact",
        ]
    );
    assert!(assets.glue.is_absolute());
    assert!(assets.wasm.is_absolute());
    assert!(assets.weights.is_absolute());
    assert_eq!(assets.glue.file_name().unwrap(), "needle.js");
    assert_eq!(assets.wasm.file_name().unwrap(), "needle.wasm");
    assert_eq!(assets.weights.file_name().unwrap(), "whistle.cact");
    assert_eq!(fs::read(&assets.glue).unwrap(), glue_bytes);
    assert_eq!(fs::read(&assets.wasm).unwrap(), wasm_bytes);
    assert_eq!(fs::read(&assets.weights).unwrap(), weights_bytes);
    assert!(
        find_tmp_files(cache.path()).is_empty(),
        "atomic rename must leave zero .tmp files"
    );

    // Progress callback recorded multi-chunk updates reaching exact totals for each file.
    assert!(progress_samples.len() >= 3);
    assert!(progress_samples.contains(&(glue_bytes.len() as u64, Some(glue_bytes.len() as u64))));
    assert!(progress_samples.contains(&(wasm_bytes.len() as u64, Some(wasm_bytes.len() as u64))));
    assert!(
        progress_samples.contains(&(weights_bytes.len() as u64, Some(weights_bytes.len() as u64)))
    );

    // Idempotent cache hit: second call issues zero HTTP requests and zero download callbacks.
    server.clear_requests();
    let mut second_progress = Vec::new();
    let cached = ensure_whistle_assets(
        &options,
        Some(&mut |downloaded, total| second_progress.push((downloaded, total))),
    )
    .await
    .unwrap();
    assert_eq!(cached, assets);
    assert!(server.requests().is_empty());
    assert!(second_progress.is_empty());

    // Distinct wasm_url gets its own cache slot while reusing cached glue & weights.
    let mut options_v2 = options.clone();
    options_v2.wasm_url = Some(server.url("/engine/v2/needle.wasm"));
    let assets_v2 = ensure_whistle_assets(&options_v2, None).await.unwrap();
    assert_eq!(server.requests(), vec!["/engine/v2/needle.wasm"]);
    assert_eq!(assets_v2.glue, assets.glue);
    assert_eq!(assets_v2.weights, assets.weights);
    assert_ne!(assets_v2.wasm, assets.wasm);
    assert_eq!(fs::read(&assets_v2.wasm).unwrap(), wasm_v2_bytes);

    // Structured ModelProgressEvent sequence on fresh cache (Loading -> Downloading -> Ready).
    server.clear_requests();
    let event_cache = TempDirGuard::new("molecule-whistle-events");
    let mut event_opts = WhistleAssetOptions::new(event_cache.path());
    event_opts.engine_url = Some(engine_url.clone());
    event_opts.weights_url = Some(weights_url.clone());
    event_opts.read_env = false;
    let mut events: Vec<ModelProgressEvent> = Vec::new();
    ensure_whistle_assets_with_events(&event_opts, Some(&mut |ev| events.push(ev)))
        .await
        .unwrap();
    assert_eq!(events.first().unwrap().status, ModelProgressStatus::Loading);
    assert_eq!(events.last().unwrap().status, ModelProgressStatus::Ready);
    for file in ["needle.js", "needle.wasm", "whistle.cact"] {
        assert!(
            events
                .iter()
                .any(|ev| ev.status == ModelProgressStatus::Downloading
                    && ev.file.as_deref() == Some(file)
                    && ev.progress == Some(100)),
            "expected 100% downloading event for {file}"
        );
    }

    // Chunked transfer encoding (no Content-Length) reports total_bytes = None and caches cleanly.
    server.clear_requests();
    let mut chunked_opts = options.clone();
    chunked_opts.weights_url = Some(server.url("/chunked/whistle.cact"));
    let mut chunked_progress = Vec::new();
    let chunked_assets = ensure_whistle_assets(
        &chunked_opts,
        Some(&mut |downloaded, total| chunked_progress.push((downloaded, total))),
    )
    .await
    .unwrap();
    assert_eq!(server.requests(), vec!["/chunked/whistle.cact"]);
    assert_eq!(fs::read(&chunked_assets.weights).unwrap(), weights_bytes);
    assert!(chunked_progress.iter().all(|(_, total)| total.is_none()));
    assert_eq!(
        chunked_progress.last().copied(),
        Some((weights_bytes.len() as u64, None))
    );

    // Concurrent calls on a cold cache serialize per-path and download each file once.
    server.clear_requests();
    let race_cache = TempDirGuard::new("molecule-whistle-race");
    let nested_race_dir = race_cache.path().join("nested").join("assets");
    let mut race_opts = WhistleAssetOptions::new(&nested_race_dir);
    race_opts.engine_url = Some(engine_url.clone());
    race_opts.weights_url = Some(weights_url.clone());
    race_opts.read_env = false;
    let (r1, r2) = tokio::join!(
        ensure_whistle_assets(&race_opts, None),
        ensure_whistle_assets(&race_opts, None),
    );
    let raced = r1.unwrap();
    assert_eq!(raced, r2.unwrap());
    assert_eq!(server.requests().len(), 3);

    // Zero-byte corrupt cached file is treated as a cache miss and atomically replaced.
    server.clear_requests();
    fs::write(&raced.weights, b"").unwrap();
    let repaired = ensure_whistle_assets(&race_opts, None).await.unwrap();
    assert_eq!(repaired.weights, raced.weights);
    assert_eq!(server.requests(), vec!["/models/whistle.cact"]);
    assert_eq!(fs::read(&repaired.weights).unwrap(), weights_bytes);

    // HTTP 302 redirect (as used by Hugging Face CDN) is followed cleanly.
    server.clear_requests();
    server.set_route(
        "/redirect/whistle.cact",
        Route::Redirect {
            location: server.url("/models/whistle.cact"),
        },
    );
    let mut redir_opts = options;
    redir_opts.weights_url = Some(server.url("/redirect/whistle.cact"));
    let redir_assets = ensure_whistle_assets(&redir_opts, None).await.unwrap();
    assert_eq!(
        server.requests(),
        vec!["/redirect/whistle.cact", "/models/whistle.cact"]
    );
    assert_eq!(fs::read(&redir_assets.weights).unwrap(), weights_bytes);
}

#[tokio::test]
async fn whistle_assets_stub_handles_http_errors_truncation_env_precedence_and_recovery() {
    let glue_bytes = b"var createNeedle = async function () { return {}; };\n".to_vec();
    let wasm_bytes = vec![0x61u8; 256];
    let weights_bytes = vec![0x42u8; 512];

    let mut routes = HashMap::new();
    routes.insert(
        "/ok/needle.js".into(),
        Route::Static {
            status: 200,
            body: glue_bytes.clone(),
            chunk_size: 128,
            send_content_length: true,
        },
    );
    routes.insert(
        "/ok/needle.wasm".into(),
        Route::Static {
            status: 200,
            body: wasm_bytes.clone(),
            chunk_size: 128,
            send_content_length: true,
        },
    );
    routes.insert(
        "/ok/whistle.cact".into(),
        Route::Static {
            status: 200,
            body: weights_bytes.clone(),
            chunk_size: 128,
            send_content_length: true,
        },
    );
    routes.insert(
        "/forbidden/whistle.cact".into(),
        Route::Static {
            status: 403,
            body: b"forbidden".to_vec(),
            chunk_size: 64,
            send_content_length: true,
        },
    );
    routes.insert(
        "/broken-wasm/needle.js".into(),
        Route::Static {
            status: 200,
            body: glue_bytes.clone(),
            chunk_size: 128,
            send_content_length: true,
        },
    );
    routes.insert(
        "/broken-wasm/needle.wasm".into(),
        Route::Static {
            status: 500,
            body: b"boom".to_vec(),
            chunk_size: 64,
            send_content_length: true,
        },
    );
    routes.insert(
        "/truncated/whistle.cact".into(),
        Route::TruncateMidStream {
            declared_len: 4096,
            partial_body: vec![0x99u8; 128],
        },
    );
    routes.insert(
        "/empty/whistle.cact".into(),
        Route::Static {
            status: 200,
            body: Vec::new(),
            chunk_size: 64,
            send_content_length: true,
        },
    );

    let server = StubServer::start(routes).await;
    let cache = TempDirGuard::new("molecule-whistle-errors");

    // 404 on needle.js surfaces WhistleEngineError(DownloadFailed) and emits Error event.
    let mut opts_404 = WhistleAssetOptions::new(cache.path());
    opts_404.engine_url = Some(server.url("/missing/needle.js"));
    opts_404.weights_url = Some(server.url("/ok/whistle.cact"));
    opts_404.read_env = false;
    let mut err_events = Vec::new();
    let err_404 = ensure_whistle_assets_with_events(&opts_404, Some(&mut |ev| err_events.push(ev)))
        .await
        .unwrap_err();
    assert_eq!(err_404.code, WhistleEngineErrorCode::DownloadFailed);
    assert!(err_404.message.contains("404"));
    assert_eq!(
        err_events.last().map(|ev| ev.status),
        Some(ModelProgressStatus::Error)
    );
    assert!(find_tmp_files(cache.path()).is_empty());

    // 403 on weights -> DownloadFailed.
    let mut opts_403 = WhistleAssetOptions::new(cache.path());
    opts_403.engine_url = Some(server.url("/ok/needle.js"));
    opts_403.weights_url = Some(server.url("/forbidden/whistle.cact"));
    opts_403.read_env = false;
    let err_403 = ensure_whistle_assets(&opts_403, None).await.unwrap_err();
    assert_eq!(err_403.code, WhistleEngineErrorCode::DownloadFailed);
    assert!(err_403.message.contains("403"));
    assert!(find_tmp_files(cache.path()).is_empty());

    // 500 on derived sibling needle.wasm -> DownloadFailed.
    let mut opts_500 = WhistleAssetOptions::new(cache.path());
    opts_500.engine_url = Some(server.url("/broken-wasm/needle.js"));
    opts_500.weights_url = Some(server.url("/ok/whistle.cact"));
    opts_500.read_env = false;
    let err_500 = ensure_whistle_assets(&opts_500, None).await.unwrap_err();
    assert_eq!(err_500.code, WhistleEngineErrorCode::DownloadFailed);
    assert!(err_500.message.contains("500"));
    assert!(find_tmp_files(cache.path()).is_empty());

    // Mid-stream TCP truncation -> DownloadFailed, no partial cache or .tmp left behind.
    let mut opts_trunc = WhistleAssetOptions::new(cache.path());
    opts_trunc.engine_url = Some(server.url("/ok/needle.js"));
    opts_trunc.weights_url = Some(server.url("/truncated/whistle.cact"));
    opts_trunc.read_env = false;
    let err_trunc = ensure_whistle_assets(&opts_trunc, None).await.unwrap_err();
    assert_eq!(err_trunc.code, WhistleEngineErrorCode::DownloadFailed);
    assert!(find_tmp_files(cache.path()).is_empty());

    // Empty 200 body -> DownloadFailed.
    let mut opts_empty = WhistleAssetOptions::new(cache.path());
    opts_empty.engine_url = Some(server.url("/ok/needle.js"));
    opts_empty.weights_url = Some(server.url("/empty/whistle.cact"));
    opts_empty.read_env = false;
    let err_empty = ensure_whistle_assets(&opts_empty, None).await.unwrap_err();
    assert_eq!(err_empty.code, WhistleEngineErrorCode::DownloadFailed);
    assert!(find_tmp_files(cache.path()).is_empty());

    // Download timeout surfaces DownloadFailed and leaves no .tmp files.
    server.set_route(
        "/hang/whistle.cact",
        Route::Hang {
            delay: Duration::from_secs(5),
        },
    );
    let mut opts_timeout = WhistleAssetOptions::new(cache.path());
    opts_timeout.engine_url = Some(server.url("/ok/needle.js"));
    opts_timeout.weights_url = Some(server.url("/hang/whistle.cact"));
    opts_timeout.download_timeout = Duration::from_millis(120);
    opts_timeout.read_env = false;
    let err_timeout = ensure_whistle_assets(&opts_timeout, None)
        .await
        .unwrap_err();
    assert_eq!(err_timeout.code, WhistleEngineErrorCode::DownloadFailed);
    assert!(find_tmp_files(cache.path()).is_empty());

    // Recovery after transient 404: once route is served, retry succeeds cleanly.
    server.set_route(
        "/missing/needle.js",
        Route::Static {
            status: 200,
            body: glue_bytes.clone(),
            chunk_size: 128,
            send_content_length: true,
        },
    );
    server.set_route(
        "/missing/needle.wasm",
        Route::Static {
            status: 200,
            body: wasm_bytes.clone(),
            chunk_size: 128,
            send_content_length: true,
        },
    );
    let recovered = ensure_whistle_assets(&opts_404, None).await.unwrap();
    assert_eq!(fs::read(&recovered.glue).unwrap(), glue_bytes);
    assert_eq!(fs::read(&recovered.wasm).unwrap(), wasm_bytes);

    // Invalid URL scheme & unpaired local engine_path without wasm_path.
    let mut bad_scheme = WhistleAssetOptions::new(cache.path());
    bad_scheme.engine_url = Some("file:///tmp/needle.js".into());
    bad_scheme.weights_url = Some(server.url("/ok/whistle.cact"));
    bad_scheme.read_env = false;
    assert_eq!(
        ensure_whistle_assets(&bad_scheme, None)
            .await
            .unwrap_err()
            .code,
        WhistleEngineErrorCode::DownloadFailed
    );

    let mut unpaired = WhistleAssetOptions::new(cache.path());
    unpaired.engine_path = Some(cache.path().join("only-glue.js"));
    unpaired.read_env = false;
    let unpaired_err = ensure_whistle_assets(&unpaired, None).await.unwrap_err();
    assert_eq!(unpaired_err.code, WhistleEngineErrorCode::DownloadFailed);
    assert!(unpaired_err.message.contains("together"));

    // Environment resolution via from_env_with:
    // 1. WHISTLE_ENGINE_URL + WHISTLE_WEIGHTS_URL downloads from stub server.
    server.clear_requests();
    let env_cache = TempDirGuard::new("molecule-whistle-env");
    let env_map = HashMap::from([
        ("WHISTLE_ENGINE_URL", server.url("/ok/needle.js")),
        ("WHISTLE_WEIGHTS_URL", server.url("/ok/whistle.cact")),
    ]);
    let env_opts =
        WhistleAssetOptions::from_env_with(env_cache.path(), |k| env_map.get(k).cloned());
    let env_assets = ensure_whistle_assets(&env_opts, None).await.unwrap();
    assert_eq!(
        server.requests(),
        vec!["/ok/needle.js", "/ok/needle.wasm", "/ok/whistle.cact"]
    );
    assert_eq!(fs::read(&env_assets.weights).unwrap(), weights_bytes);

    // 2. Local NEEDLE_WHISTLE_WEIGHTS wins over WHISTLE_WEIGHTS_URL (no network fetch for weights).
    server.clear_requests();
    let local_weights = env_cache.path().join("local-whistle.cact");
    fs::write(&local_weights, b"LOCAL_WEIGHTS_BYTES").unwrap();
    let env_local_cache = TempDirGuard::new("molecule-whistle-env-local");
    let env_map_local = HashMap::from([
        ("WHISTLE_ENGINE_URL", server.url("/ok/needle.js")),
        ("WHISTLE_WEIGHTS_URL", server.url("/forbidden/whistle.cact")),
        (
            "NEEDLE_WHISTLE_WEIGHTS",
            local_weights.to_string_lossy().into_owned(),
        ),
    ]);
    let env_local_opts = WhistleAssetOptions::from_env_with(env_local_cache.path(), |k| {
        env_map_local.get(k).cloned()
    });
    let env_local_assets = ensure_whistle_assets(&env_local_opts, None).await.unwrap();
    assert_eq!(server.requests(), vec!["/ok/needle.js", "/ok/needle.wasm"]);
    assert_eq!(env_local_assets.weights, local_weights);

    // 3. Unpaired NEEDLE_ENGINE_PATH without NEEDLE_WASM_PATH fails cleanly.
    let env_unpaired = HashMap::from([("NEEDLE_ENGINE_PATH", "/opt/needle.js".to_owned())]);
    let env_unpaired_opts = WhistleAssetOptions::from_env_with(env_local_cache.path(), |k| {
        env_unpaired.get(k).cloned()
    });
    assert_eq!(
        ensure_whistle_assets(&env_unpaired_opts, None)
            .await
            .unwrap_err()
            .code,
        WhistleEngineErrorCode::DownloadFailed
    );
}

#[tokio::test]
async fn whistle_provider_auto_downloads_assets_transcribes_and_streams_over_stub_server() {
    let Some(node) = find_node() else {
        return;
    };

    let fake_glue = r#"
var createNeedle = async function (arg) {
  var bump = 16;
  var lastJson = '';
  var loadedModelBytes = 0;
  var wasmLen = arg && arg.wasmBinary ? arg.wasmBinary.byteLength : 0;
  var streamPass = 0;
  var mod = {
    HEAPU8: new Uint8Array(64 * 1024 * 1024),
    _malloc: function (n) { var p = bump; bump += n; return p; },
    _free: function () {},
    _needle_load: function (ptr, n) {
      loadedModelBytes = Number(n);
      return mod.HEAPU8[ptr] === 0x57 ? 0 : -1;
    },
    _needle_models: function () { return 2; },
    _needle_last_error: function () { return 0; },
    UTF8ToString: function () { return lastJson; },
    ccall: function (name, _rt, _at, args) {
      if (name === 'needle_transcribe') {
        var lang = args[2] || 'en';
        var kw = args[3] || 'none';
        lastJson = JSON.stringify({
          text: 'auto ' + lang + ' ' + kw + ' ' + wasmLen + ' ' + loadedModelBytes,
          language: lang,
          words: [{ word: 'auto', start: 0.0, end: 0.4 }]
        });
        return 1;
      }
      if (name === 'needle_stream_transcribe_process') {
        streamPass += 1;
        if (streamPass === 1) {
          lastJson = JSON.stringify({ text: '', pending: 'live' });
        } else {
          lastJson = JSON.stringify({ text: 'live stream', pending: '' });
        }
        return 1;
      }
      if (name === 'needle_stream_transcribe_stop') {
        lastJson = JSON.stringify({ text: 'ready', pending: '' });
        return 1;
      }
      return -1;
    }
  };
  return mod;
};
"#
    .as_bytes()
    .to_vec();
    let fake_wasm = vec![0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 9, 9, 9, 9];
    let mut fake_weights = vec![0x57u8; 2048]; // starts with 0x57 ('W') verified by fake _needle_load
    fake_weights[1] = 0x48;

    let mut routes = HashMap::new();
    routes.insert(
        "/whistle/needle.js".into(),
        Route::Static {
            status: 200,
            body: fake_glue.clone(),
            chunk_size: 256,
            send_content_length: true,
        },
    );
    routes.insert(
        "/whistle/needle.wasm".into(),
        Route::Static {
            status: 200,
            body: fake_wasm.clone(),
            chunk_size: 4,
            send_content_length: true,
        },
    );
    routes.insert(
        "/whistle/whistle.cact".into(),
        Route::Static {
            status: 200,
            body: fake_weights.clone(),
            chunk_size: 512,
            send_content_length: true,
        },
    );

    let server = StubServer::start(routes).await;
    let cache = TempDirGuard::new("molecule-whistle-provider");
    let progress_log = Arc::new(Mutex::new(Vec::<(u64, Option<u64>)>::new()));
    let event_log = Arc::new(Mutex::new(Vec::<ModelProgressEvent>::new()));

    let progress_sink = Arc::clone(&progress_log);
    let event_sink = Arc::clone(&event_log);
    let provider = create_provider_with_config(WhistleSpeechConfig {
        node: Some(node.clone()),
        cache_dir: Some(cache.path().to_path_buf()),
        engine_url: Some(server.url("/whistle/needle.js")),
        weights_url: Some(server.url("/whistle/whistle.cact")),
        default_language: Some("fr-FR".into()),
        default_keywords: Some("Molecule".into()),
        deadline: Duration::from_secs(15),
        download_timeout: Duration::from_secs(15),
        on_progress: Some(Arc::new(move |downloaded, total| {
            progress_sink.lock().unwrap().push((downloaded, total));
        })),
        on_event: Some(Arc::new(move |ev| {
            event_sink.lock().unwrap().push(ev);
        })),
        ..WhistleSpeechConfig::default()
    })
    .unwrap();

    assert_eq!(provider.name(), "whistle");
    assert_eq!(provider.config().language.as_deref(), Some("fr"));
    assert_eq!(provider.config().keywords.as_deref(), Some("Molecule"));
    // Construction must be lazy (no network download before first use).
    assert!(server.requests().is_empty());

    // Invalid inputs must be rejected BEFORE any asset download occurs.
    let wav1s = build_pcm16_wav(
        WHISTLE_SAMPLE_RATE,
        &vec![0i16; WHISTLE_SAMPLE_RATE as usize],
    );
    assert_eq!(
        provider
            .transcribe(&TranscribeParams {
                recording: SpeechRecording {
                    audio: wav1s.clone(),
                    ..SpeechRecording::default()
                },
                language: Some("ja".into()),
                ..TranscribeParams::default()
            })
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );
    assert_eq!(
        provider
            .transcribe(&TranscribeParams {
                recording: SpeechRecording {
                    audio: b"not-a-wav".to_vec(),
                    ..SpeechRecording::default()
                },
                ..TranscribeParams::default()
            })
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );
    assert!(server.requests().is_empty());

    // First transcribe downloads needle.js, sibling needle.wasm, and whistle.cact and transcribes.
    let first = provider
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio: wav1s.clone(),
                ..SpeechRecording::default()
            },
            ..TranscribeParams::default()
        })
        .await
        .unwrap();
    assert_eq!(first.language.as_deref(), Some("fr"));
    assert_eq!(
        first.text,
        format!(
            "auto fr Molecule {} {}",
            fake_wasm.len(),
            fake_weights.len()
        )
    );
    assert_eq!(
        server.requests(),
        vec![
            "/whistle/needle.js",
            "/whistle/needle.wasm",
            "/whistle/whistle.cact",
        ]
    );
    assert!(!progress_log.lock().unwrap().is_empty());
    assert_eq!(
        event_log.lock().unwrap().last().map(|ev| ev.status),
        Some(ModelProgressStatus::Ready)
    );

    // Second transcribe reuses cached assets with 0 HTTP requests.
    server.clear_requests();
    let second = provider
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio: wav1s.clone(),
                ..SpeechRecording::default()
            },
            ..TranscribeParams::default()
        })
        .await
        .unwrap();
    assert_eq!(second.text, first.text);
    assert!(server.requests().is_empty());

    // Streaming also runs cleanly on the auto-downloaded assets with 0 extra HTTP requests.
    let pcm = vec![0u8; 2 * WHISTLE_SAMPLE_RATE as usize * 2];
    let frames: Vec<_> = pcm.chunks(8192).map(|c| Ok(c.to_vec())).collect();
    let bonded: &dyn SpeechProvider = &provider;
    let mut stream_events = bonded
        .transcribe_stream(
            Box::pin(stream::iter(frames)),
            TranscribeStreamParams::default(),
        )
        .await
        .unwrap();
    let mut collected = Vec::new();
    while let Some(ev) = stream_events.next().await {
        match ev {
            TranscriptionStreamEvent::Partial { text } => collected.push(("partial", text)),
            TranscriptionStreamEvent::Delta { text } => collected.push(("delta", text)),
            TranscriptionStreamEvent::Final { text, words: None } => {
                collected.push(("final", text))
            }
            _ => panic!("unexpected Whistle stream event"),
        }
    }
    assert_eq!(
        collected,
        vec![
            ("partial", "live".into()),
            ("delta", "live stream".into()),
            ("delta", "ready".into()),
            ("final", "live stream ready".into()),
        ]
    );
    assert!(server.requests().is_empty());

    // Failing 404 provider returns DownloadFailed from ensure_assets() and Unavailable from transcribe(),
    // then recovers once the route becomes available.
    let fail_cache = TempDirGuard::new("molecule-whistle-provider-fail");
    let failing = Whistle::from_speech_config(WhistleSpeechConfig {
        node: Some(node.clone()),
        cache_dir: Some(fail_cache.path().to_path_buf()),
        engine_url: Some(server.url("/later/needle.js")),
        weights_url: Some(server.url("/whistle/whistle.cact")),
        deadline: Duration::from_secs(15),
        download_timeout: Duration::from_secs(15),
        ..WhistleSpeechConfig::default()
    })
    .unwrap();
    assert_eq!(
        failing.ensure_assets().await.unwrap_err().code,
        WhistleEngineErrorCode::DownloadFailed
    );
    assert_eq!(
        failing
            .transcribe(&TranscribeParams {
                recording: SpeechRecording {
                    audio: wav1s.clone(),
                    ..SpeechRecording::default()
                },
                ..TranscribeParams::default()
            })
            .await
            .err(),
        Some(HttpError::Unavailable)
    );
    server.set_route(
        "/later/needle.js",
        Route::Static {
            status: 200,
            body: fake_glue,
            chunk_size: 256,
            send_content_length: true,
        },
    );
    server.set_route(
        "/later/needle.wasm",
        Route::Static {
            status: 200,
            body: fake_wasm,
            chunk_size: 4,
            send_content_length: true,
        },
    );
    let recovered = failing
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio: wav1s.clone(),
                ..SpeechRecording::default()
            },
            ..TranscribeParams::default()
        })
        .await
        .unwrap();
    assert!(recovered.text.starts_with("auto en none"));

    // Unpaired local engine_path without wasm_path is rejected by from_speech_config.
    assert!(
        Whistle::from_speech_config_with_env(
            WhistleSpeechConfig {
                node: Some(node.clone()),
                cache_dir: Some(fail_cache.path().to_path_buf()),
                engine_path: Some(PathBuf::from("/opt/needle.js")),
                ..WhistleSpeechConfig::default()
            },
            |_| None,
        )
        .is_err()
    );

    // Env-backed from_speech_config_with_env resolves WHISTLE_ENGINE_URL / WHISTLE_WEIGHTS_URL
    // and auto-locates `node` from PATH when `node: None`.
    let env_provider_cache = TempDirGuard::new("molecule-whistle-provider-env");
    let env_values = HashMap::from([
        ("WHISTLE_ENGINE_URL", server.url("/whistle/needle.js")),
        ("WHISTLE_WEIGHTS_URL", server.url("/whistle/whistle.cact")),
    ]);
    let env_provider = Whistle::from_speech_config_with_env(
        WhistleSpeechConfig {
            node: None,
            cache_dir: Some(env_provider_cache.path().to_path_buf()),
            deadline: Duration::from_secs(15),
            download_timeout: Duration::from_secs(15),
            ..WhistleSpeechConfig::default()
        },
        |key| env_values.get(key).cloned(),
    )
    .unwrap();
    let env_result = env_provider
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio: wav1s,
                ..SpeechRecording::default()
            },
            ..TranscribeParams::default()
        })
        .await
        .unwrap();
    assert!(env_result.text.starts_with("auto en none"));

    // Direct inherent Whistle::transcribe_stream also auto-downloads lazily on a fresh cache.
    server.clear_requests();
    let direct_stream_cache = TempDirGuard::new("molecule-whistle-direct-stream");
    let direct_stream_provider = Whistle::from_speech_config(WhistleSpeechConfig {
        node: Some(node),
        cache_dir: Some(direct_stream_cache.path().to_path_buf()),
        engine_url: Some(server.url("/whistle/needle.js")),
        weights_url: Some(server.url("/whistle/whistle.cact")),
        deadline: Duration::from_secs(15),
        download_timeout: Duration::from_secs(15),
        ..WhistleSpeechConfig::default()
    })
    .unwrap();
    let direct_frames: Vec<_> = pcm.chunks(8192).map(|c| Ok(c.to_vec())).collect();
    let mut direct_events = direct_stream_provider
        .transcribe_stream(
            Box::pin(stream::iter(direct_frames)),
            molecule_api_ai_speech_whistle::StreamOptions::default(),
        )
        .unwrap();
    let mut saw_final = false;
    while let Some(ev) = direct_events.next().await {
        if let Ok(molecule_api_ai_speech_whistle::TranscriptionEvent::Final { text }) = ev {
            assert_eq!(text, "live stream ready");
            saw_final = true;
        }
    }
    assert!(saw_final);
    assert_eq!(
        server.requests(),
        vec![
            "/whistle/needle.js",
            "/whistle/needle.wasm",
            "/whistle/whistle.cact",
        ]
    );
}
