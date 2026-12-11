use std::{
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use lopdf::Document;
use molecule_api::{
    http::HttpError,
    pdf::{Margin, Options, PageFormat, PdfProvider, Rasterize, Watermark},
    screenshots::Format,
};
use molecule_api_render_hosted::{
    chromium_pdf::{
        ChromiumPdf, DEFAULT_LAUNCH_ARGS, DEFAULT_TIMEOUT, create_provider, print_options,
    },
    chromium_screenshot::image_dimensions,
    programmatic_pdf::NativePdf,
};
use serde_json::{Map, Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

#[tokio::test]
async fn chromium_pdf_checks_configuration_and_page_options_before_launch() {
    assert!(ChromiumPdf::new(PathBuf::from("chromium"), Duration::from_secs(10)).is_err());
    let provider = ChromiumPdf::new(
        PathBuf::from("/rust-test/chromium"),
        Duration::from_secs(10),
    )
    .unwrap();
    let error = provider
        .render_html(
            "<b>Rust</b>",
            Some(&Options {
                scale: Some(f64::NAN),
                ..Default::default()
            }),
        )
        .await
        .unwrap_err();
    assert_eq!(error.kind, HttpError::Rejected(400));
    let error = provider.render_html("", None).await.unwrap_err();
    assert_eq!(error.kind, HttpError::Rejected(400));
    assert!(
        provider
            .with_delimiters(String::new(), "]]".into())
            .is_err()
    );
}

#[tokio::test]
async fn chromium_pdf_options_builders_and_document_operations() {
    let provider = create_provider(PathBuf::from("/rust-test/chromium"))
        .unwrap()
        .with_headless(false)
        .with_launch_args(vec!["--custom-flag".into()])
        .with_allow_private_networks(true);
    assert_eq!(provider.timeout(), DEFAULT_TIMEOUT);
    assert_eq!(
        DEFAULT_LAUNCH_ARGS,
        &["--no-sandbox", "--disable-setuid-sandbox"]
    );
    assert!(!provider.headless());
    assert_eq!(provider.launch_args(), &["--custom-flag"]);
    assert!(provider.allow_private_networks());

    let params = print_options(Options {
        format: Some(PageFormat::Letter),
        landscape: Some(true),
        margin: Some(Margin {
            top: Some("1in".into()),
            right: Some("25.4mm".into()),
            bottom: Some("2.54cm".into()),
            left: Some("96px".into()),
        }),
        header_template: Some("<span>Header</span>".into()),
        footer_template: Some("<span>Footer</span>".into()),
        print_background: Some(true),
        page_ranges: Some("1-2, 4".into()),
        scale: Some(1.5),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(params["landscape"], true);
    assert_eq!(params["displayHeaderFooter"], true);
    assert_eq!(params["headerTemplate"], "<span>Header</span>");
    assert_eq!(params["footerTemplate"], "<span>Footer</span>");
    assert_eq!(params["printBackground"], true);
    assert_eq!(params["paperWidth"], 8.5);
    assert_eq!(params["paperHeight"], 11.0);
    assert!((params["marginTop"].as_f64().unwrap() - 1.0).abs() < 1e-4);
    assert!((params["marginRight"].as_f64().unwrap() - 1.0).abs() < 1e-4);
    assert!((params["marginBottom"].as_f64().unwrap() - 1.0).abs() < 1e-4);
    assert!((params["marginLeft"].as_f64().unwrap() - 1.0).abs() < 1e-4);
    assert_eq!(params["pageRanges"], "1-2, 4");
    assert_eq!(params["scale"], 1.5);

    for bad in [
        Options {
            scale: Some(0.05),
            ..Default::default()
        },
        Options {
            scale: Some(2.5),
            ..Default::default()
        },
        Options {
            page_ranges: Some("abc".into()),
            ..Default::default()
        },
    ] {
        assert_eq!(
            print_options(bad).unwrap_err().kind,
            HttpError::Rejected(400)
        );
    }

    // Delegated document operations work without spawning Chromium.
    let native = NativePdf::default();
    let a = native.render_html("<p>Page A</p>", None).await.unwrap();
    let b = native.render_html("<p>Page B</p>", None).await.unwrap();
    let merged = provider.merge(&[&a, &b]).await.unwrap();
    assert_eq!(provider.page_count(&merged).await.unwrap(), 2);
    let marked = provider
        .watermark(
            &merged,
            "CONFIDENTIAL",
            Some(&Watermark {
                opacity: Some(0.25),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    let meta = provider.metadata(&marked).await.unwrap();
    assert_eq!(meta.page_count, 2);
    // Relative poppler path rejected; explicitly disabling poppler returns 501.
    assert_eq!(
        create_provider(PathBuf::from("/rust-test/chromium"))
            .unwrap()
            .with_poppler_path(Some(PathBuf::from("pdftoppm")))
            .err()
            .unwrap()
            .kind,
        HttpError::Rejected(400)
    );
    let no_poppler = provider.with_poppler_path(None).unwrap();
    assert!(no_poppler.poppler_path().is_none());
    let err = no_poppler.to_images(&marked, None).await.unwrap_err();
    assert_eq!(err.kind, HttpError::Rejected(501));
    assert_eq!(
        err.error_key.as_deref(),
        Some("pdf.error.toImagesNotSupported")
    );
}

#[tokio::test]
async fn chromium_pdf_stub_cdp_renders_html_and_escaped_templates() {
    let sample_pdf = NativePdf::default()
        .render_html("<h1>Stub PDF</h1>", None)
        .await
        .unwrap();
    let encoded_pdf = STANDARD.encode(&sample_pdf);

    let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_port = ws_listener.local_addr().unwrap().port();
    type FetchedHtml = Arc<Mutex<Vec<(String, Option<String>)>>>;
    let recorded_calls: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
    let fetched_html: FetchedHtml = Arc::new(Mutex::new(Vec::new()));

    let server_calls = Arc::clone(&recorded_calls);
    let server_html = Arc::clone(&fetched_html);
    let stub_task = tokio::spawn(async move {
        for _ in 0..2 {
            let (stream, _) = ws_listener.accept().await.unwrap();
            let mut ws = accept_async(stream).await.unwrap();
            let mut last_url = String::new();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap().to_owned();
                let params = req["params"].clone();
                server_calls
                    .lock()
                    .unwrap()
                    .push((method.clone(), params.clone()));
                let result = match method.as_str() {
                    "Target.createTarget" => json!({"targetId": "target-1"}),
                    "Target.attachToTarget" => json!({"sessionId": "session-1"}),
                    "Page.enable" | "Browser.close" => json!({}),
                    "Page.navigate" => {
                        last_url = params["url"].as_str().unwrap().to_owned();
                        // Fetch the loopback /render document to verify CSP and HTML content.
                        let addr = last_url
                            .strip_prefix("http://")
                            .unwrap()
                            .split('/')
                            .next()
                            .unwrap();
                        let mut conn = tokio::net::TcpStream::connect(addr).await.unwrap();
                        use tokio::io::{AsyncReadExt, AsyncWriteExt};
                        let http_req = format!(
                            "GET /render HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
                        );
                        conn.write_all(http_req.as_bytes()).await.unwrap();
                        let mut buf = Vec::new();
                        conn.read_to_end(&mut buf).await.unwrap();
                        let raw = String::from_utf8_lossy(&buf).into_owned();
                        let (head, body) = raw.split_once("\r\n\r\n").unwrap();
                        let csp = head.lines().find_map(|line| {
                            let (k, v) = line.split_once(':')?;
                            k.eq_ignore_ascii_case("content-security-policy")
                                .then(|| v.trim().to_owned())
                        });
                        server_html.lock().unwrap().push((body.to_owned(), csp));
                        json!({"frameId": "frame-1"})
                    }
                    "Runtime.evaluate" => {
                        json!({"result": {"value": {"ready": "complete", "url": last_url}}})
                    }
                    "Page.printToPDF" => json!({"data": encoded_pdf}),
                    _ => json!({}),
                };
                let reply = json!({"id": id, "result": result});
                let _ = ws.send(Message::Text(reply.to_string().into())).await;
                if method == "Browser.close" {
                    break;
                }
            }
        }
    });

    let script_dir = tempfile::tempdir().unwrap();
    let script_path = script_dir.path().join("fake-chromium.sh");
    let script = format!(
        "#!/bin/sh\nfor arg in \"$@\"; do\n  case \"$arg\" in\n    --user-data-dir=*) dir=\"${{arg#--user-data-dir=}}\" ;;\n  esac\ndone\nprintf '{ws_port}\\n/devtools/browser/deadbeef-0000-4000-8000-000000000001\\n' > \"$dir/DevToolsActivePort\"\nwhile true; do sleep 1; done\n"
    );
    std::fs::write(&script_path, script).unwrap();
    let mut perms = std::fs::metadata(&script_path).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms).unwrap();

    let provider = ChromiumPdf::new(script_path, Duration::from_secs(10))
        .unwrap()
        .with_delimiters("[[".into(), "]]".into())
        .unwrap();

    let out = provider
        .render_html(
            "<h1>Hello</h1>",
            Some(&Options {
                format: Some(PageFormat::Legal),
                print_background: Some(true),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(out, sample_pdf);

    let data = Map::from_iter([("user".into(), json!("<img src=\"x\"> & \"ok\""))]);
    let tpl_out = provider
        .render_template("<p>[[ user ]]</p>", &data, None)
        .await
        .unwrap();
    assert_eq!(tpl_out, sample_pdf);

    stub_task.await.unwrap();

    let served = fetched_html.lock().unwrap();
    assert_eq!(served.len(), 2);
    assert_eq!(served[0].0, "<h1>Hello</h1>");
    assert!(
        served[0]
            .1
            .as_deref()
            .is_some_and(|csp| csp.contains("default-src 'none'"))
    );
    assert_eq!(
        served[1].0,
        "<p>&lt;img src=&quot;x&quot;&gt; &amp; &quot;ok&quot;</p>"
    );

    let calls = recorded_calls.lock().unwrap();
    let print_call = calls
        .iter()
        .find(|(m, _)| m == "Page.printToPDF")
        .map(|(_, p)| p)
        .unwrap();
    assert_eq!(print_call["paperWidth"], 8.5);
    assert_eq!(print_call["paperHeight"], 14.0);
    assert_eq!(print_call["printBackground"], true);
}

#[tokio::test]
#[ignore = "requires an explicitly configured Chromium executable"]
async fn chromium_pdf_prints_html_and_template_without_external_document_requests() {
    let executable = PathBuf::from(std::env::var_os("MOLECULE_TEST_CHROMIUM").unwrap());
    let chromium = ChromiumPdf::new(executable, Duration::from_secs(20))
        .unwrap()
        .with_delimiters("[[".into(), "]]".into())
        .unwrap();
    let observer = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let image = observer.local_addr().unwrap();
    let html = format!(
        "<!doctype html><html><head><title>Rust PDF</title></head><body><h1>Rust first</h1><img src=\"http://{image}/plain.png\"><div style=\"break-before:page\">Rust second</div></body></html>"
    );
    let output = chromium
        .render_html(
            &html,
            Some(&Options {
                format: Some(PageFormat::Letter),
                landscape: Some(true),
                margin: Some(Margin {
                    top: Some("0.5in".into()),
                    ..Default::default()
                }),
                page_ranges: Some("2".into()),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    let pdf = Document::load_mem(&output).unwrap();
    let text = pdf.extract_text(&[1]).unwrap();
    assert!(text.contains("Rust second"));
    assert!(!text.contains("Rust first"));
    assert_eq!(chromium.page_count(&output).await.unwrap(), 1);
    assert!(
        tokio::time::timeout(Duration::from_millis(200), observer.accept())
            .await
            .is_err()
    );

    let data = Map::from_iter([("name".into(), json!("Rust <literal> \"quoted\""))]);
    let output = chromium
        .render_template("<p>[[ name ]]</p>", &data, None)
        .await
        .unwrap();
    let title = Document::load_mem(&output)
        .unwrap()
        .extract_text(&[1])
        .unwrap();
    assert!(title.contains("Rust <literal> \"quoted\""));
}

fn minimal_png(width: u32, height: u32) -> Vec<u8> {
    let mut out = vec![137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
    out.extend_from_slice(&width.to_be_bytes());
    out.extend_from_slice(&height.to_be_bytes());
    out.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
    out
}

fn minimal_jpeg(width: u16, height: u16) -> Vec<u8> {
    let mut out = vec![0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08];
    out.extend_from_slice(&height.to_be_bytes());
    out.extend_from_slice(&width.to_be_bytes());
    out.extend_from_slice(&[0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
    out
}

#[tokio::test]
async fn chromium_pdf_to_images_rasterizes_pages_with_pdftoppm() {
    let native = NativePdf::default();
    let page_one = native
        .render_html(
            "<h1>First</h1>",
            Some(&Options {
                format: Some(PageFormat::Letter),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    let page_two = native
        .render_html(
            "<h1>Second</h1>",
            Some(&Options {
                format: Some(PageFormat::Letter),
                landscape: Some(true),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    let merged = native.merge(&[&page_one, &page_two]).await.unwrap();

    // Letter portrait 612x792pt at 72 DPI => round(612*72/96)=459 x round(792*72/96)=594.
    // Letter landscape 792x612pt at 72 DPI => 594 x 459.
    let dir = tempfile::tempdir().unwrap();
    let portrait_png = dir.path().join("p.png");
    let landscape_png = dir.path().join("l.png");
    let portrait_jpg = dir.path().join("p.jpg");
    let landscape_jpg = dir.path().join("l.jpg");
    std::fs::write(&portrait_png, minimal_png(459, 594)).unwrap();
    std::fs::write(&landscape_png, minimal_png(594, 459)).unwrap();
    std::fs::write(&portrait_jpg, minimal_jpeg(459, 594)).unwrap();
    std::fs::write(&landscape_jpg, minimal_jpeg(594, 459)).unwrap();

    let args_log = dir.path().join("args.log");
    let fake_poppler = dir.path().join("fake-pdftoppm.sh");
    let script = format!(
        "#!/bin/sh\nset -e\necho \"$*\" >> '{}'\nfmt=png\nw=0\nprev=''\nlast=''\nfor arg in \"$@\"; do\n  case \"$arg\" in\n    -jpeg) fmt=jpeg ;;\n  esac\n  if [ \"$prev\" = \"-scale-to-x\" ]; then w=\"$arg\"; fi\n  prev=\"$arg\"\n  last=\"$arg\"\ndone\nif [ \"$fmt\" = \"jpeg\" ]; then\n  if [ \"$w\" = \"594\" ]; then cp '{}' \"${{last}}.jpg\"; else cp '{}' \"${{last}}.jpg\"; fi\nelse\n  if [ \"$w\" = \"594\" ]; then cp '{}' \"${{last}}.png\"; else cp '{}' \"${{last}}.png\"; fi\nfi\n",
        args_log.display(),
        landscape_jpg.display(),
        portrait_jpg.display(),
        landscape_png.display(),
        portrait_png.display(),
    );
    std::fs::write(&fake_poppler, script).unwrap();
    let mut perms = std::fs::metadata(&fake_poppler).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&fake_poppler, perms).unwrap();

    let provider = ChromiumPdf::new(
        PathBuf::from("/rust-test/chromium"),
        Duration::from_secs(10),
    )
    .unwrap()
    .with_poppler_path(Some(fake_poppler.clone()))
    .unwrap();
    assert_eq!(provider.poppler_path(), Some(fake_poppler.as_path()));

    // Caller order, duplicate page numbers, and out-of-range page skipping.
    let pngs = provider
        .to_images(
            &merged,
            Some(&Rasterize {
                format: Some(Format::Png),
                dpi: Some(72),
                pages: Some(vec![2, 99, 1, 0, 2]),
                quality: None,
            }),
        )
        .await
        .unwrap();
    assert_eq!(pngs.len(), 3);
    assert_eq!(image_dimensions(&pngs[0]), Some((594, 459)));
    assert_eq!(image_dimensions(&pngs[1]), Some((459, 594)));
    assert_eq!(image_dimensions(&pngs[2]), Some((594, 459)));

    // JPEG format passes quality option and validates JPEG SOF0 dimensions.
    let jpegs = provider
        .to_images(
            &merged,
            Some(&Rasterize {
                format: Some(Format::Jpeg),
                dpi: Some(72),
                pages: Some(vec![1, 2]),
                quality: Some(88),
            }),
        )
        .await
        .unwrap();
    assert_eq!(jpegs.len(), 2);
    assert_eq!(image_dimensions(&jpegs[0]), Some((459, 594)));
    assert_eq!(image_dimensions(&jpegs[1]), Some((594, 459)));

    let logged = std::fs::read_to_string(&args_log).unwrap();
    assert!(logged.contains("-cropbox -scale-dimension-before-rotation"));
    assert!(logged.contains("-jpeg -jpegopt quality=88"));

    // Empty page selection returns 0 images without invoking pdftoppm.
    let before_empty = logged.lines().count();
    let empty = provider
        .to_images(
            &merged,
            Some(&Rasterize {
                pages: Some(Vec::new()),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    assert!(empty.is_empty());
    assert_eq!(
        std::fs::read_to_string(&args_log).unwrap().lines().count(),
        before_empty
    );

    // Invalid rasterize options and malformed PDFs fail before spawning pdftoppm.
    assert_eq!(
        provider
            .to_images(b"not-a-pdf", None)
            .await
            .unwrap_err()
            .kind,
        HttpError::Rejected(400)
    );
    for bad in [
        Rasterize {
            dpi: Some(0),
            ..Default::default()
        },
        Rasterize {
            dpi: Some(1201),
            ..Default::default()
        },
        Rasterize {
            format: Some(Format::Jpeg),
            quality: Some(0),
            ..Default::default()
        },
        Rasterize {
            format: Some(Format::Jpeg),
            quality: Some(101),
            ..Default::default()
        },
    ] {
        assert_eq!(
            provider
                .to_images(&merged, Some(&bad))
                .await
                .unwrap_err()
                .kind,
            HttpError::Rejected(400)
        );
    }
    assert_eq!(
        provider
            .to_images(
                &merged,
                Some(&Rasterize {
                    pages: Some(vec![1; 101]),
                    ..Default::default()
                })
            )
            .await
            .unwrap_err()
            .kind,
        HttpError::Rejected(413)
    );

    // When real system pdftoppm is installed, verify end-to-end real Poppler execution too.
    let real_provider = ChromiumPdf::new(
        PathBuf::from("/rust-test/chromium"),
        Duration::from_secs(15),
    )
    .unwrap();
    if real_provider.poppler_path().is_some() {
        let real_pngs = real_provider
            .to_images(
                &merged,
                Some(&Rasterize {
                    format: Some(Format::Png),
                    dpi: Some(72),
                    pages: Some(vec![2, 1]),
                    quality: None,
                }),
            )
            .await
            .unwrap();
        assert_eq!(real_pngs.len(), 2);
        assert_eq!(image_dimensions(&real_pngs[0]), Some((594, 459)));
        assert_eq!(image_dimensions(&real_pngs[1]), Some((459, 594)));

        let real_jpegs = real_provider
            .to_images(
                &merged,
                Some(&Rasterize {
                    format: Some(Format::Jpeg),
                    dpi: Some(72),
                    pages: Some(vec![1]),
                    quality: Some(85),
                }),
            )
            .await
            .unwrap();
        assert_eq!(real_jpegs.len(), 1);
        assert_eq!(image_dimensions(&real_jpegs[0]), Some((459, 594)));
    }
}

#[tokio::test]
async fn chromium_pdf_reuses_pooled_browser_with_isolated_contexts_and_clean_shutdown() {
    let sample_pdf = NativePdf::default()
        .render_html("<h1>Pooled PDF</h1>", None)
        .await
        .unwrap();
    let encoded_pdf = STANDARD.encode(&sample_pdf);

    let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_port = ws_listener.local_addr().unwrap().port();
    type RecordedRuns = Arc<Mutex<Vec<Vec<(String, Value)>>>>;
    let recorded_runs: RecordedRuns = Arc::new(Mutex::new(Vec::new()));
    let fetched_urls: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

    let server_runs = Arc::clone(&recorded_runs);
    let server_urls = Arc::clone(&fetched_urls);
    let stub_task = tokio::spawn(async move {
        // 3 connections: render 1, render 2, and explicit provider.close().
        for run in 0..3usize {
            let (stream, _) = ws_listener.accept().await.unwrap();
            let mut ws = accept_async(stream).await.unwrap();
            let mut calls = Vec::new();
            let mut last_url = String::new();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap().to_owned();
                let params = req["params"].clone();
                calls.push((method.clone(), params.clone()));
                let result = match method.as_str() {
                    "Target.createBrowserContext" => {
                        json!({"browserContextId": format!("ctx-{run}")})
                    }
                    "Target.createTarget" => json!({"targetId": format!("target-{run}")}),
                    "Target.attachToTarget" => json!({"sessionId": format!("session-{run}")}),
                    "Page.enable"
                    | "Target.closeTarget"
                    | "Target.disposeBrowserContext"
                    | "Browser.close" => json!({}),
                    "Page.navigate" => {
                        last_url = params["url"].as_str().unwrap().to_owned();
                        server_urls.lock().unwrap().push(last_url.clone());
                        let rest = last_url.strip_prefix("http://").unwrap();
                        let (addr, path) = rest.split_once('/').unwrap();
                        let mut conn = tokio::net::TcpStream::connect(addr).await.unwrap();
                        use tokio::io::{AsyncReadExt, AsyncWriteExt};
                        let http_req = format!(
                            "GET /{path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
                        );
                        conn.write_all(http_req.as_bytes()).await.unwrap();
                        let mut buf = Vec::new();
                        conn.read_to_end(&mut buf).await.unwrap();
                        let raw = String::from_utf8_lossy(&buf);
                        assert!(raw.starts_with("HTTP/1.1 200"));
                        assert!(raw.contains("default-src 'none'"));
                        json!({"frameId": "frame-1"})
                    }
                    "Runtime.evaluate" => {
                        json!({"result": {"value": {"ready": "complete", "url": last_url}}})
                    }
                    "Page.printToPDF" => json!({"data": encoded_pdf}),
                    _ => json!({}),
                };
                let reply = json!({"id": id, "result": result});
                let _ = ws.send(Message::Text(reply.to_string().into())).await;
                if method == "Target.disposeBrowserContext" || method == "Browser.close" {
                    break;
                }
            }
            server_runs.lock().unwrap().push(calls);
        }
    });

    let script_dir = tempfile::tempdir().unwrap();
    let spawn_log = script_dir.path().join("spawns.log");
    let script_path = script_dir.path().join("fake-pooled-chromium.sh");
    let script = format!(
        "#!/bin/sh\necho spawned >> '{}'\nfor arg in \"$@\"; do\n  case \"$arg\" in\n    --user-data-dir=*) dir=\"${{arg#--user-data-dir=}}\" ;;\n  esac\ndone\nprintf '{ws_port}\\n/devtools/browser/deadbeef-0000-4000-8000-000000000010\\n' > \"$dir/DevToolsActivePort\"\nwhile true; do sleep 1; done\n",
        spawn_log.display(),
    );
    std::fs::write(&script_path, script).unwrap();
    let mut perms = std::fs::metadata(&script_path).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms).unwrap();

    let provider = ChromiumPdf::new(script_path, Duration::from_secs(10))
        .unwrap()
        .with_reuse_browser(true);
    assert!(provider.reuse_browser());

    let first = provider.render_html("<h1>One</h1>", None).await.unwrap();
    let second = provider.render_html("<h1>Two</h1>", None).await.unwrap();
    assert_eq!(first, sample_pdf);
    assert_eq!(second, sample_pdf);

    // Only ONE browser process was launched across both captures.
    let spawns = std::fs::read_to_string(&spawn_log).unwrap();
    assert_eq!(spawns.lines().count(), 1);

    // Shut down pooled browser cleanly.
    provider.close().await;
    stub_task.await.unwrap();

    let runs = recorded_runs.lock().unwrap();
    assert_eq!(runs.len(), 3);
    for (idx, run) in runs[..2].iter().enumerate() {
        let expected_ctx = format!("ctx-{idx}");
        let expected_target = format!("target-{idx}");
        assert!(run.iter().any(|(m, _)| m == "Target.createBrowserContext"));
        assert!(
            run.iter().any(|(m, p)| {
                m == "Target.createTarget" && p["browserContextId"] == expected_ctx
            })
        );
        assert!(
            run.iter()
                .any(|(m, p)| m == "Target.closeTarget" && p["targetId"] == expected_target)
        );
        assert!(run.iter().any(|(m, p)| {
            m == "Target.disposeBrowserContext" && p["browserContextId"] == expected_ctx
        }));
        assert!(!run.iter().any(|(m, _)| m == "Browser.close"));
    }
    // Distinct per-capture document tokens were served.
    let urls = fetched_urls.lock().unwrap();
    assert_eq!(urls.len(), 2);
    assert_ne!(urls[0], urls[1]);
    // Third connection was graceful Browser.close on provider.close().
    assert!(runs[2].iter().any(|(m, _)| m == "Browser.close"));
}
