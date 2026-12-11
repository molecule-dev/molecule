use std::{io::Cursor, process::Command, sync::Arc};

use async_trait::async_trait;
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::OriginalUri,
    http::{Request, header},
};
use molecule_api_qr_code::{
    Correction, Encoding, Format, HandlerOptions, Options, Validator, build_matrix_with_encoding,
    render_png, render_svg, router,
};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use tower::ServiceExt;

#[tokio::test]
#[ignore = "requires the pinned published JavaScript provider"]
async fn legacy_byte_mode_matches_published_qr_modules_svgs_pixels_and_route() {
    let module = std::env::var_os("MOLECULE_TEST_QR_CODE_JS_MODULE")
        .expect("set the fixture's published QR package entry point");
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("MOLECULE_TEST_QR_CODE_JS_MODULE", module)
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/published_encoding_reference.mjs"
        ))
        .output()
        .expect("published QR comparison launches");
    assert!(output.status.success(), "published QR fixture failed");
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    let entries = reference["entries"].as_array().unwrap();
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
            *entry,
            json!({
                "value":value, "errorCorrection":level, "modules":digest(&modules), "svg":digest(svg.as_bytes()),
                "png":digest(&pixels[..frame.buffer_size()]), "routeSize":route_size, "routeMargin":route_margin,
                "response": {"status":status, "contentType":content_type, "digest":digest(&body)},
            })
        );
    }
    compare_configured_routes(&reference["routes"]).await;
}

struct RouteValidator;

#[async_trait]
impl Validator for RouteValidator {
    async fn validate(&self, value: &str) -> Result<(), String> {
        if value.starts_with("rust-allowed/") {
            Ok(())
        } else {
            Err("rust-validator-rejection".to_owned())
        }
    }
}

async fn compare_configured_routes(expected: &Value) {
    let app = Router::new().nest(
        "/api",
        router(HandlerOptions {
            default_format: Format::Svg,
            default_size: 75,
            max_size: 96,
            validator: Some(Arc::new(RouteValidator)),
        }),
    );
    let paths = [
        "/api/qr/rust-allowed%2Fprofile",
        "/api/qr/rust-allowed%2Fprofile?format=png&size=83&fgColor=%EF%BB%BF468&bgColor=fed",
        "/api/qr/rust-allowed%2Fprofile?format=svg&fgColor=+rgba(0%2C0%2C0%2C0.75)+",
        "/api/qr/rust-denied?format=unknown",
        "/api/qr/rust-allowed%2Fprofile?format=unknown",
        "/api/qr/rust-allowed%2Fprofile?size=97",
        "/api/qr/rust-allowed%2Fprofile?size=0",
        "/api/qr/rust-allowed%2Fprofile?margin=-1",
        "/api/qr/rust-allowed%2Fprofile?errorCorrection=R",
        "/api/qr",
    ];
    let mut actual = Vec::new();
    for path in paths {
        let reply = app
            .clone()
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = reply.status().as_u16();
        let content_type = reply.headers()[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .to_owned();
        let content_length = reply.headers().get(header::CONTENT_LENGTH).cloned();
        let body = to_bytes(reply.into_body(), 128 * 1024).await.unwrap();
        let mut result = json!({"status": status, "contentType": content_type});
        if status == 400 {
            result["json"] = serde_json::from_slice(&body).unwrap();
        } else if content_type == "image/png" {
            assert_eq!(
                content_length
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .parse::<usize>()
                    .unwrap(),
                body.len(),
            );
            let mut reader = png::Decoder::new(Cursor::new(body)).read_info().unwrap();
            let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
            let frame = reader.next_frame(&mut pixels).unwrap();
            result["png"] = json!(digest(&pixels[..frame.buffer_size()]));
        } else {
            result["digest"] = json!(digest(&body));
        }
        actual.push(result);
    }
    assert_eq!(json!(actual), *expected);
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
