use std::{
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use molecule_api::{
    http::HttpError,
    screenshots::{Format, Options, ScreenshotProvider, Source},
};
use molecule_api_render_hosted::chromium_screenshot::{
    ChromiumScreenshot, DEFAULT_LAUNCH_ARGS, DEFAULT_TIMEOUT, SCREENSHOT_LIMITS,
    assert_public_target, create_provider, image_dimensions, is_allowed_request_url,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

#[tokio::test]
async fn chromium_screenshot_rejects_invalid_viewports_before_spawning_a_browser() {
    let provider = ChromiumScreenshot::new(
        PathBuf::from("/rust-test/chromium"),
        Duration::from_secs(10),
    )
    .unwrap();
    let result = provider
        .capture(
            Source::Html("<p>Rust capture</p>".into()),
            Some(Options {
                width: Some(2),
                ..Default::default()
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(result.kind, HttpError::Rejected(400));
    let result = provider
        .capture(
            Source::Html("<p>Rust capture</p>".into()),
            Some(Options {
                width: Some(3840),
                height: Some(3840),
                scale: Some(3.0),
                ..Default::default()
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(result.kind, HttpError::Rejected(413));
}

#[tokio::test]
async fn chromium_screenshot_limits_dimensions_and_egress_guards() {
    assert_eq!(SCREENSHOT_LIMITS.min_viewport, 16);
    assert_eq!(SCREENSHOT_LIMITS.max_viewport, 3840);
    assert_eq!(SCREENSHOT_LIMITS.max_scale, 3);
    assert_eq!(SCREENSHOT_LIMITS.max_quality, 100);
    assert_eq!(SCREENSHOT_LIMITS.max_delay_ms, 5000);
    assert_eq!(SCREENSHOT_LIMITS.max_url_chars, 2048);
    assert_eq!(SCREENSHOT_LIMITS.max_html_chars, 2_000_000);
    assert_eq!(SCREENSHOT_LIMITS.max_full_page_height, 20_000);
    assert_eq!(SCREENSHOT_LIMITS.max_pixels, 25_000_000);
    assert_eq!(
        DEFAULT_LAUNCH_ARGS,
        &["--no-sandbox", "--disable-setuid-sandbox"]
    );

    let provider = create_provider(PathBuf::from("/rust-test/chromium"))
        .unwrap()
        .with_headless(false)
        .with_launch_args(vec!["--disable-gpu".into()])
        .with_allow_private_networks(false);
    assert_eq!(provider.timeout(), DEFAULT_TIMEOUT);
    assert!(!provider.headless());
    assert_eq!(provider.launch_args(), &["--disable-gpu"]);
    assert!(!provider.allow_private_networks());

    // image_dimensions parses PNG IHDR and JPEG SOF0/SOF2 safely.
    let png = [
        137u8, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 12, 0, 0, 0, 34,
        8, 6, 0, 0, 0,
    ];
    assert_eq!(image_dimensions(&png), Some((12, 34)));
    let jpeg_sof0 = [
        0xffu8, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x03, 0x00, 0x02, 0x01, 0x01, 0x00,
    ];
    assert_eq!(image_dimensions(&jpeg_sof0), Some((2, 3)));
    let jpeg_sof2 = [
        0xffu8, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc2, 0x00, 0x0b, 0x08, 0x01, 0x00,
        0x02, 0x00, 0x01, 0x01, 0x00,
    ];
    assert_eq!(image_dimensions(&jpeg_sof2), Some((512, 256)));
    let malformed_jpeg = [0xffu8, 0xd8, 0xff, 0xe1, 0x00, 0x00, 0, 0, 0, 0, 0, 0];
    assert_eq!(image_dimensions(&malformed_jpeg), None);
    assert_eq!(image_dimensions(b"not an image"), None);

    // Egress policy denies private/loopback/link-local/non-http and admits offline/public URLs.
    for blocked in [
        "http://127.0.0.1/admin",
        "http://localhost:8080/internal",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::1]/secret",
        "http://10.0.0.5/",
        "file:///etc/passwd",
        "ftp://93.184.216.34/file",
        "http://nonexistent.invalid/page",
    ] {
        assert!(
            !is_allowed_request_url(blocked, false).await,
            "expected blocked: {blocked}"
        );
        assert!(
            assert_public_target(blocked).await.is_err(),
            "expected assert_public_target refusal: {blocked}"
        );
    }
    for allowed in [
        "data:image/png;base64,AAAA",
        "blob:https://93.184.216.34/id",
        "about:blank",
        "https://93.184.216.34/public",
    ] {
        assert!(
            is_allowed_request_url(allowed, false).await,
            "expected allowed: {allowed}"
        );
    }
    assert!(is_allowed_request_url("http://127.0.0.1:8080/", true).await);

    // Pre-launch refusals happen before spawning Chromium.
    let err = provider
        .capture(Source::Url("http://127.0.0.1:1/".parse().unwrap()), None)
        .await
        .unwrap_err();
    assert_eq!(err.kind, HttpError::Rejected(403));
    assert_eq!(
        err.error_key.as_deref(),
        Some("screenshots.error.privateTarget")
    );

    let err = provider
        .capture(Source::Url("ftp://93.184.216.34/".parse().unwrap()), None)
        .await
        .unwrap_err();
    assert_eq!(err.kind, HttpError::Rejected(400));

    let err = provider
        .capture(Source::Html(String::new()), None)
        .await
        .unwrap_err();
    assert_eq!(err.kind, HttpError::Rejected(400));
}

#[tokio::test]
async fn chromium_screenshot_stub_cdp_captures_html_url_full_page_and_blocks_private_subresources()
{
    let png_bytes: &[u8] = &[
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6,
        0, 0, 0, 31, 21, 196, 137,
    ];
    let jpeg_bytes: &[u8] = &[
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x03, 0x00, 0x02, 0x01, 0x01, 0x00,
    ];
    let encoded_png = STANDARD.encode(png_bytes);
    let encoded_jpeg = STANDARD.encode(jpeg_bytes);

    let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_port = ws_listener.local_addr().unwrap().port();
    type RecordedRuns = Arc<Mutex<Vec<Vec<(String, Value)>>>>;
    let calls_by_run: RecordedRuns = Arc::new(Mutex::new(Vec::new()));

    let recorded = Arc::clone(&calls_by_run);
    let stub_task = tokio::spawn(async move {
        // 4 runs:
        // 0: whitespace HTML + fullPage clamped from 50_000_000 to 20_000 (PNG)
        // 1: fullPage over pixel budget (returns 413 before captureScreenshot)
        // 2: public literal IP URL with egress guard (Fetch.enable + private blocked + data allowed, JPEG)
        // 3: private IP URL with allow_private_networks=true (no Fetch.enable, PNG)
        for run in 0..4usize {
            let (stream, _) = ws_listener.accept().await.unwrap();
            let mut ws = accept_async(stream).await.unwrap();
            let mut run_calls = Vec::new();
            let mut last_url = String::new();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap().to_owned();
                let params = req["params"].clone();
                run_calls.push((method.clone(), params.clone()));

                let result = match method.as_str() {
                    "Target.createTarget" => json!({"targetId": "t1"}),
                    "Target.attachToTarget" => json!({"sessionId": "s1"}),
                    "Fetch.enable"
                    | "Fetch.continueRequest"
                    | "Fetch.failRequest"
                    | "Emulation.setDeviceMetricsOverride"
                    | "Page.enable"
                    | "Browser.close" => json!({}),
                    "Page.navigate" => {
                        last_url = params["url"].as_str().unwrap().to_owned();
                        if run == 2 {
                            // Emit two Fetch.requestPaused events before answering Page.navigate.
                            for (rid, url) in [
                                ("req-private", "http://127.0.0.1/secret"),
                                ("req-data", "data:text/plain,ok"),
                            ] {
                                let event = json!({
                                    "method": "Fetch.requestPaused",
                                    "params": {
                                        "requestId": rid,
                                        "request": { "url": url }
                                    }
                                });
                                let _ = ws.send(Message::Text(event.to_string().into())).await;
                            }
                        }
                        json!({"frameId": "f1"})
                    }
                    "Runtime.evaluate" => {
                        let reported_url = if run == 2 {
                            // Simulate a redirect to verify non-exact URL navigation completes.
                            "https://93.184.216.34/redirected"
                        } else {
                            last_url.as_str()
                        };
                        json!({"result": {"value": {"ready": "complete", "url": reported_url}}})
                    }
                    "Page.getLayoutMetrics" => {
                        let claimed = if run == 0 { 50_000_000.0 } else { 20_000.0 };
                        json!({"cssContentSize": {"height": claimed}})
                    }
                    "Page.captureScreenshot" => {
                        let data = if params["format"] == "jpeg" {
                            &encoded_jpeg
                        } else {
                            &encoded_png
                        };
                        json!({"data": data})
                    }
                    _ => json!({}),
                };
                let reply = json!({"id": id, "result": result});
                let _ = ws.send(Message::Text(reply.to_string().into())).await;
                if method == "Browser.close" {
                    break;
                }
            }
            recorded.lock().unwrap().push(run_calls);
        }
    });

    let script_dir = tempfile::tempdir().unwrap();
    let script_path = script_dir.path().join("fake-chromium.sh");
    let script = format!(
        "#!/bin/sh\nfor arg in \"$@\"; do\n  case \"$arg\" in\n    --user-data-dir=*) dir=\"${{arg#--user-data-dir=}}\" ;;\n  esac\ndone\nprintf '{ws_port}\\n/devtools/browser/deadbeef-0000-4000-8000-000000000002\\n' > \"$dir/DevToolsActivePort\"\nwhile true; do sleep 1; done\n"
    );
    std::fs::write(&script_path, script).unwrap();
    let mut perms = std::fs::metadata(&script_path).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms).unwrap();

    let provider = ChromiumScreenshot::new(script_path.clone(), Duration::from_secs(10)).unwrap();

    // Run 0: whitespace HTML is accepted, fullPage clamps hostile scrollHeight to 20_000.
    let img0 = provider
        .capture(
            Source::Html("   ".into()),
            Some(Options {
                width: Some(1000),
                height: Some(600),
                full_page: Some(true),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(image_dimensions(&img0), Some((1, 1)));

    // Run 1: over-budget full-page capture fails with 413 before captureScreenshot.
    let err1 = provider
        .capture(
            Source::Html("<p>huge</p>".into()),
            Some(Options {
                width: Some(3840),
                height: Some(800),
                scale: Some(3.0),
                full_page: Some(true),
                ..Default::default()
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(err1.kind, HttpError::Rejected(413));

    // Run 2: public URL capture installs Fetch egress guard and returns JPEG.
    let img2 = provider
        .capture(
            Source::Url("http://93.184.216.34/start".parse().unwrap()),
            Some(Options {
                format: Some(Format::Jpeg),
                quality: Some(90),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(image_dimensions(&img2), Some((2, 3)));

    // Run 3: private URL capture succeeds when allow_private_networks(true) is set.
    let private_provider = ChromiumScreenshot::new(script_path, Duration::from_secs(10))
        .unwrap()
        .with_allow_private_networks(true);
    let img3 = private_provider
        .capture(
            Source::Url("http://127.0.0.1:8080/internal".parse().unwrap()),
            None,
        )
        .await
        .unwrap();
    assert_eq!(image_dimensions(&img3), Some((1, 1)));

    stub_task.await.unwrap();

    let runs = calls_by_run.lock().unwrap();
    assert_eq!(runs.len(), 4);

    // Run 0 clamped clip height to 20_000.
    let shot0 = runs[0]
        .iter()
        .find(|(m, _)| m == "Page.captureScreenshot")
        .map(|(_, p)| p)
        .unwrap();
    assert_eq!(shot0["clip"]["height"], 20_000.0);

    // Run 1 never called Page.captureScreenshot.
    assert!(!runs[1].iter().any(|(m, _)| m == "Page.captureScreenshot"));

    // Run 2 enabled Fetch, blocked req-private with BlockedByClient, continued req-data.
    assert!(runs[2].iter().any(|(m, _)| m == "Fetch.enable"));
    assert!(runs[2].iter().any(|(m, p)| {
        m == "Fetch.failRequest"
            && p["requestId"] == "req-private"
            && p["errorReason"] == "BlockedByClient"
    }));
    assert!(
        runs[2]
            .iter()
            .any(|(m, p)| m == "Fetch.continueRequest" && p["requestId"] == "req-data")
    );

    // Run 3 skipped Fetch.enable because allow_private_networks=true.
    assert!(!runs[3].iter().any(|(m, _)| m == "Fetch.enable"));
}

#[tokio::test]
#[ignore = "requires an explicitly configured Chromium executable"]
async fn chromium_screenshot_renders_scaled_png_and_bounded_full_page_jpeg() {
    let executable = PathBuf::from(std::env::var_os("MOLECULE_TEST_CHROMIUM").unwrap());
    let provider = ChromiumScreenshot::new(executable, Duration::from_secs(20)).unwrap();
    let html = Source::Html(
        "<!doctype html><style>body { margin: 0 } main { height: 900px; background: rgb(0, 80, 160) }</style><main>Rust screenshot</main>".into()
    );
    let png = provider
        .capture(
            html.clone(),
            Some(Options {
                width: Some(400),
                height: Some(200),
                scale: Some(2.0),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
    assert_eq!(u32::from_be_bytes(png[16..20].try_into().unwrap()), 800);
    assert_eq!(u32::from_be_bytes(png[20..24].try_into().unwrap()), 400);
    let jpeg = provider
        .capture(
            html.clone(),
            Some(Options {
                width: Some(400),
                height: Some(200),
                format: Some(Format::Jpeg),
                full_page: Some(true),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(&jpeg[..3], b"\xff\xd8\xff");
    assert!(jpeg.len() > 300);
    let full = provider
        .capture(
            html,
            Some(Options {
                width: Some(400),
                height: Some(200),
                full_page: Some(true),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(u32::from_be_bytes(full[16..20].try_into().unwrap()), 400);
    assert_eq!(u32::from_be_bytes(full[20..24].try_into().unwrap()), 900);
}

#[tokio::test]
async fn chromium_screenshot_reuses_pooled_browser_with_isolated_contexts_and_egress_guards() {
    let png_bytes: &[u8] = &[
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6,
        0, 0, 0, 31, 21, 196, 137,
    ];
    let jpeg_bytes: &[u8] = &[
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x03, 0x00, 0x02, 0x01, 0x01, 0x00,
    ];
    let encoded_png = STANDARD.encode(png_bytes);
    let encoded_jpeg = STANDARD.encode(jpeg_bytes);

    let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_port = ws_listener.local_addr().unwrap().port();
    type RecordedRuns = Arc<Mutex<Vec<Vec<(String, Value)>>>>;
    let calls_by_run: RecordedRuns = Arc::new(Mutex::new(Vec::new()));

    let recorded = Arc::clone(&calls_by_run);
    let stub_task = tokio::spawn(async move {
        // 3 connections:
        // 0: HTML capture inside isolated context with DocumentOnly Fetch guard
        // 1: Public URL JPEG capture reusing the SAME browser with a fresh BrowserContext
        // 2: Browser.close on provider.close()
        for run in 0..3usize {
            let (stream, _) = ws_listener.accept().await.unwrap();
            let mut ws = accept_async(stream).await.unwrap();
            let mut run_calls = Vec::new();
            let mut last_url = String::new();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap().to_owned();
                let params = req["params"].clone();
                run_calls.push((method.clone(), params.clone()));

                let result = match method.as_str() {
                    "Target.createBrowserContext" => {
                        json!({"browserContextId": format!("shot-ctx-{run}")})
                    }
                    "Target.createTarget" => json!({"targetId": format!("shot-target-{run}")}),
                    "Target.attachToTarget" => json!({"sessionId": format!("shot-session-{run}")}),
                    "Fetch.enable"
                    | "Fetch.continueRequest"
                    | "Fetch.failRequest"
                    | "Emulation.setDeviceMetricsOverride"
                    | "Page.enable"
                    | "Target.closeTarget"
                    | "Target.disposeBrowserContext"
                    | "Browser.close" => json!({}),
                    "Page.navigate" => {
                        last_url = params["url"].as_str().unwrap().to_owned();
                        if run == 0 {
                            // Verify HTML DocumentOnly guard allows the local document URL & data:
                            // while blocking both private loopback and external public subresources.
                            for (rid, url) in [
                                ("req-doc", last_url.as_str()),
                                ("req-data", "data:image/png;base64,AA=="),
                                ("req-private", "http://127.0.0.1/admin"),
                                ("req-ext", "https://93.184.216.34/tracker.png"),
                            ] {
                                let event = json!({
                                    "method": "Fetch.requestPaused",
                                    "params": {
                                        "requestId": rid,
                                        "request": { "url": url }
                                    }
                                });
                                let _ = ws.send(Message::Text(event.to_string().into())).await;
                            }
                        } else if run == 1 {
                            for (rid, url) in [
                                ("req-meta", "http://169.254.169.254/latest/meta-data/"),
                                ("req-pub", "https://93.184.216.34/asset.png"),
                            ] {
                                let event = json!({
                                    "method": "Fetch.requestPaused",
                                    "params": {
                                        "requestId": rid,
                                        "request": { "url": url }
                                    }
                                });
                                let _ = ws.send(Message::Text(event.to_string().into())).await;
                            }
                        }
                        json!({"frameId": "f1"})
                    }
                    "Runtime.evaluate" => {
                        json!({"result": {"value": {"ready": "complete", "url": last_url}}})
                    }
                    "Page.captureScreenshot" => {
                        let data = if params["format"] == "jpeg" {
                            &encoded_jpeg
                        } else {
                            &encoded_png
                        };
                        json!({"data": data})
                    }
                    _ => json!({}),
                };
                let reply = json!({"id": id, "result": result});
                let _ = ws.send(Message::Text(reply.to_string().into())).await;
                if method == "Target.disposeBrowserContext" || method == "Browser.close" {
                    break;
                }
            }
            recorded.lock().unwrap().push(run_calls);
        }
    });

    let script_dir = tempfile::tempdir().unwrap();
    let spawn_log = script_dir.path().join("spawns.log");
    let script_path = script_dir.path().join("fake-pooled-shot.sh");
    let script = format!(
        "#!/bin/sh\necho spawned >> '{}'\nfor arg in \"$@\"; do\n  case \"$arg\" in\n    --user-data-dir=*) dir=\"${{arg#--user-data-dir=}}\" ;;\n  esac\ndone\nprintf '{ws_port}\\n/devtools/browser/deadbeef-0000-4000-8000-000000000020\\n' > \"$dir/DevToolsActivePort\"\nwhile true; do sleep 1; done\n",
        spawn_log.display(),
    );
    std::fs::write(&script_path, script).unwrap();
    let mut perms = std::fs::metadata(&script_path).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms).unwrap();

    let provider = ChromiumScreenshot::new(script_path, Duration::from_secs(10))
        .unwrap()
        .with_reuse_browser(true);
    assert!(provider.reuse_browser());

    let img0 = provider
        .capture(Source::Html("<p>Pooled HTML</p>".into()), None)
        .await
        .unwrap();
    assert_eq!(image_dimensions(&img0), Some((1, 1)));

    let img1 = provider
        .capture(
            Source::Url("https://93.184.216.34/page".parse().unwrap()),
            Some(Options {
                format: Some(Format::Jpeg),
                quality: Some(85),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(image_dimensions(&img1), Some((2, 3)));

    // Single Chromium launch reused across HTML and URL captures.
    assert_eq!(
        std::fs::read_to_string(&spawn_log).unwrap().lines().count(),
        1
    );

    provider.close().await;
    stub_task.await.unwrap();

    let runs = calls_by_run.lock().unwrap();
    assert_eq!(runs.len(), 3);

    // Run 0 (HTML): isolated BrowserContext + DocumentOnly egress guard.
    assert!(
        runs[0]
            .iter()
            .any(|(m, p)| { m == "Target.createTarget" && p["browserContextId"] == "shot-ctx-0" })
    );
    assert!(runs[0].iter().any(|(m, p)| {
        m == "Target.disposeBrowserContext" && p["browserContextId"] == "shot-ctx-0"
    }));
    assert!(
        runs[0]
            .iter()
            .any(|(m, p)| m == "Fetch.continueRequest" && p["requestId"] == "req-doc")
    );
    assert!(
        runs[0]
            .iter()
            .any(|(m, p)| m == "Fetch.continueRequest" && p["requestId"] == "req-data")
    );
    assert!(
        runs[0]
            .iter()
            .any(|(m, p)| m == "Fetch.failRequest" && p["requestId"] == "req-private")
    );
    assert!(
        runs[0]
            .iter()
            .any(|(m, p)| m == "Fetch.failRequest" && p["requestId"] == "req-ext")
    );
    assert!(!runs[0].iter().any(|(m, _)| m == "Browser.close"));

    // Run 1 (URL): fresh BrowserContext + PublicOnly egress guard.
    assert!(
        runs[1]
            .iter()
            .any(|(m, p)| { m == "Target.createTarget" && p["browserContextId"] == "shot-ctx-1" })
    );
    assert!(runs[1].iter().any(|(m, p)| {
        m == "Target.disposeBrowserContext" && p["browserContextId"] == "shot-ctx-1"
    }));
    assert!(
        runs[1]
            .iter()
            .any(|(m, p)| m == "Fetch.failRequest" && p["requestId"] == "req-meta")
    );
    assert!(
        runs[1]
            .iter()
            .any(|(m, p)| m == "Fetch.continueRequest" && p["requestId"] == "req-pub")
    );
    assert!(!runs[1].iter().any(|(m, _)| m == "Browser.close"));

    // Run 2: graceful Browser.close on provider.close().
    assert!(runs[2].iter().any(|(m, _)| m == "Browser.close"));
}
