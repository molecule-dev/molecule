use std::{io::Cursor, process::Command};

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::OriginalUri,
    http::{Request, header},
};
use molecule_api_qr_code::{
    Correction, Encoding, HandlerOptions, Options, build_matrix_with_encoding, render_png,
    render_svg, router,
};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use tower::ServiceExt;

#[tokio::test]
#[ignore = "requires the pinned published JavaScript provider"]
async fn legacy_byte_mode_matches_published_qr_modules_svgs_pixels_and_route() {
    let output = Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/published_encoding_reference.mjs"
        ))
        .output()
        .expect("published QR comparison launches");
    assert!(output.status.success(), "published QR fixture failed");
    let entries: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(entries.len(), 6);
    let app = Router::new().nest("/api", router(HandlerOptions::default()));
    for entry in entries {
        let value = entry["value"].as_str().unwrap();
        let level = entry["errorCorrection"].as_str().unwrap();
        let correction = match level {
            "L" => Correction::Low,
            "M" => Correction::Medium,
            "Q" => Correction::Quartile,
            "H" => Correction::High,
            _ => panic!("invalid fixture correction"),
        };
        let options = Options {
            correction,
            margin: 3,
            size: 97,
            foreground: "#468",
            background: "#ffeedd",
            ..Options::default()
        };
        let matrix =
            build_matrix_with_encoding(value, correction, options.margin, Encoding::LegacyByteMode)
                .unwrap();
        let mut modules = Vec::new();
        for row in 0..matrix.module_count() {
            for column in 0..matrix.module_count() {
                modules.push(u8::from(matrix.is_dark(row, column)));
            }
        }
        let svg = render_svg(&matrix, &options).unwrap();
        let png = render_png(&matrix, &options).unwrap();
        let mut png_reader = png::Decoder::new(Cursor::new(png)).read_info().unwrap();
        let mut pixels = vec![0; png_reader.output_buffer_size().unwrap()];
        let frame = png_reader.next_frame(&mut pixels).unwrap();
        let encoded = utf8_percent_encode(value, NON_ALPHANUMERIC).to_string();
        let route_size = entry["routeSize"].as_str().unwrap();
        let route_margin = entry["routeMargin"].as_str().unwrap();
        let query: String = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs([
                ("errorCorrection", level),
                ("margin", route_margin),
                ("size", route_size),
                ("fgColor", options.foreground),
                ("bgColor", options.background),
                ("format", "dataUrl"),
                ("format", "png"),
            ])
            .finish();
        let reply = app
            .clone()
            .oneshot(
                Request::get(format!("/api/qr/{encoded}?{query}"))
                    .extension(OriginalUri(
                        format!("/api/qr/{encoded}/?{query}").parse().unwrap(),
                    ))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = reply.status().as_u16();
        let content_type = reply.headers()[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .to_owned();
        let body = to_bytes(reply.into_body(), 128 * 1024).await.unwrap();
        assert_eq!(
            entry,
            json!({
                "value":value, "errorCorrection":level, "modules":digest(&modules), "svg":digest(svg.as_bytes()),
                "png":digest(&pixels[..frame.buffer_size()]), "routeSize":route_size, "routeMargin":route_margin,
                "response": {"status":status, "contentType":content_type, "digest":digest(&body)},
            })
        );
    }
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
