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
    pdf::{Margin, Options, PageFormat, PdfProvider, Watermark},
};
use molecule_api_render_hosted::{
    chromium_pdf::{
        ChromiumPdf, DEFAULT_LAUNCH_ARGS, DEFAULT_TIMEOUT, create_provider, print_options,
    },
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
    let err = provider.to_images(&marked, None).await.unwrap_err();
    assert_eq!(err.kind, HttpError::Rejected(501));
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
