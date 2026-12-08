use std::{path::PathBuf, time::Duration};

use molecule_api::{
    http::HttpError,
    screenshots::{Format, Options, ScreenshotProvider, Source},
};
use molecule_api_render_hosted::chromium_screenshot::ChromiumScreenshot;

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
