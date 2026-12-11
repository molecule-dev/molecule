use std::{
    io::{Cursor, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{Router, body::Bytes, response::IntoResponse, routing::get};
use flate2::{Compression, write::GzEncoder};
use http::StatusCode;
use image::{GrayImage, ImageFormat, Luma};
use molecule_api::{
    http::HttpError,
    ocr::{Input, OcrProvider, OcrResult, Options},
};
use molecule_api_ocr_tesseract::{Config, Tesseract, TrainedDataOptions};
use url::Url;

const IMAGE: &[u8] = include_bytes!("../../aws-services/tests/fixtures/rust-ocr.png");

#[tokio::test]
async fn tesseract_rejects_language_paths_and_invalid_images_before_starting() {
    let config = Config {
        binary: PathBuf::from("/rust-fixture-absent/tesseract"),
        ..Config::default()
    };
    let provider = Tesseract::new(config).unwrap();
    assert!(matches!(
        provider
            .recognize(
                input(IMAGE),
                &Options {
                    language: Some("../rust-eng".into())
                }
            )
            .await,
        Err(HttpError::InvalidRequest),
    ));
    assert!(matches!(
        provider
            .recognize(input(b"rust-not-an-image"), &Options::default())
            .await,
        Err(HttpError::InvalidRequest),
    ));
    assert!(matches!(
        provider.recognize(input(IMAGE), &Options::default()).await,
        Err(HttpError::InvalidConfiguration),
    ));
    assert!(matches!(
        Tesseract::new(Config {
            timeout: Duration::ZERO,
            ..Config::default()
        }),
        Err(HttpError::InvalidConfiguration),
    ));
}

#[tokio::test]
#[ignore = "requires native Tesseract and English traineddata"]
async fn tesseract_recognizes_a_real_local_png() {
    let provider = Tesseract::new(Config::default()).unwrap();
    let result = provider
        .recognize(input(IMAGE), &Options::default())
        .await
        .unwrap();
    assert_eq!(result.text.trim(), "RUST OCR FIXTURE");
    assert_eq!(result.pages.len(), 1);
    assert_eq!(result.pages[0].page_number, 1);
    assert_eq!(result.pages[0].text, result.text);
    assert!((0.8..=1.0).contains(&result.pages[0].confidence.unwrap()));
    let mut blank = Cursor::new(Vec::new());
    GrayImage::from_pixel(64, 32, Luma([255]))
        .write_to(&mut blank, ImageFormat::Png)
        .unwrap();
    let blank = provider
        .recognize(input(blank.get_ref()), &Options::default())
        .await
        .unwrap();
    assert!(blank.text.is_empty());
    assert_eq!(blank.pages[0].confidence, Some(0.0));
    provider.dispose().await.unwrap();
}

#[tokio::test]
#[ignore = "requires native Tesseract, local traineddata, and the exact published WASM provider"]
async fn tesseract_matches_published_wasm_for_the_shared_png_and_restarts() {
    let module = std::env::var_os("MOLECULE_TEST_TESSERACT_JS_MODULE")
        .expect("set MOLECULE_TEST_TESSERACT_JS_MODULE to the pinned package");
    let traineddata = PathBuf::from(
        std::env::var_os("MOLECULE_TEST_TESSERACT_DATA")
            .expect("set MOLECULE_TEST_TESSERACT_DATA to the installed traineddata directory"),
    );
    let tests = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let result = Command::new("node")
        .arg(tests.join("tesseract-reference.mjs"))
        .arg(module)
        .arg(&traineddata)
        .arg(tests.join("../../aws-services/tests/fixtures/rust-ocr.png"))
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "published Tesseract fixture failed"
    );
    let reference: OcrResult = serde_json::from_slice(&result.stdout).unwrap();
    let provider = Tesseract::new(Config {
        traineddata: Some(traineddata),
        ..Config::default()
    })
    .unwrap();
    let native = provider
        .recognize(input(IMAGE), &Options::default())
        .await
        .unwrap();
    provider.dispose().await.unwrap();
    let restarted = provider
        .recognize(
            input(IMAGE),
            &Options {
                language: Some("eng".into()),
            },
        )
        .await
        .unwrap();
    assert_eq!(native, restarted);
    compare_output(&native, &reference);
}

#[tokio::test]
#[ignore = "requires native Tesseract and the installed English traineddata and published WASM package"]
async fn tesseract_downloads_gzip_and_plain_models_and_reuses_the_cache() {
    let data = PathBuf::from(std::env::var_os("MOLECULE_TEST_TESSERACT_DATA").unwrap());
    let plain = Bytes::from(std::fs::read(data.join("eng.traineddata")).unwrap());
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(&plain).unwrap();
    let gzip = Bytes::from(encoder.finish().unwrap());
    let local_source = tempfile::Builder::new()
        .prefix("rust-tessdata-source-")
        .tempdir()
        .unwrap();
    std::fs::write(local_source.path().join("eng.traineddata.gz"), &gzip).unwrap();
    let gzip_requests = Arc::new(AtomicUsize::new(0));
    let plain_requests = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/gzip/eng.traineddata.gz",
            get({
                let requests = Arc::clone(&gzip_requests);
                move || {
                    let first = requests.fetch_add(1, Ordering::SeqCst) == 0;
                    let body = gzip.clone();
                    async move {
                        if first {
                            StatusCode::SERVICE_UNAVAILABLE.into_response()
                        } else {
                            body.into_response()
                        }
                    }
                }
            }),
        )
        .route(
            "/plain/eng.traineddata",
            get({
                let requests = Arc::clone(&plain_requests);
                move || {
                    requests.fetch_add(1, Ordering::SeqCst);
                    let body = plain.clone();
                    async move { body }
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let cache = tempfile::Builder::new()
        .prefix("rust-tessdata-cache-")
        .tempdir()
        .unwrap();
    let compressed_url = Url::parse(&format!("{base}/gzip")).unwrap();
    let provider_from_cache = || {
        Tesseract::new(Config::default())
            .unwrap()
            .with_traineddata_source(TrainedDataOptions {
                cache_path: Some(cache.path().to_owned()),
                ..TrainedDataOptions::new(compressed_url.clone())
            })
            .unwrap()
    };
    let provider = provider_from_cache();
    let options = Options::default();
    assert_eq!(gzip_requests.load(Ordering::SeqCst), 0);
    assert_eq!(
        provider
            .recognize(input(IMAGE), &options)
            .await
            .unwrap_err(),
        HttpError::Rejected(503)
    );
    assert!(!cache.path().join("eng.traineddata").exists());
    let (native, concurrent) = tokio::join!(
        provider.recognize(input(IMAGE), &options),
        provider.recognize(input(IMAGE), &options)
    );
    let native = native.unwrap();
    assert_eq!(native, concurrent.unwrap());
    assert_eq!(gzip_requests.load(Ordering::SeqCst), 2);

    let plain_url = Url::parse(&format!("{base}/plain")).unwrap();
    let uncompressed = Tesseract::new(Config::default())
        .unwrap()
        .with_traineddata_source(TrainedDataOptions {
            gzip: false,
            ..TrainedDataOptions::new(plain_url.clone())
        })
        .unwrap();
    assert_eq!(
        native,
        uncompressed
            .recognize(input(IMAGE), &options)
            .await
            .unwrap()
    );
    assert_eq!(plain_requests.load(Ordering::SeqCst), 1);
    let published_gzip_url = compressed_url.clone();
    let published = tokio::task::spawn_blocking(move || {
        let module = std::env::var_os("MOLECULE_TEST_TESSERACT_JS_MODULE").unwrap();
        let tests = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
        [(published_gzip_url, "gzip"), (plain_url, "plain")].map(|(source, compression)| {
            let output = Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .arg(tests.join("tesseract-reference.mjs"))
                .arg(&module)
                .arg(source.as_str())
                .arg(tests.join("../../aws-services/tests/fixtures/rust-ocr.png"))
                .arg(compression)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "published Tesseract mirror fixture failed"
            );
            serde_json::from_slice::<OcrResult>(&output.stdout).unwrap()
        })
    })
    .await
    .unwrap();
    for reference in published {
        compare_output(&native, &reference);
    }
    assert_eq!(gzip_requests.load(Ordering::SeqCst), 3);
    assert_eq!(plain_requests.load(Ordering::SeqCst), 2);
    server.abort();
    let reused = provider_from_cache()
        .recognize(input(IMAGE), &options)
        .await
        .unwrap();
    assert_eq!(native, reused);
    let offline = Tesseract::new(Config::default())
        .unwrap()
        .with_traineddata_source(TrainedDataOptions::new(
            Url::from_directory_path(local_source.path()).unwrap(),
        ))
        .unwrap();
    assert_eq!(
        native,
        offline.recognize(input(IMAGE), &options).await.unwrap()
    );
}

fn compare_output(native: &OcrResult, reference: &OcrResult) {
    assert_eq!(native.text, reference.text);
    assert_eq!(native.pages.len(), reference.pages.len());
    assert_eq!(native.pages[0].page_number, reference.pages[0].page_number);
    assert_eq!(native.pages[0].text, reference.pages[0].text);
    let native = native.pages[0].confidence.unwrap();
    let reference = reference.pages[0].confidence.unwrap();
    // OS versions of the native engine can vary by a few confidence points.
    assert!(
        (native - reference).abs() <= 0.03,
        "{native} versus {reference}"
    );
}

fn input(data: &[u8]) -> Input<'_> {
    Input {
        data,
        mime_type: "image/png",
    }
}
