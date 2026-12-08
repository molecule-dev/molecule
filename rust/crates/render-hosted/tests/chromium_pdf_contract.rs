use std::{path::PathBuf, time::Duration};

use lopdf::Document;
use molecule_api::{
    http::HttpError,
    pdf::{Margin, Options, PageFormat, PdfProvider},
};
use molecule_api_render_hosted::chromium_pdf::ChromiumPdf;
use serde_json::{Map, json};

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
