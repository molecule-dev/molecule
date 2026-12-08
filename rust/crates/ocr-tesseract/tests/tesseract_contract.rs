use std::{path::PathBuf, time::Duration};

use molecule_api::{
    http::HttpError,
    ocr::{Input, OcrProvider, Options},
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
    provider.dispose().await.unwrap();
}

fn input(data: &[u8]) -> Input<'_> {
    Input {
        data,
        mime_type: "image/png",
    }
}
