use std::{
    num::NonZeroU32,
    process::Command,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::SecondsFormat;
use lopdf::{Document, Object, dictionary, text_string};
use molecule_api::{
    bond::Registry,
    http::{HttpError, ServiceError},
    image::{self, IMAGE, ImageProvider},
    pdf::{Options as PdfOptions, PDF, PageFormat, PdfProvider, Watermark},
    screenshots::{Format, Options as ScreenshotOptions, SCREENSHOTS, ScreenshotProvider, Source},
    secrets::Definitions,
};
use molecule_api_http::hosted_services::GatewayConfig;
use molecule_api_render_hosted::{
    image::{self as hosted_image, MoleculeImage, Operation},
    pdf::{self, MoleculePdf},
    screenshot::{self, MoleculeScreenshot},
};
use serde_json::{Map, Value, json};

const FIXTURE_KEY: &str = "rust-fixture-credential";
const PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Xm7sAAAAASUVORK5CYII=";
const JPEG: &str = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8Af3//2Q==";

#[tokio::test]
#[ignore = "requires the pinned published Molecule screenshot provider"]
async fn hosted_screenshot_matches_published_sources_formats_limits_and_refusals() {
    let (endpoint, fixture) = server().await;
    let endpoint = format!("{endpoint}///");
    let module = std::env::var_os("MOLECULE_TEST_MOLECULE_SCREENSHOTS_JS_MODULE").unwrap();
    let reference_endpoint = endpoint.clone();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/molecule-screenshots-reference.mjs"
            ))
            .arg(module)
            .arg(reference_endpoint)
            .env_remove("MOLECULE_API_KEY")
            .env_remove("MOLECULE_SERVICES_URL")
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    let definitions = Definitions::default();
    MoleculeScreenshot::register_secrets(&definitions);
    let key = definitions.get("MOLECULE_API_KEY").unwrap();
    assert_eq!(
        reference["setup"],
        json!({
            "name": "molecule", "base": screenshot::DEFAULT_SERVICES_URL,
            "limits": {"minViewport": screenshot::MIN_VIEWPORT, "maxViewport": screenshot::MAX_VIEWPORT,
                       "maxScale": screenshot::MAX_SCALE, "maxQuality": screenshot::MAX_QUALITY,
                       "maxDelayMs": screenshot::MAX_DELAY_MS, "maxUrlChars": screenshot::MAX_URL_CHARS,
                       "maxHtmlChars": screenshot::MAX_HTML_CHARS, "maxFullPageHeight": screenshot::MAX_FULL_PAGE_HEIGHT,
                       "maxPixels": screenshot::MAX_PIXELS, "maxResultBytes": screenshot::MAX_RESULT_BYTES},
            "secret": {"key": key.key, "required": key.required, "description": key.description,
                       "helpUrl": key.help_url, "example": key.example}
        })
    );
    for entry in reference["endpoints"].as_array().unwrap() {
        let endpoint = entry[0].as_str().unwrap();
        assert_eq!(
            MoleculeScreenshot::new(Some(FIXTURE_KEY), config(endpoint)).is_ok(),
            entry[1].as_bool().unwrap(),
            "{endpoint}"
        );
    }
    let provider = MoleculeScreenshot::new(Some(FIXTURE_KEY), config(&endpoint)).unwrap();
    let no_key = MoleculeScreenshot::new(None, config(&endpoint)).unwrap();
    let source = || Source::Html("<p>Rust screenshot</p>".to_owned());
    let capture = provider
        .capture_with_metadata(
            source(),
            Some(ScreenshotOptions {
                width: Some(320),
                height: Some(240),
                format: Some(Format::Jpeg),
                quality: Some(87),
                scale: Some(1.25),
                delay_ms: Some(100),
                full_page: Some(false),
            }),
        )
        .await
        .unwrap();
    assert_eq!(capture.format, Format::Jpeg);
    assert_eq!(
        json!({"data":STANDARD.encode(&capture.image),"mimeType":"image/jpeg",
        "width":capture.width,"height":capture.height,"bytes":capture.image.len()}),
        reference["result"]
    );
    let url = Source::Url("https://example.invalid/rust-screenshot".parse().unwrap());
    assert_eq!(
        json!(STANDARD.encode(provider.capture(url, None).await.unwrap())),
        reference["urlBytes"]
    );

    let inherited = ScreenshotOptions::default();
    let mut errors = vec![
        no_key.capture(source(), None).await.unwrap_err(),
        provider
            .capture(Source::Html(String::new()), None)
            .await
            .unwrap_err(),
        provider
            .capture(
                Source::Html("🚀".repeat(screenshot::MAX_HTML_CHARS / 2 + 1)),
                None,
            )
            .await
            .unwrap_err(),
        provider
            .capture(
                Source::Url(
                    format!(
                        "https://example.invalid/{}",
                        "a".repeat(screenshot::MAX_URL_CHARS)
                    )
                    .parse()
                    .unwrap(),
                ),
                None,
            )
            .await
            .unwrap_err(),
    ];
    for options in [
        ScreenshotOptions {
            width: Some(15),
            ..inherited
        },
        ScreenshotOptions {
            height: Some(3841),
            ..inherited
        },
        ScreenshotOptions {
            scale: Some(0.99),
            ..inherited
        },
        ScreenshotOptions {
            quality: Some(0),
            ..inherited
        },
        ScreenshotOptions {
            delay_ms: Some(5001),
            ..inherited
        },
        ScreenshotOptions {
            full_page: Some(true),
            ..inherited
        },
    ] {
        errors.push(provider.capture(source(), Some(options)).await.unwrap_err());
    }
    for value in ["rust-rate-limited", "rust-screenshot-unsafe-key"] {
        errors.push(
            provider
                .capture(Source::Html(value.to_owned()), None)
                .await
                .unwrap_err(),
        );
    }
    let failures: Vec<_> = errors
        .into_iter()
        .map(|error| {
            let HttpError::Rejected(status) = error.kind else {
                panic!("expected a service refusal")
            };
            assert!(!format!("{error:?}").contains("rust-private"));
            json!([status, error.error_key])
        })
        .collect();
    assert_eq!(json!(failures), reference["failures"]);
    let requests = fixture.requests.lock().unwrap();
    assert_eq!(requests.len(), 8);
    assert_eq!(requests[..4], requests[4..]);
}

#[tokio::test]
async fn hosted_screenshot_sends_typed_sources_and_returns_verified_image_metadata() {
    let (endpoint, fixture) = server().await;
    let registry = Registry::default();
    let provider = Arc::new(MoleculeScreenshot::new(Some(FIXTURE_KEY), config(&endpoint)).unwrap());
    registry.bond(SCREENSHOTS, provider.clone());
    let options = ScreenshotOptions {
        width: Some(320),
        height: Some(200),
        full_page: Some(false),
        delay_ms: Some(100),
        ..ScreenshotOptions::default()
    };
    let capture = provider
        .capture_with_metadata(Source::Html("<h1>Rust test</h1>".into()), Some(options))
        .await
        .unwrap();
    assert_eq!(
        (capture.width, capture.height, capture.format),
        (1, 1, Format::Png)
    );
    assert_eq!(capture.image, STANDARD.decode(PNG).unwrap());
    let url = Source::Url("https://example.test/rust-page".parse().unwrap());
    let image = registry
        .require(SCREENSHOTS)
        .unwrap()
        .capture(url, None)
        .await
        .unwrap();
    assert_eq!(image, capture.image);

    let requests = fixture.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].0, "screenshots/capture");
    assert_eq!(
        requests[0].1,
        json!({"html":"<h1>Rust test</h1>","options":{"width":320,"height":200,"fullPage":false,"delayMs":100}})
    );
    assert_eq!(
        requests[1].1,
        json!({"url":"https://example.test/rust-page"})
    );
}

#[tokio::test]
async fn hosted_screenshot_rejects_unbounded_requests_and_preserves_service_errors() {
    let (endpoint, fixture) = server().await;
    let provider = MoleculeScreenshot::new(Some(FIXTURE_KEY), config(&endpoint)).unwrap();
    let no_key = MoleculeScreenshot::new(None, config(&endpoint)).unwrap();
    let source = || Source::Html("<p>Rust</p>".into());
    let error = no_key
        .capture_with_metadata(source(), None)
        .await
        .err()
        .unwrap();
    assert_eq!(
        error,
        ServiceError::refused(401, Some("hostedServices.error.tokenInvalid"))
    );
    let large_scene = ScreenshotOptions {
        width: Some(3840),
        height: Some(3840),
        full_page: Some(true),
        scale: Some(3.0),
        ..ScreenshotOptions::default()
    };
    assert_eq!(
        provider
            .capture_with_metadata(source(), Some(large_scene))
            .await
            .err()
            .unwrap()
            .kind,
        HttpError::Rejected(400)
    );
    assert_eq!(
        provider
            .capture_with_metadata(Source::Html("a".repeat(2_000_001)), None)
            .await
            .err()
            .unwrap()
            .kind,
        HttpError::Rejected(413)
    );
    assert!(fixture.requests.lock().unwrap().is_empty());

    let limited = provider
        .capture_with_metadata(Source::Html("rust-rate-limited".into()), None)
        .await
        .err()
        .unwrap();
    assert_eq!(
        limited,
        ServiceError::refused(429, Some("hostedServices.error.rateLimited"))
    );
    let inconsistent = provider
        .capture_with_metadata(Source::Html("rust-inconsistent".into()), None)
        .await
        .err()
        .unwrap();
    assert_eq!(inconsistent.kind, HttpError::InvalidResponse);
}

#[tokio::test]
async fn hosted_pdf_uses_exact_render_merge_and_watermark_protocol_and_local_metadata() {
    let (endpoint, fixture) = server().await;
    let registry = Registry::default();
    let provider = Arc::new(MoleculePdf::new(Some(FIXTURE_KEY), config(&endpoint)).unwrap());
    registry.bond(PDF, provider.clone());
    let bonded = registry.require(PDF).unwrap();
    let options = PdfOptions {
        format: Some(PageFormat::A4),
        landscape: Some(true),
        page_ranges: Some("1".into()),
        ..PdfOptions::default()
    };
    let result = provider
        .render("<p>Rust PDF</p>", Some(&options))
        .await
        .unwrap();
    assert_eq!(result.page_count, 1);
    assert_eq!(result.document, fixture.pdf);
    let metadata = bonded.metadata(&fixture.pdf).await.unwrap();
    assert_eq!(metadata.title.as_deref(), Some("Rust fixture ∑"));
    assert_eq!(metadata.author.as_deref(), Some("Molecule"));
    assert_eq!(
        metadata.creation_date.unwrap().to_rfc3339(),
        "2026-01-01T01:02:03+00:00"
    );
    assert_eq!(bonded.page_count(&fixture.pdf).await.unwrap(), 1);
    assert_eq!(
        bonded.merge(&[&fixture.pdf, &fixture.pdf]).await.unwrap(),
        fixture.pdf
    );
    let watermark = Watermark {
        opacity: Some(0.15),
        ..Watermark::default()
    };
    assert_eq!(
        bonded
            .watermark(&fixture.pdf, "Rust fixture", Some(&watermark))
            .await
            .unwrap(),
        fixture.pdf
    );

    let requests = fixture.requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0].0, "pdf/from-html");
    assert_eq!(
        requests[0].1,
        json!({"html":"<p>Rust PDF</p>","options":{"format":"A4","landscape":true,"pageRanges":"1"}})
    );
    assert_eq!(requests[1].0, "pdf/merge");
    assert_eq!(requests[1].1["pdfs"][0], STANDARD.encode(&fixture.pdf));
    assert_eq!(requests[1].1["pdfs"].as_array().unwrap().len(), 2);
    assert_eq!(requests[2].0, "pdf/watermark");
    assert_eq!(requests[2].1["pdf"], STANDARD.encode(&fixture.pdf));
    assert_eq!(requests[2].1["text"], "Rust fixture");
    assert_eq!(requests[2].1["options"]["opacity"], 0.15);
}

#[tokio::test]
#[ignore = "requires the pinned published Molecule PDF provider"]
async fn hosted_pdf_matches_published_operations_limits_and_local_metadata() {
    let (endpoint, fixture) = server().await;
    let endpoint = format!("{endpoint}///");
    let pdf = STANDARD.encode(&fixture.pdf);
    let module = std::env::var_os("MOLECULE_TEST_MOLECULE_PDF_JS_MODULE").unwrap();
    let reference_endpoint = endpoint.clone();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/molecule-pdf-reference.mjs"
            ))
            .arg(module)
            .arg(reference_endpoint)
            .arg(pdf)
            .env_remove("MOLECULE_API_KEY")
            .env_remove("MOLECULE_SERVICES_URL")
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();

    let definitions = Definitions::default();
    MoleculePdf::register_secrets(&definitions);
    let key = definitions.get("MOLECULE_API_KEY").unwrap();
    assert_eq!(
        reference["setup"],
        json!({
            "name": "molecule", "base": pdf::DEFAULT_SERVICES_URL,
            "limits": {"maxHtmlChars": pdf::MAX_HTML_CHARS, "maxDocumentBytes": pdf::MAX_DOCUMENT_BYTES,
                       "maxMergeInputs": pdf::MAX_MERGE_INPUTS, "maxMergeTotalBytes": pdf::MAX_MERGE_BYTES,
                       "maxWatermarkTextChars": pdf::MAX_WATERMARK_TEXT_CHARS},
            "secret": {"key": key.key, "required": key.required, "description": key.description,
                       "helpUrl": key.help_url, "example": key.example}
        })
    );
    for entry in reference["endpoints"].as_array().unwrap() {
        let endpoint = entry[0].as_str().unwrap();
        assert_eq!(
            MoleculePdf::new(Some(FIXTURE_KEY), config(endpoint)).is_ok(),
            entry[1].as_bool().unwrap(),
            "{endpoint}"
        );
    }

    let provider = MoleculePdf::new(Some(FIXTURE_KEY), config(&endpoint)).unwrap();
    let no_key = MoleculePdf::new(None, config(&endpoint)).unwrap();
    let pdf = fixture.pdf.as_slice();
    let options = PdfOptions {
        format: Some(PageFormat::A4),
        landscape: Some(true),
        page_ranges: Some("1".into()),
        print_background: Some(false),
        scale: Some(1.25),
        ..PdfOptions::default()
    };
    let rendered = provider
        .render("<p>Rust PDF</p>", Some(&options))
        .await
        .unwrap();
    let results = [
        STANDARD.encode(rendered.document),
        STANDARD.encode(
            provider
                .render_html("<p>Rust plain PDF</p>", None)
                .await
                .unwrap(),
        ),
        STANDARD.encode(provider.merge(&[pdf, pdf]).await.unwrap()),
        STANDARD.encode(
            provider
                .watermark(
                    pdf,
                    "Rust fixture",
                    Some(&Watermark {
                        opacity: Some(0.15),
                        font_size: Some(12.5),
                        ..Watermark::default()
                    }),
                )
                .await
                .unwrap(),
        ),
    ];
    assert_eq!(json!(results), reference["results"]);
    assert_eq!(
        rendered.page_count,
        reference["renderedPageCount"].as_u64().unwrap() as usize
    );
    let local_count = provider.page_count(pdf).await.unwrap();
    assert_eq!(json!(local_count), reference["localPageCount"]);
    let metadata = provider.metadata(pdf).await.unwrap();
    let mut normalized = serde_json::to_value(&metadata).unwrap();
    for (field, date) in [
        ("creationDate", metadata.creation_date),
        ("modificationDate", metadata.modification_date),
    ] {
        if let Some(value) = date {
            normalized[field] = json!(value.to_rfc3339_opts(SecondsFormat::Millis, true));
        }
    }
    assert_eq!(normalized, reference["metadata"]);
    assert!(provider.metadata(b"rust-non-pdf").await.is_err());

    let errors = [
        no_key
            .render_html("<p>Rust no key</p>", None)
            .await
            .unwrap_err(),
        provider.render_html("", None).await.unwrap_err(),
        provider
            .render_html(&"🚀".repeat(pdf::MAX_HTML_CHARS / 2 + 1), None)
            .await
            .unwrap_err(),
        provider
            .render_template("Rust template", &Map::new(), None)
            .await
            .unwrap_err(),
        provider.merge(&[]).await.unwrap_err(),
        provider
            .merge(&[pdf; pdf::MAX_MERGE_INPUTS + 1])
            .await
            .unwrap_err(),
        provider.merge(&[&[]]).await.unwrap_err(),
        provider
            .watermark(pdf, "\u{feff} \t", None)
            .await
            .unwrap_err(),
        provider
            .watermark(
                pdf,
                &"🚀".repeat(pdf::MAX_WATERMARK_TEXT_CHARS / 2 + 1),
                None,
            )
            .await
            .unwrap_err(),
        provider
            .render_html("rust-pdf-budget", None)
            .await
            .unwrap_err(),
        provider
            .render_html("rust-pdf-unsafe-key", None)
            .await
            .unwrap_err(),
    ];
    let failures: Vec<_> = errors
        .into_iter()
        .map(|error| {
            let HttpError::Rejected(status) = error.kind else {
                panic!("expected a service refusal")
            };
            assert!(!format!("{error:?}").contains("rust-private"));
            json!([status, error.error_key])
        })
        .collect();
    assert_eq!(json!(failures), reference["failures"]);
    let requests = fixture.requests.lock().unwrap();
    assert_eq!(requests.len(), 12);
    assert_eq!(requests[..6], requests[6..]);
}

#[tokio::test]
async fn hosted_pdf_refuses_invalid_document_requests_before_billing() {
    let (endpoint, fixture) = server().await;
    let provider = MoleculePdf::new(Some(FIXTURE_KEY), config(&endpoint)).unwrap();
    let invalid = HttpError::Rejected(400);
    assert_eq!(
        provider.render_html("", None).await.unwrap_err().kind,
        invalid
    );
    assert_eq!(
        provider
            .render_template("Hello", &Map::new(), None)
            .await
            .unwrap_err()
            .kind,
        invalid
    );
    assert_eq!(provider.merge(&[]).await.unwrap_err().kind, invalid);
    assert_eq!(
        provider
            .merge(&[fixture.pdf.as_slice(); 21])
            .await
            .unwrap_err()
            .kind,
        HttpError::Rejected(413)
    );
    assert_eq!(
        provider
            .watermark(&fixture.pdf, " ", None)
            .await
            .unwrap_err()
            .kind,
        invalid
    );
    assert_eq!(
        provider.page_count(b"plain text").await.unwrap_err().kind,
        invalid
    );
    assert_eq!(
        provider
            .to_images(&fixture.pdf, None)
            .await
            .unwrap_err()
            .error_key
            .as_deref(),
        Some("pdf.error.toImagesNotSupported")
    );
    assert!(fixture.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn hosted_image_chains_typed_operations_in_one_scoped_request() {
    let (endpoint, fixture) = server().await;
    let registry = Registry::default();
    let provider = Arc::new(MoleculeImage::new(Some(FIXTURE_KEY), config(&endpoint)).unwrap());
    registry.bond(IMAGE, provider.clone());
    let image = STANDARD.decode(PNG).unwrap();
    let crop = image::Crop {
        left: 0,
        top: 0,
        width: NonZeroU32::MIN,
        height: NonZeroU32::MIN,
    };
    let resize = image::Resize {
        width: NonZeroU32::new(12),
        without_enlargement: Some(true),
        ..image::Resize::default()
    };
    let result = provider
        .transform(
            &image,
            &[
                Operation::Resize(resize.clone()),
                Operation::Crop(crop),
                Operation::Optimize(image::Optimize {
                    quality: Some(80),
                    strip_metadata: Some(true),
                    ..image::Optimize::default()
                }),
            ],
        )
        .await
        .unwrap();
    assert_eq!(result.image, image);
    assert_eq!(result.format, image::Format::Png);
    assert_eq!(
        (result.width, result.height, result.mime_type.as_str()),
        (1, 1, "image/png")
    );
    let bonded = registry.require(IMAGE).unwrap();
    assert_eq!(bonded.resize(&image, resize).await.unwrap(), image);
    assert_eq!(bonded.crop(&image, crop).await.unwrap(), image);
    assert_eq!(
        bonded
            .convert(&image, image::Format::Png, Some(90))
            .await
            .unwrap(),
        image
    );
    assert_eq!(
        bonded.thumbnail(&image, NonZeroU32::MIN).await.unwrap(),
        image
    );
    assert_eq!(bonded.optimize(&image, None).await.unwrap(), image);
    assert_eq!(
        bonded
            .rotate(
                &image,
                image::Rotate {
                    angle: 90.0,
                    background: None
                }
            )
            .await
            .unwrap(),
        image
    );
    assert_eq!(bonded.flip(&image).await.unwrap(), image);
    assert_eq!(bonded.flop(&image).await.unwrap(), image);
    assert_eq!(
        bonded.metadata(&image).await.unwrap_err().kind,
        HttpError::Rejected(400)
    );
    let captured = fixture.requests.lock().unwrap();
    assert_eq!(captured.len(), 9);
    assert!(
        captured
            .iter()
            .all(|request| request.0 == "image/transform" && request.1["image"] == PNG)
    );
    assert_eq!(
        captured[0].1["ops"],
        json!([
            {"op":"resize","width":12,"withoutEnlargement":true},
            {"op":"crop","left":0,"top":0,"width":1,"height":1},
            {"op":"optimize","quality":80,"stripMetadata":true},
        ])
    );
    assert_eq!(
        captured[3].1["ops"][0],
        json!({"op":"convert","format":"png","quality":90})
    );
    assert_eq!(captured[4].1["ops"][0], json!({"op":"thumbnail","size":1}));
    assert_eq!(captured[6].1["ops"][0], json!({"op":"rotate","angle":90.0}));
    assert_eq!(captured[7].1["ops"][0], json!({"op":"flip"}));
    assert_eq!(captured[8].1["ops"][0], json!({"op":"flop"}));
}

#[tokio::test]
#[ignore = "requires the pinned published Molecule image provider"]
async fn hosted_image_operations_match_the_published_gateway() {
    let (endpoint, fixture) = server().await;
    let endpoint = format!("{endpoint}///");
    let module = std::env::var_os("MOLECULE_TEST_MOLECULE_IMAGE_JS_MODULE").unwrap();
    let reference_endpoint = endpoint.clone();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/molecule-image-reference.mjs"
            ))
            .arg(module)
            .arg(reference_endpoint)
            .arg(PNG)
            .env_remove("MOLECULE_API_KEY")
            .env_remove("MOLECULE_SERVICES_URL")
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    let definitions = Definitions::default();
    MoleculeImage::register_secrets(&definitions);
    let key = definitions.get("MOLECULE_API_KEY").unwrap();
    assert_eq!(
        reference["setup"],
        json!({
            "name":"molecule", "base":hosted_image::DEFAULT_SERVICES_URL,
            "limits":{"maxImageBytes":hosted_image::MAX_IMAGE_BYTES,"maxOps":hosted_image::MAX_OPS},
            "secret":{"key":key.key,"required":key.required,"description":key.description,
                      "helpUrl":key.help_url,"example":key.example}
        })
    );
    for entry in reference["endpoints"].as_array().unwrap() {
        let endpoint = entry[0].as_str().unwrap();
        assert_eq!(
            MoleculeImage::new(Some(FIXTURE_KEY), config(endpoint)).is_ok(),
            entry[1].as_bool().unwrap(),
            "{endpoint}"
        );
    }

    let provider = MoleculeImage::new(Some(FIXTURE_KEY), config(&endpoint)).unwrap();
    let keyless = MoleculeImage::new(None, config(&endpoint)).unwrap();
    let bytes = STANDARD.decode(PNG).unwrap();
    let resize = image::Resize {
        width: NonZeroU32::new(12),
        without_enlargement: Some(true),
        ..image::Resize::default()
    };
    let crop = image::Crop {
        left: 0,
        top: 0,
        width: NonZeroU32::MIN,
        height: NonZeroU32::MIN,
    };
    let optimize = image::Optimize {
        quality: Some(80),
        strip_metadata: Some(true),
        ..image::Optimize::default()
    };
    let rotate = image::Rotate {
        angle: 90.5,
        background: None,
    };
    let pipeline = provider
        .transform(
            &bytes,
            &[
                Operation::Resize(resize.clone()),
                Operation::Crop(crop),
                Operation::Optimize(optimize),
            ],
        )
        .await
        .unwrap();
    assert_eq!(
        json!({"data":STANDARD.encode(&pipeline.image),"bytes":pipeline.image.len(),"mimeType":pipeline.mime_type,
        "format":pipeline.format,"width":pipeline.width,"height":pipeline.height}),
        reference["pipeline"]
    );
    let results = [
        provider.resize(&bytes, resize).await.unwrap(),
        provider.crop(&bytes, crop).await.unwrap(),
        provider
            .convert(&bytes, image::Format::Png, Some(90))
            .await
            .unwrap(),
        provider.thumbnail(&bytes, NonZeroU32::MIN).await.unwrap(),
        provider.optimize(&bytes, None).await.unwrap(),
        provider.rotate(&bytes, rotate).await.unwrap(),
        provider.flip(&bytes).await.unwrap(),
        provider.flop(&bytes).await.unwrap(),
    ]
    .map(|result| STANDARD.encode(result));
    assert_eq!(json!(results), reference["results"]);

    let oversized = vec![0; hosted_image::MAX_IMAGE_BYTES + 1];
    let too_many: Vec<_> = (0..=hosted_image::MAX_OPS)
        .map(|_| Operation::Flip)
        .collect();
    let errors = [
        keyless.flip(&bytes).await.unwrap_err(),
        provider.flip(&[]).await.unwrap_err(),
        provider.transform(&oversized, &[]).await.err().unwrap(),
        provider.transform(&bytes, &[]).await.err().unwrap(),
        provider.transform(&bytes, &too_many).await.err().unwrap(),
        provider.metadata(&bytes).await.unwrap_err(),
        provider
            .thumbnail(&bytes, NonZeroU32::new(332).unwrap())
            .await
            .unwrap_err(),
        provider
            .thumbnail(&bytes, NonZeroU32::new(333).unwrap())
            .await
            .unwrap_err(),
    ];
    let failures: Vec<_> = errors
        .into_iter()
        .map(|error| {
            let HttpError::Rejected(status) = error.kind else {
                panic!("expected a service refusal")
            };
            assert!(!format!("{error:?}").contains("rust-private"));
            json!([status, error.error_key])
        })
        .collect();
    assert_eq!(json!(failures), reference["failures"]);
    let requests = fixture.requests.lock().unwrap();
    assert_eq!(requests.len(), 22);
    assert_eq!(requests[..11], requests[11..]);
}

#[tokio::test]
async fn hosted_image_rejects_empty_oversize_and_invalid_operations_before_network() {
    let (endpoint, fixture) = server().await;
    let provider = MoleculeImage::new(Some(FIXTURE_KEY), config(&endpoint)).unwrap();
    let image = STANDARD.decode(PNG).unwrap();
    assert_eq!(
        provider
            .transform(&[], &[Operation::Flip])
            .await
            .err()
            .unwrap()
            .kind,
        HttpError::Rejected(400)
    );
    assert_eq!(
        provider.transform(&image, &[]).await.err().unwrap().kind,
        HttpError::Rejected(400)
    );
    assert_eq!(
        provider
            .transform(
                &image,
                &[
                    Operation::Flip,
                    Operation::Flop,
                    Operation::Flip,
                    Operation::Flop,
                    Operation::Flip,
                    Operation::Flop,
                    Operation::Flip
                ]
            )
            .await
            .err()
            .unwrap()
            .kind,
        HttpError::Rejected(413)
    );
    assert_eq!(
        provider
            .transform(
                &image,
                &[Operation::Convert {
                    format: image::Format::Png,
                    quality: Some(101)
                }]
            )
            .await
            .err()
            .unwrap()
            .kind,
        HttpError::Rejected(400)
    );
    assert!(fixture.requests.lock().unwrap().is_empty());
}

struct Fixture {
    requests: Mutex<Vec<(String, Value)>>,
    pdf: Vec<u8>,
}

async fn server() -> (String, Arc<Fixture>) {
    let state = Arc::new(Fixture {
        requests: Mutex::default(),
        pdf: pdf_fixture(),
    });
    let router = Router::new()
        .route("/services/{service}/{action}", post(reply))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}/services", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (origin, state)
}

async fn reply(
    State(state): State<Arc<Fixture>>,
    Path((service, action)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    assert_eq!(headers["authorization"], format!("Bearer {FIXTURE_KEY}"));
    state
        .requests
        .lock()
        .unwrap()
        .push((format!("{service}/{action}"), body.clone()));
    if service == "pdf" && body["html"] == "rust-pdf-budget" {
        return (
            StatusCode::PAYMENT_REQUIRED,
            Json(json!({"errorKey":"broker.error.budgetExceeded","error":"rust-private"})),
        );
    }
    if service == "pdf" && body["html"] == "rust-pdf-unsafe-key" {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({"errorKey":"rust-private"})),
        );
    }
    if service == "screenshots" {
        if body["html"] == "rust-rate-limited" {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                Json(
                    json!({"error":"fixture response","errorKey":"hostedServices.error.rateLimited"}),
                ),
            );
        }
        if body["html"] == "rust-screenshot-unsafe-key" {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({"errorKey":"rust-private"})),
            );
        }
        if body["options"]["format"] == "jpeg" {
            let bytes = STANDARD.decode(JPEG).unwrap().len();
            return (
                StatusCode::OK,
                Json(
                    json!({"data":JPEG,"mimeType":"image/jpeg","width":1,"height":1,"bytes":bytes}),
                ),
            );
        }
        let mut bytes = STANDARD.decode(PNG).unwrap().len();
        if body["html"] == "rust-inconsistent" {
            bytes += 1;
        }
        return (
            StatusCode::OK,
            Json(json!({"data":PNG,"mimeType":"image/png","width":1,"height":1,"bytes":bytes})),
        );
    }
    if service == "image" {
        if body["ops"][0]["size"] == 332 {
            return (
                StatusCode::PAYMENT_REQUIRED,
                Json(json!({"errorKey":"broker.error.budgetExceeded","error":"rust-private"})),
            );
        }
        if body["ops"][0]["size"] == 333 {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({"errorKey":"rust-private"})),
            );
        }
        let bytes = STANDARD.decode(PNG).unwrap().len();
        return (
            StatusCode::OK,
            Json(
                json!({"data":PNG,"mimeType":"image/png","format":"png","width":1,"height":1,"bytes":bytes}),
            ),
        );
    }
    (
        StatusCode::OK,
        Json(
            json!({"data":STANDARD.encode(&state.pdf),"mimeType":"application/pdf","pageCount":1,"bytes":state.pdf.len()}),
        ),
    )
}

fn config(endpoint: &str) -> GatewayConfig {
    GatewayConfig {
        services_url: endpoint.into(),
        timeout: Duration::from_secs(3),
    }
}

fn pdf_fixture() -> Vec<u8> {
    let mut doc = Document::with_version("1.7");
    let pages = doc.new_object_id();
    let page = doc.add_object(dictionary! { "Type" => "Page", "Parent" => pages });
    doc.objects.insert(
        pages,
        Object::Dictionary(dictionary! {
            "Type" => "Pages", "Kids" => vec![Object::Reference(page)], "Count" => 1,
            "MediaBox" => vec![0.into(), 0.into(), 300.into(), 200.into()],
        }),
    );
    let root = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages });
    let info = doc.add_object(dictionary! {
        "Title" => text_string("Rust fixture ∑"), "Author" => text_string("Molecule"),
        "CreationDate" => Object::string_literal("D:20260101010203Z"),
    });
    doc.trailer.set("Root", root);
    doc.trailer.set("Info", info);
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    bytes
}
