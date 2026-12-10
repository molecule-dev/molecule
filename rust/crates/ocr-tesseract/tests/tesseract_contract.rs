use std::{
    io::Cursor,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

use image::{GrayImage, ImageFormat, Luma};
use molecule_api::{
    http::HttpError,
    ocr::{Input, OcrProvider, OcrResult, Options},
};
use molecule_api_ocr_tesseract::{Config, Tesseract};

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
