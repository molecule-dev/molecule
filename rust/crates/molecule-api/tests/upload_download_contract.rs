use std::io::{self, Cursor};

use axum::body::{Bytes, to_bytes};
use axum::http::{StatusCode, header};
use futures_util::stream;
use http_body_util::BodyExt;
use molecule_api::uploads::{SendUploadOptions, is_inline_upload_type, send_upload};
use tokio_util::io::StreamReader;

#[tokio::test]
async fn upload_downloads_use_the_safe_disposition_and_stream_the_original_bytes() {
    let bytes = b"rust interactive file contents";
    for mime_type in [
        None,
        Some(" Text/HTML; charset=utf-8 "),
        Some("image/svg+xml"),
        Some("application/pdf"),
        Some("audio/bad\r\nheader"),
    ] {
        let response = send_upload(
            Box::pin(Cursor::new(bytes)),
            SendUploadOptions {
                mime_type,
                inline: true,
                ..Default::default()
            },
        );
        let headers = response.headers();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(headers[header::CONTENT_TYPE], "application/octet-stream");
        assert_eq!(headers[header::CONTENT_DISPOSITION], "attachment");
        assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(
            headers[header::CONTENT_SECURITY_POLICY],
            "sandbox; default-src 'none'"
        );
        assert!(!headers.contains_key(header::CONTENT_LENGTH));
        assert_eq!(
            to_bytes(response.into_body(), 1024).await.unwrap(),
            bytes.as_slice()
        );
    }

    for (mime_type, expected) in [
        (" IMAGE/PNG; charset=binary ", "image/png"),
        ("text/plain", "text/plain"),
        ("audio/x-rust+example", "audio/x-rust+example"),
        ("video/mp4", "video/mp4"),
    ] {
        assert!(is_inline_upload_type(mime_type));
        let response = send_upload(
            Box::pin(Cursor::new(bytes)),
            SendUploadOptions {
                mime_type: Some(mime_type),
                inline: true,
                size: Some(bytes.len() as u64),
                ..Default::default()
            },
        );
        assert_eq!(response.headers()[header::CONTENT_TYPE], expected);
        assert_eq!(response.headers()[header::CONTENT_DISPOSITION], "inline");
        assert_eq!(
            response.headers()[header::CONTENT_LENGTH],
            bytes.len().to_string()
        );
    }
}

#[test]
fn upload_download_names_are_bounded_and_encoded_for_both_header_parameters() {
    let disposition = |filename: &str| {
        let response = send_upload(
            Box::pin(Cursor::new(b"")),
            SendUploadOptions {
                filename: Some(filename),
                ..Default::default()
            },
        );
        response.headers()[header::CONTENT_DISPOSITION]
            .to_str()
            .unwrap()
            .to_owned()
    };
    assert_eq!(
        disposition("résumé \"final\".pdf"),
        "attachment; filename=\"r_sum_ _final_.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22.pdf"
    );
    assert_eq!(
        disposition("rust-\r\nnotice%.txt"),
        "attachment; filename=\"rust-__notice_.txt\"; filename*=UTF-8''rust-%0D%0Anotice%25.txt"
    );
    assert_eq!(
        disposition(&format!("a{}", "😀".repeat(400))),
        format!(
            "attachment; filename=\"a{}_\"; filename*=UTF-8''a{}%EF%BF%BD",
            "__".repeat(99),
            "%F0%9F%98%80".repeat(99)
        )
    );
    assert_eq!(disposition(""), "attachment");
}

#[tokio::test]
async fn upload_download_transmits_stream_failures_to_the_response_body() {
    let contents = stream::iter([
        Ok(Bytes::from_static(b"rust-available-prefix")),
        Err(io::Error::other("rust-test transfer interrupted")),
    ]);
    let response = send_upload(Box::pin(StreamReader::new(contents)), Default::default());
    let mut body = response.into_body();
    assert_eq!(
        body.frame().await.unwrap().unwrap().data_ref().unwrap(),
        b"rust-available-prefix".as_slice()
    );
    assert!(body.frame().await.unwrap().is_err());
}
