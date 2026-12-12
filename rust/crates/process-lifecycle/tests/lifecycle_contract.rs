use std::{
    convert::Infallible,
    future::pending,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    body::{Body, Bytes, to_bytes},
    http::{HeaderMap, HeaderValue, Request, StatusCode, header},
    routing::get,
};
use futures_util::stream;
use molecule_api::{
    bond::{Configure, Registry},
    middleware::cors::Cors,
    process_lifecycle::{
        self, Check, Hook, LifecycleClient, PROCESS_LIFECYCLE, Phase, ProcessLifecycle,
    },
    server::{self, Readiness},
};
use molecule_api_process_lifecycle_axum::{Lifecycle, serve};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Barrier, Notify, oneshot},
    time::timeout,
};
use tower::ServiceExt;

const SHORT: Duration = Duration::from_millis(15);
const FIXTURE_DEADLINE: Duration = Duration::from_secs(3);

#[tokio::test]
async fn scoped_lifecycle_registrations_queue_replay_and_unregister_upon_replacement() {
    let registry = Registry::default();
    let client = LifecycleClient::new(&registry);
    let same_app = LifecycleClient::new(&registry);
    assert!(!client.has_provider());
    assert_eq!(
        client.provider().err().unwrap().category,
        "process-lifecycle"
    );
    assert!(registry.validate_bonds().is_ok());
    let check = |name: &str| Check {
        name: name.to_owned(),
        critical: true,
        timeout: None,
        run: Arc::new(|| Box::pin(async { true.into() })),
    };
    let hook = |name: &str| Hook {
        name: name.to_owned(),
        order: 0,
        timeout: None,
        run: Arc::new(|_| Box::pin(async { Ok(()) })),
    };
    let cancelled = client.register_readiness_check(check("rust-cancelled"));
    cancelled();
    let unregister = client.register_readiness_check(check("rust-readiness"));
    let _live = same_app.register_liveness_check(check("rust-liveness"));
    let _warmup = client.register_warmup_step(hook("rust-warmup"));
    let _drain = client.register_drain_hook(hook("rust-drain"));
    let _shutdown = client.register_shutdown_hook(hook("rust-shutdown"));

    let original = Arc::new(Lifecycle::default());
    same_app.set_provider(original.clone()).unwrap();
    assert!(client.has_provider());
    assert_eq!(original.readiness().await.checks.len(), 1);
    assert_eq!(original.readiness().await.checks[0].name, "rust-readiness");
    assert!(!LifecycleClient::new(&Registry::default()).has_provider());

    let replacement = Arc::new(Lifecycle::default());
    client.set_provider(replacement.clone()).unwrap();
    assert!(original.readiness().await.checks.is_empty());
    assert!(original.liveness().await.checks.is_empty());
    let provider = same_app.provider().unwrap();
    assert_eq!(provider.readiness().await.checks[0].name, "rust-readiness");
    assert_eq!(provider.liveness().await.checks[0].name, "rust-liveness");
    unregister();
    assert!(provider.readiness().await.checks.is_empty());
    assert_eq!(provider.run_warmup().await.steps[0].name, "rust-warmup");
    assert_eq!(provider.run_drain_hooks(None).await[0].name, "rust-drain");
    assert_eq!(
        provider.run_shutdown_hooks(None).await.hooks[0].name,
        "rust-shutdown"
    );

    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(client.set_provider(Arc::new(Lifecycle::default())).is_err());
    assert_eq!(client.provider().unwrap().phase(), Phase::Stopped);
    same_app.clear_registrations();
    assert!(replacement.liveness().await.checks.is_empty());
}

#[tokio::test]
async fn bounded_parallel_warmup_and_readiness_streak() {
    let lifecycle = Arc::new(Lifecycle::default());
    let barrier = Arc::new(Barrier::new(3));
    for name in ["rust-first", "rust-second"] {
        let barrier = barrier.clone();
        let _unregister = lifecycle.register_warmup_step(Hook {
            name: name.to_owned(),
            order: 0,
            timeout: Some(FIXTURE_DEADLINE),
            run: Arc::new(move |_| {
                let barrier = barrier.clone();
                Box::pin(async move {
                    barrier.wait().await;
                    Ok(())
                })
            }),
        });
    }
    let _unregister = lifecycle.register_warmup_step(Hook {
        name: "rust-timeout".into(),
        order: 0,
        timeout: Some(SHORT),
        run: Arc::new(|_| Box::pin(pending())),
    });
    let healthy = Arc::new(AtomicBool::new(true));
    let checked = healthy.clone();
    let _unregister = lifecycle.register_readiness_check(Check {
        name: "rust-database".into(),
        critical: true,
        timeout: None,
        run: Arc::new(move || {
            let ok = checked.load(Ordering::SeqCst);
            Box::pin(async move { ok.into() })
        }),
    });
    let _unregister = lifecycle.register_readiness_check(Check {
        name: "rust-optional".into(),
        critical: false,
        timeout: Some(SHORT),
        run: Arc::new(|| Box::pin(pending())),
    });
    assert_eq!(lifecycle.phase(), Phase::Starting);
    lifecycle.mark_ready();
    assert!(!lifecycle.readiness().await.ready);
    assert!(!lifecycle.is_warm());
    timeout(FIXTURE_DEADLINE, barrier.wait())
        .await
        .expect("both warm-up steps started concurrently");
    let (report, retry) = tokio::join!(lifecycle.run_warmup(), lifecycle.run_warmup());
    assert_eq!(report, retry);
    assert!(!report.ok);
    assert_eq!(report.steps[2].timed_out, Some(true));
    assert!(lifecycle.is_warm());
    assert!(!lifecycle.readiness().await.ready);
    let report = lifecycle.readiness().await;
    assert!(report.ready);
    assert_eq!(report.checks[1].timed_out, Some(true));
    healthy.store(false, Ordering::SeqCst);
    assert!(!lifecycle.readiness().await.ready);
    healthy.store(true, Ordering::SeqCst);
    assert!(!lifecycle.readiness().await.ready);
    assert!(lifecycle.readiness().await.ready);
}

#[tokio::test]
async fn shutdown_runs_ordered_hooks_once_and_keeps_liveness_during_drain() {
    let lifecycle = Lifecycle::default();
    let registry = Registry::default();
    assert!(process_lifecycle::require(&registry).is_err());
    let lifecycle = Arc::new(lifecycle);
    registry.bond(PROCESS_LIFECYCLE, lifecycle.clone());
    let provider = process_lifecycle::require(&registry).expect("registered lifecycle");
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let steps = Arc::new(Mutex::new(Vec::new()));
    let superseded = provider.register_shutdown_hook(Hook {
        name: "rust-second".into(),
        order: 10,
        timeout: None,
        run: Arc::new(|_| Box::pin(async { panic!("superseded fixture") })),
    });
    let _unregister = provider.register_shutdown_hook(Hook {
        name: "rust-second".into(),
        order: 10,
        timeout: None,
        run: Arc::new({
            let steps = steps.clone();
            move |_| {
                steps.lock().expect("steps").push("second");
                Box::pin(async { Ok(()) })
            }
        }),
    });
    superseded();
    let _unregister = provider.register_shutdown_hook(Hook {
        name: "rust-first".into(),
        order: 0,
        timeout: Some(FIXTURE_DEADLINE),
        run: Arc::new({
            let steps = steps.clone();
            let entered = entered.clone();
            let release = release.clone();
            move |reason| {
                assert_eq!(reason.as_deref(), Some("rust-signal"));
                steps.lock().expect("steps").push("first");
                entered.notify_one();
                let release = release.clone();
                Box::pin(async move {
                    release.notified().await;
                    Err("rust-fixture-failure".into())
                })
            }
        }),
    });
    let request = provider.begin_request();
    provider.mark_ready();
    provider.start_draining(Some(Arc::from("rust-signal")));
    assert!(!provider.readiness().await.ready);
    assert!(provider.liveness().await.live);
    assert!(!provider.wait_for_requests_to_drain(SHORT).await);
    let early = tokio::spawn({
        let provider = provider.clone();
        async move { provider.run_shutdown_hooks(None).await }
    });
    timeout(FIXTURE_DEADLINE, entered.notified())
        .await
        .expect("first hook started");
    early.abort();
    drop(request);
    assert!(provider.wait_for_requests_to_drain(SHORT).await);
    release.notify_one();
    let report = timeout(FIXTURE_DEADLINE, provider.run_shutdown_hooks(None))
        .await
        .expect("shared shutdown pass");
    assert_eq!(report.in_flight_at_start, 1);
    assert_eq!(report.state, Phase::Stopped);
    assert_eq!(report.reason.as_deref(), Some("rust-signal"));
    assert_eq!(
        report.hooks[0].error.as_deref(),
        Some("rust-fixture-failure")
    );
    assert!(report.hooks[1].ok);
    assert_eq!(report, provider.run_shutdown_hooks(None).await);
    assert_eq!(*steps.lock().expect("steps"), ["first", "second"]);
    assert!(!provider.liveness().await.live);
}

struct LegacyReadiness;

impl Readiness for LegacyReadiness {
    fn is_ready(&self) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send + '_>> {
        Box::pin(async { true })
    }
}

fn app(lifecycle: Arc<Lifecycle>) -> Router {
    let registry = Arc::new(Registry::default());
    registry.bond(PROCESS_LIFECYCLE, lifecycle);
    let api = Router::new().route(
        "/rust-stream",
        get(|| async { Body::from_stream(stream::once(pending::<Result<Bytes, Infallible>>())) }),
    );
    server::router(api, registry, Arc::new(LegacyReadiness), Cors::default())
}

#[tokio::test]
async fn bonded_axum_health_routes_report_real_in_flight_responses() {
    let lifecycle = Arc::new(Lifecycle::default());
    lifecycle.mark_ready();
    lifecycle.run_warmup().await;
    let app = app(lifecycle.clone());
    let streaming = app
        .clone()
        .oneshot(request("/api/rust-stream"))
        .await
        .expect("streamed response");
    assert_eq!(lifecycle.in_flight_requests(), 1);
    let first = app
        .clone()
        .oneshot(request("/health/ready"))
        .await
        .expect("first probe");
    assert_eq!(first.status(), StatusCode::SERVICE_UNAVAILABLE);
    let ready = app
        .clone()
        .oneshot(request("/health/ready"))
        .await
        .expect("ready probe");
    assert_eq!(ready.status(), StatusCode::OK);
    assert_eq!(ready.headers()[header::CACHE_CONTROL], "no-store");
    let bytes = to_bytes(ready.into_body(), 4096)
        .await
        .expect("probe bytes");
    let body: Value = serde_json::from_slice(&bytes).expect("readiness JSON");
    assert_eq!(
        body,
        serde_json::json!({"status":"ready", "state":"ready", "warm":true, "inFlightRequests":1, "checks":[]})
    );
    drop(streaming);
    assert!(lifecycle.wait_for_requests_to_drain(SHORT).await);
    lifecycle.start_draining(Some(Arc::from("rust-signal")));
    let draining = app
        .clone()
        .oneshot(request("/health/ready"))
        .await
        .expect("draining probe");
    assert_eq!(draining.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(draining.headers()[header::CONNECTION], "close");
    assert_eq!(
        app.oneshot(request("/health/live"))
            .await
            .expect("liveness probe")
            .status(),
        StatusCode::OK
    );
    assert_eq!(lifecycle.in_flight_requests(), 0);
}

fn request(path: &str) -> Request<Body> {
    Request::builder()
        .uri(path)
        .body(Body::empty())
        .expect("fixture request")
}

#[tokio::test]
#[ignore = "requires the exact published Express lifecycle provider on loopback"]
async fn draining_readiness_headers_match_the_published_express_routes() {
    let lifecycle = Arc::new(Lifecycle::default());
    let handoffs = Arc::new(AtomicUsize::new(0));
    let app = process_lifecycle::mount_with_draining_headers(
        Router::new().route(
            "/api/rust-action",
            get(|| async { Json(json!({"action":"rust-accepted"})) }),
        ),
        lifecycle.clone(),
        {
            let handoffs = handoffs.clone();
            move |request| {
                handoffs.fetch_add(1, Ordering::SeqCst);
                let mut headers = HeaderMap::new();
                if request
                    .headers()
                    .get("x-rust-region")
                    .is_some_and(|value| value == "rust-staging")
                {
                    headers.insert("x-rust-handoff", HeaderValue::from_static("rust-staging"));
                }
                headers
            }
        },
    );
    let boot = lifecycle_probe(&app, "/health/ready", true).await;
    lifecycle.mark_ready();
    lifecycle.run_warmup().await;
    let first = lifecycle_probe(&app, "/health/ready", true).await;
    let ready = lifecycle_probe(&app, "/health/ready", true).await;
    lifecycle.start_draining(Some(Arc::from("rust-fixture")));
    let draining = lifecycle_probe(&app, "/health/ready", true).await;
    let ordinary = lifecycle_probe(&app, "/health/ready", false).await;
    let live = lifecycle_probe(&app, "/health/live", true).await;
    let action = lifecycle_probe(&app, "/api/rust-action", true).await;
    assert_eq!(draining["handoff"], "rust-staging");
    assert!(action["handoff"].is_null());
    let native = json!({
        "boot":boot, "first":first, "ready":ready, "draining":draining,
        "ordinary":ordinary, "live":live, "action":action, "handoffs":handoffs.load(Ordering::SeqCst),
    });
    let module = std::env::var_os("MOLECULE_TEST_EXPRESS_LIFECYCLE_JS_MODULE").unwrap();
    let output = std::process::Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/express-lifecycle-reference.mjs"))
        .arg(module)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published lifecycle fixture failed"
    );
    assert_eq!(
        native,
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    );
}

async fn lifecycle_probe(app: &Router, path: &str, region: bool) -> Value {
    let mut request = request(path);
    if region {
        request
            .headers_mut()
            .insert("x-rust-region", HeaderValue::from_static("rust-staging"));
    }
    let response = app.clone().oneshot(request).await.unwrap();
    let (parts, body) = response.into_parts();
    let mut body: Value = serde_json::from_slice(&to_bytes(body, 4096).await.unwrap()).unwrap();
    if path == "/health/live" {
        assert!(
            body.as_object_mut()
                .unwrap()
                .remove("uptimeMs")
                .unwrap()
                .is_u64()
        );
    }
    let header = |name| {
        parts
            .headers
            .get(name)
            .and_then(|value| value.to_str().ok())
    };
    json!({
        "status":parts.status.as_u16(), "body": body, "cache": header("cache-control"),
        "closes":header("connection") == Some("close"), "handoff":header("x-rust-handoff"),
    })
}

#[tokio::test]
async fn tcp_shutdown_keeps_health_available_before_graceful_close() {
    let lifecycle = Arc::new(Lifecycle::default());
    let hook_started = Arc::new(Notify::new());
    let hook_release = Arc::new(Notify::new());
    let _unregister = lifecycle.register_drain_hook(Hook {
        name: "rust-checkpoint".into(),
        order: 0,
        timeout: Some(FIXTURE_DEADLINE),
        run: Arc::new({
            let started = hook_started.clone();
            let release = hook_release.clone();
            move |reason| {
                assert_eq!(reason.as_deref(), Some("rust-signal"));
                started.notify_one();
                let release = release.clone();
                Box::pin(async move {
                    release.notified().await;
                    Ok(())
                })
            }
        }),
    });
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bound socket");
    let addr = listener.local_addr().expect("local socket");
    let (shutdown, signal) = oneshot::channel();
    let task = tokio::spawn(serve(
        listener,
        app(lifecycle.clone()),
        lifecycle,
        async move { signal.await.ok() },
        Duration::ZERO,
    ));
    shutdown
        .send(Arc::from("rust-signal"))
        .expect("sender delivered");
    timeout(FIXTURE_DEADLINE, hook_started.notified())
        .await
        .expect("drain hook started");
    let mut client = TcpStream::connect(addr)
        .await
        .expect("health connection during drain");
    client
        .write_all(b"GET /health/ready HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .expect("sent health probe");
    let mut response = String::new();
    timeout(FIXTURE_DEADLINE, client.read_to_string(&mut response))
        .await
        .expect("probe completed")
        .expect("HTTP response");
    assert!(response.starts_with("HTTP/1.1 503"));
    assert!(response.contains("\"status\":\"draining\""));
    hook_release.notify_one();
    let report = timeout(FIXTURE_DEADLINE, task)
        .await
        .expect("closed server")
        .expect("joined server")
        .expect("graceful report");
    assert_eq!(report.state, Phase::Stopped);
    assert_eq!(report.reason.as_deref(), Some("rust-signal"));
    assert!(TcpStream::connect(addr).await.is_err());
}

#[tokio::test]
async fn flip_wait_consistency_draining_headers_and_warmup_gate_match_express_contract() {
    use molecule_api_process_lifecycle_axum::{
        DEFAULT_CONSECUTIVE_READY_PASSES, DEFAULT_SHUTDOWN_TIMEOUT_MS, DEFAULT_WARMUP_TIMEOUT_MS,
        HEALTHCHECK_MARGIN_MS, HealthcheckDeclaration, WarmupGate, apply_draining_response_headers,
        check_healthcheck_consistency, derived_flip_wait_ms, resolve_flip_wait_ms,
    };

    assert_eq!(DEFAULT_WARMUP_TIMEOUT_MS, 45_000);
    assert_eq!(DEFAULT_CONSECUTIVE_READY_PASSES, 2);
    assert_eq!(DEFAULT_SHUTDOWN_TIMEOUT_MS, 25_000);
    assert_eq!(HEALTHCHECK_MARGIN_MS, 2_000);

    // Healthcheck flip-wait derivation and consistency warnings
    let decl = HealthcheckDeclaration {
        interval_ms: Some(10_000),
        timeout_ms: Some(2_000),
    };
    assert_eq!(derived_flip_wait_ms(decl), 34_000);
    assert_eq!(derived_flip_wait_ms(HealthcheckDeclaration::default()), 0);
    assert_eq!(
        resolve_flip_wait_ms(Some(7_000), Some(decl), None, true),
        7_000
    );
    assert_eq!(resolve_flip_wait_ms(None, Some(decl), None, false), 34_000);
    assert_eq!(
        resolve_flip_wait_ms(None, Some(HealthcheckDeclaration::default()), None, true),
        5_000
    );
    assert_eq!(
        resolve_flip_wait_ms(None, Some(HealthcheckDeclaration::default()), None, false),
        0
    );

    let warning = check_healthcheck_consistency(decl, 10_000).unwrap();
    assert!(warning.contains("22000ms"));
    assert!(warning.contains("SHUTDOWN_LB_FLIP_WAIT_MS=34000"));
    assert!(check_healthcheck_consistency(decl, 22_000).is_none());
    assert!(check_healthcheck_consistency(HealthcheckDeclaration::default(), 0).is_none());

    // apply_draining_response_headers is a no-op before drain and adds Connection: close + extra during drain
    let lifecycle = Arc::new(Lifecycle::default());
    let mut headers = HeaderMap::new();
    let mut extra = HeaderMap::new();
    extra.insert("fly-replay", HeaderValue::from_static("elsewhere=true"));
    apply_draining_response_headers(lifecycle.as_ref(), &mut headers, Some(&extra));
    assert!(headers.is_empty());

    lifecycle.start_draining(Some(Arc::from("SIGTERM")));
    apply_draining_response_headers(lifecycle.as_ref(), &mut headers, Some(&extra));
    assert_eq!(headers["fly-replay"], "elsewhere=true");
    assert_eq!(headers[header::CONNECTION], "close");

    // Draining readiness routes carry custom handoff header only during drain
    let app = process_lifecycle::mount_with_draining_headers(
        Router::new().route("/api/ping", get(|| async { "ok" })),
        lifecycle.clone(),
        |_| {
            let mut h = HeaderMap::new();
            h.insert("x-handoff", HeaderValue::from_static("elsewhere"));
            h
        },
    );
    let ready_resp = app.clone().oneshot(request("/health/ready")).await.unwrap();
    assert_eq!(ready_resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(ready_resp.headers()["x-handoff"], "elsewhere");
    assert_eq!(ready_resp.headers()[header::CONNECTION], "close");
    let api_resp = app.oneshot(request("/api/ping")).await.unwrap();
    assert!(api_resp.headers().get("x-handoff").is_none());
    assert_eq!(api_resp.headers()[header::CONNECTION], "close");

    // Standalone WarmupGate: consecutive passes, reset invalidating in-flight pass
    let gate = WarmupGate::new(Duration::from_secs(1), 2);
    assert!(!gate.is_settled());
    assert!(!gate.observe(true));
    let _u = gate.register_step(Hook {
        name: "preload".into(),
        order: 0,
        timeout: None,
        run: Arc::new(|_| Box::pin(async { Ok(()) })),
    });
    let report = gate.run(Vec::new(), None).await;
    assert!(report.ok);
    assert!(gate.is_settled());
    assert!(!gate.observe(true));
    assert!(gate.observe(true));
    assert!(!gate.observe(false));
    assert!(!gate.observe(true));
    assert!(gate.observe(true));

    gate.reset();
    assert!(!gate.is_settled());
    assert!(!gate.observe(true));
    gate.mark_settled();
    assert!(gate.is_settled());
    assert!(!gate.observe(true));
    assert!(gate.observe(true));
}
