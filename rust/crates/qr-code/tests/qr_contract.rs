use std::{
    io::Cursor,
    sync::{Arc, Mutex},
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use http::{StatusCode, header};
use molecule_api_qr_code::{
    Correction, Format, Handler, HandlerOptions, Options, Output, PNG_CONTENT_TYPE, QrError,
    SVG_CONTENT_TYPE, Validator, build_matrix, generate, parse_color, render_png, render_svg,
    svg_path,
};
use serde_json::Value;
use sha2::{Digest as _, Sha256};

#[test]
fn qr_matrix_svg_data_url_and_png_preserve_geometry_and_color() {
    let text = "rust-qr-test";
    let matrix = build_matrix(text, Correction::Medium, 2).expect("matrix");
    assert_eq!(matrix.module_count(), 21);
    assert_eq!(matrix.margin(), 2);
    assert!(matrix.is_dark(0, 0));
    assert!(!matrix.is_dark(1, 1));
    assert!(!matrix.is_dark(200, 200));
    assert!(svg_path(&matrix).starts_with("M2 2h7v1h-7z"));
    let options = Options {
        size: 96,
        foreground: "#f80",
        background: "#eef0ff",
        ..Options::default()
    };
    let svg = render_svg(&matrix, &options).expect("SVG");
    assert!(svg.contains("width=\"96\" height=\"96\" viewBox=\"0 0 25 25\""));
    assert!(svg.contains("fill=\"#f80\""));
    assert!(svg.contains("fill=\"#eef0ff\""));
    // Markup and decoded RGB pixels from @molecule/api-qr-code 1.0.4.
    assert_eq!(
        format!("{:x}", Sha256::digest(&svg)),
        "2a5d518335daa592c396a5d8857e9d27affe5a384f45f0e84c377619e3ff5035"
    );
    let data_url_options = Options {
        format: Format::DataUrl,
        ..options
    };
    let Output::DataUrl(url) = generate(text, &data_url_options).expect("data URL") else {
        panic!("data URL output");
    };
    assert_eq!(
        STANDARD
            .decode(
                url.strip_prefix("data:image/svg+xml;base64,")
                    .expect("SVG data URL")
            )
            .expect("base64"),
        svg.as_bytes()
    );

    let png = render_png(
        &matrix,
        &Options {
            format: Format::Png,
            ..data_url_options
        },
    )
    .expect("PNG");
    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
    let mut reader = png::Decoder::new(Cursor::new(png))
        .read_info()
        .expect("valid PNG");
    let mut bytes = vec![0; reader.output_buffer_size().expect("decoded size")];
    let info = reader.next_frame(&mut bytes).expect("decoded pixels");
    assert_eq!((info.width, info.height), (96, 96));
    assert_eq!(
        format!("{:x}", Sha256::digest(&bytes[..info.buffer_size()])),
        "bb3549a976a69ef5fe6ac5914838d2818b38b500dbc4ab4b478a920815807782"
    );
    assert_eq!(&bytes[0..3], &[238, 240, 255]);
    let top_left = (16 * 96 + 16) * 3;
    assert_eq!(&bytes[top_left..top_left + 3], &[255, 136, 0]);

    assert_eq!(parse_color(" abc "), Ok([170, 187, 204]));
    assert_eq!(parse_color("#010203"), Ok([1, 2, 3]));
    assert_eq!(parse_color("rebeccapurple"), Err(QrError::InvalidColor));
    assert!(matches!(
        build_matrix("", Correction::Medium, 2),
        Err(QrError::MissingValue)
    ));
    assert!(matches!(
        build_matrix(&"x".repeat(4000), Correction::Low, 2),
        Err(QrError::DataTooLong)
    ));
    assert!(matches!(
        build_matrix("rust-qr", Correction::High, 100_000),
        Err(QrError::InvalidMargin)
    ));
    assert!(build_matrix("Molecule Rust 🦀", Correction::High, 2).is_ok());
    assert_eq!(
        render_svg(
            &matrix,
            &Options {
                foreground: "url(https://example.org)",
                ..Options::default()
            }
        ),
        Err(QrError::InvalidColor)
    );
    assert_eq!(
        render_png(
            &matrix,
            &Options {
                size: 0,
                ..Options::default()
            }
        ),
        Err(QrError::InvalidSize)
    );
}

#[test]
fn rendered_qr_codes_round_trip_ascii_and_utf8_with_an_independent_decoder() {
    let options = Options {
        size: 256,
        format: Format::Png,
        margin: 4,
        ..Options::default()
    };
    for value in ["https://example.org/rust-qr", "Rust café 🦀"] {
        let Output::Png(bytes) = generate(value, &options).expect("rendered QR") else {
            panic!("expected PNG bytes");
        };
        let pixels = image::load_from_memory(&bytes)
            .expect("read PNG")
            .to_luma8();
        let mut prepared = rqrr::PreparedImage::prepare(pixels);
        let grids = prepared.detect_grids();
        assert_eq!(grids.len(), 1);
        let (_, decoded) = grids[0].decode().expect("decode the symbol");
        assert_eq!(decoded, value);
    }
}

#[test]
fn ascii_qr_modules_match_the_pinned_browser_encoder_at_every_correction_level() {
    let long_value = "rust-v7-".repeat(34);
    // SHA-256 of the row-major 0/1 modules from qrcode-generator 2.0.4.
    let cases = [
        (
            "rust-client-compatibility",
            Correction::Low,
            25,
            "35e34b9322e2d651fefd72adb46bc226beffcf4d28bd3b7580bd58d2d87f2cd4",
        ),
        (
            "https://example.test/rust-scaffold?mode=standalone",
            Correction::Medium,
            33,
            "03700c10d9be2004574d54e397e9a21b58103b70030898b186f6f1ae9edf8a34",
        ),
        (
            "RUST-BOOKING-0123456789",
            Correction::Quartile,
            29,
            "2b818c8486a48f84d8f7c84e4fb849ae0036e9e8ef420b36f40a0e725ad33a18",
        ),
        (
            long_value.as_str(),
            Correction::High,
            85,
            "d9ad8ee45230161e5dd41de5170f9596522449121bbc3ad1e057543072b43b67",
        ),
    ];
    for (value, correction, width, expected) in cases {
        let matrix = build_matrix(value, correction, 2).unwrap();
        assert_eq!(matrix.module_count(), width);
        let mut digest = Sha256::new();
        for row in 0..width {
            for column in 0..width {
                digest.update([u8::from(matrix.is_dark(row, column))]);
            }
        }
        assert_eq!(
            format!("{:x}", digest.finalize()),
            expected,
            "{correction:?}"
        );
    }
}

struct Check(Arc<Mutex<Vec<String>>>);

#[async_trait::async_trait]
impl Validator for Check {
    async fn validate(&self, value: &str) -> Result<(), String> {
        self.0
            .lock()
            .expect("recorded values")
            .push(value.to_owned());
        if value == "rust-denied" {
            Err("fixture rejected".to_owned())
        } else {
            Ok(())
        }
    }
}

#[tokio::test]
async fn qr_handler_validates_route_values_and_keeps_response_formats_and_bounds() {
    let denials = Arc::new(Mutex::new(Vec::new()));
    let handler = Handler::new(HandlerOptions {
        validator: Some(Arc::new(Check(denials.clone()))),
        ..HandlerOptions::default()
    });
    let missing = handler.handle(None, &[]).await;
    assert_eq!(missing.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        serde_json::from_slice::<Value>(missing.body()).expect("error")["error"],
        "Missing path parameter `:value`."
    );
    let svg = handler
        .handle(
            Some("rust%2Ffixture%3D1"),
            &[
                ("format", "svg"),
                ("format", "png"),
                ("size", "0x48"),
                ("margin", "  "),
                ("errorCorrection", "H"),
                ("fgColor", "navy"),
            ],
        )
        .await;
    assert_eq!(svg.status(), StatusCode::OK);
    assert_eq!(svg.headers()[header::CONTENT_TYPE], SVG_CONTENT_TYPE);
    assert_eq!(
        format!("{:x}", Sha256::digest(svg.body())),
        "63ccfc897b1eeacb70cf2d9502ad03eff922cfcd0f34003cc5be9bb8eeb705ba"
    );
    assert!(
        std::str::from_utf8(svg.body())
            .expect("SVG")
            .contains("width=\"72\"")
    );
    let png = handler.handle(Some("rust-%XX-%2F"), &[]).await;
    assert_eq!(png.status(), StatusCode::OK);
    assert_eq!(png.headers()[header::CONTENT_TYPE], PNG_CONTENT_TYPE);
    assert_eq!(
        png.headers()[header::CONTENT_LENGTH],
        png.body().len().to_string()
    );
    assert_eq!(
        &*denials.lock().expect("captured paths"),
        &["rust/fixture=1", "rust-%XX-%2F"]
    );
    let data_url = handler
        .handle(Some("rust-test"), &[("format", "dataUrl")])
        .await;
    assert_eq!(
        data_url.headers()[header::CONTENT_TYPE],
        "text/plain; charset=utf-8"
    );
    assert!(data_url.body().starts_with(b"data:image/svg+xml;base64,"));
    assert_eq!(
        format!("{:x}", Sha256::digest(data_url.body())),
        "e3289b76256cd26f24ecffbc15444a1e6e0749cdb202fe44aa99e1c757f305b4"
    );
    let fractional = handler
        .handle(
            Some("rust-test"),
            &[("format", "svg"), ("size", "72.5"), ("margin", "1.5")],
        )
        .await;
    assert_eq!(fractional.status(), StatusCode::OK);
    assert_eq!(
        format!("{:x}", Sha256::digest(fractional.body())),
        "290a30c75087996745412a545308dd336cd6444973a1a8806a9174a755aacc58"
    );
    let scientific_size = handler
        .handle(
            Some("rust-test"),
            &[("format", "svg"), ("size", "7.2e1"), ("margin", "0e0")],
        )
        .await;
    assert_eq!(scientific_size.status(), StatusCode::OK);
    assert!(
        std::str::from_utf8(scientific_size.body())
            .unwrap()
            .contains("width=\"72\"")
    );
    let forged = handler
        .handle(Some("rust-denied"), &[("format", "svg")])
        .await;
    assert_eq!(forged.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        serde_json::from_slice::<Value>(forged.body()).expect("error")["error"],
        "fixture rejected"
    );
    for query in [
        [("format", "gif")],
        [("size", "1025")],
        [("size", "0")],
        [("size", "Infinity")],
        [("size", "0.5")],
        [("margin", "-1")],
        [("margin", "NaN")],
        [("errorCorrection", "X")],
    ] {
        assert_eq!(
            handler.handle(Some("rust-test"), &query).await.status(),
            StatusCode::BAD_REQUEST
        );
    }
}

#[tokio::test]
async fn qr_router_serves_nested_routes_defaults_legacy_encoding_and_validation() {
    use axum::{
        Router,
        body::{Body, to_bytes},
        http::Request,
    };
    use molecule_api_qr_code::{Encoding, generate_with_encoding, router};
    use tower::ServiceExt;

    let seen = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new().nest(
        "/api",
        router(HandlerOptions {
            default_format: Format::Svg,
            default_size: 333,
            max_size: 400,
            validator: Some(Arc::new(Check(seen.clone()))),
        }),
    );

    // Both `/api/qr` and `/api/qr/` answer 400 missing path parameter.
    for path in ["/api/qr", "/api/qr/"] {
        let reply = app
            .clone()
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(reply.status(), StatusCode::BAD_REQUEST, "{path}");
        let body = to_bytes(reply.into_body(), 4096).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap()["error"],
            "Missing path parameter `:value`."
        );
    }

    // Default format + default size + URL-encoded value with `:` and `/`.
    let default_svg = app
        .clone()
        .oneshot(
            Request::get("/api/qr/https%3A%2F%2Fexample.com%2Fx%3Fy%3D1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(default_svg.status(), StatusCode::OK);
    assert_eq!(
        default_svg.headers()[header::CONTENT_TYPE],
        SVG_CONTENT_TYPE
    );
    let svg_body = to_bytes(default_svg.into_body(), 64 * 1024).await.unwrap();
    let svg_text = std::str::from_utf8(&svg_body).unwrap();
    assert!(svg_text.starts_with("<svg"));
    assert!(svg_text.contains("width=\"333\""));

    // Custom PNG query + rgba SVG fill + maxSize boundary error message.
    let png_reply = app
        .clone()
        .oneshot(
            Request::get(
                "/api/qr/ticket-42?format=png&size=128&fgColor=%23ff0000&bgColor=%230000ff",
            )
            .body(Body::empty())
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(png_reply.status(), StatusCode::OK);
    assert_eq!(png_reply.headers()[header::CONTENT_TYPE], PNG_CONTENT_TYPE);
    let content_length: usize = png_reply.headers()[header::CONTENT_LENGTH]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    let png_body = to_bytes(png_reply.into_body(), 128 * 1024).await.unwrap();
    assert_eq!(png_body.len(), content_length);
    assert_eq!(&png_body[..8], b"\x89PNG\r\n\x1a\n");

    let rgba_svg = app
        .clone()
        .oneshot(
            Request::get("/api/qr/color-test?format=svg&fgColor=rgba(0%2C0%2C0%2C0.75)")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rgba_svg.status(), StatusCode::OK);
    let rgba_body = to_bytes(rgba_svg.into_body(), 64 * 1024).await.unwrap();
    assert!(
        std::str::from_utf8(&rgba_body)
            .unwrap()
            .contains("fill=\"rgba(0,0,0,0.75)\"")
    );

    let too_big = app
        .clone()
        .oneshot(
            Request::get("/api/qr/ticket-42?size=401")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(too_big.status(), StatusCode::BAD_REQUEST);
    let err_body = to_bytes(too_big.into_body(), 4096).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&err_body).unwrap()["error"],
        "size must be ≤ 400"
    );

    // Validator runs before query parsing.
    let denied = app
        .oneshot(
            Request::get("/api/qr/rust-denied?format=invalid")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::BAD_REQUEST);
    let denied_body = to_bytes(denied.into_body(), 4096).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&denied_body).unwrap()["error"],
        "fixture rejected"
    );

    // LegacyByteMode produces deterministic output for non-ASCII input without error.
    let legacy = generate_with_encoding(
        "café",
        &Options {
            format: Format::Svg,
            ..Options::default()
        },
        Encoding::LegacyByteMode,
    )
    .unwrap();
    assert!(matches!(legacy, Output::Svg(ref s) if s.starts_with("<svg")));
}
