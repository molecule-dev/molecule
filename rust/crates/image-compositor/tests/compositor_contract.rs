use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

use image::Rgba;
use molecule_api::bond::Registry;
use molecule_api_image_compositor::{
    BlendMode, Document, Error, Format, NativeRasterCodec, Options, RASTER, RasterCodec, Resize,
    blend_channel, clamp, compose_pixel, composite_image, composite_rgba, composite_with_bonds,
    lerp_rgba, parse_css_color,
};
use serde_json::{Value, json};

#[test]
#[ignore = "requires the pinned published image compositor"]
fn rgba_composites_match_the_published_pixel_output() {
    let mut documents = vec![
        json!({"width":3,"height":2,"layers":[
            {"kind":"fill","color":"#ef0401","position":{"x":0.49999999999999994,"y":-0.5,"width":2,"height":2}}
        ]}),
        json!({"width":3,"height":2,"layers":[
            {"kind":"gradient","position":{"x":0,"y":0,"width":3,"height":2},
             "gradient":{"type":"radial","cx":0,"cy":0,"r":0,
                 "stops":[{"offset":1,"color":"#ff0000"},{"offset":0,"color":"#000000"},{"offset":1,"color":"#0000ff"}]}}
        ]}),
        json!({"width":3,"height":2,"layers":[
            {"kind":"gradient","position":{"x":0,"y":0,"width":3,"height":2},
             "gradient":{"type":"linear","x0":0,"y0":0,"x1":1,"y1":0,
                 "stops":[{"offset":-0.2,"color":"#0000ff"},{"offset":-0.4,"color":"#ff0000"},{"offset":1,"color":"white"}]}}
        ]}),
    ];
    for mode in ["normal", "multiply", "screen", "overlay"] {
        documents.push(json!({"width":4,"height":3,"background":"#46382a99","layers":[
            {"kind":"fill","color":"rgba(100% 25% 40% / 40%)","opacity":0.63,"blendMode":mode,
             "position":{"x":-1,"y":-0.5,"width":4,"height":2},
             "mask":{"width":2,"height":3,"data":[255,67,1,140,191,0]}},
            {"kind":"gradient","position":{"x":1,"y":0,"width":5,"height":3},
             "opacity":0.67,"blendMode":mode,"gradient":{"type":"linear","x0":0.15,"y0":0.2,"x1":0.85,"y1":0.9,
                 "stops":[{"offset":0,"color":"#190f3059"},{"offset":0.67,"color":"#02c4fbe1"},{"offset":1,"color":"transparent"}]}}
        ]}));
    }

    let reference = published_compositor("pixels", &json!(&documents));
    assert_eq!(reference.len(), documents.len());
    for (index, (input, expected)) in documents.into_iter().zip(reference).enumerate() {
        let doc: Document = serde_json::from_value(input).unwrap();
        let image = composite_rgba(&doc, &NativeRasterCodec).unwrap();
        let actual = json!({"width":image.width(),"height":image.height(),"bytes":image.as_raw()});
        assert_eq!(actual, expected, "compositor fixture {index}");
    }
}

fn published_compositor(mode: &str, payload: &Value) -> Vec<Value> {
    let fixture = std::env::var_os("MOLECULE_TEST_COMPOSITOR_PACKAGE_DIR").unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/compositor-reference.mjs");
    let mut process = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(script)
        .arg(fixture)
        .arg(mode)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    process
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(payload).unwrap())
        .unwrap();
    let output = process.wait_with_output().unwrap();
    assert!(output.status.success());
    serde_json::from_slice(&output.stdout).unwrap()
}

#[tokio::test]
#[ignore = "requires the pinned published image compositor"]
async fn compositor_http_parsing_and_attachments_match_the_published_handler() {
    use std::sync::Arc;

    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use molecule_api_image_compositor::{RASTER, http::CompositeRoute};
    use tower::ServiceExt;

    let inputs = [
        "[]",
        r#"{"doc":[]}"#,
        r##"{"document":{"width":2.0,"height":1e0,"layers":[{"kind":"fill","color":"#bca","position":{"x":0,"y":0,"width":1.5,"height":1.0}}]},"options":{"quality":90.0,"format":"webp"}}"##,
        r##"{"doc":{"width":1,"height":1,"layers":[{"kind":"fill","color":"#bca","opacity":null,"position":{"x":0,"y":0}}]}}"##,
        r##"{"doc":{"width":1,"height":1,"layers":[{"kind":"fill","color":"#bca","position":{"x":0,"y":0,"width":null}}]}}"##,
        r#"{"doc":{"width":1,"height":1,"layers":[]},"options":{"quality":null}}"#,
        r#"{"doc":{"width":1,"height":1,"layers":[]},"options":{"resize":null}}"#,
        r#"{"doc":{"width":1,"height":1,"layers":[]},"options":{"resize":{"width":null}}}"#,
        r#"{"doc":{"width":1,"height":1,"layers":[]},"options":{"format":"gif"}}"#,
    ];
    let reference = published_compositor("http", &json!(inputs));
    assert_eq!(reference.len(), inputs.len());
    let bonds = Arc::new(Registry::default());
    bonds.bond(RASTER, Arc::new(RawResponseCodec));
    let router = CompositeRoute::new(bonds)
        .with_filename("rust-composite")
        .unwrap()
        .router();
    for (index, (body, expected)) in inputs.into_iter().zip(reference).enumerate() {
        let response = router
            .clone()
            .oneshot(
                Request::post("/image/composite")
                    .header("content-type", "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let header = |name| {
            response
                .headers()
                .get(name)
                .map(|value| value.to_str().unwrap().to_owned())
        };
        let content_type = header("content-type");
        let disposition = header("content-disposition");
        let length = header("content-length");
        let bytes = to_bytes(response.into_body(), 1024).await.unwrap();
        let actual = if status.is_success() {
            json!({"status":status.as_u16(), "contentType":content_type,
                "disposition":disposition, "length":length, "bytes":bytes.as_ref()})
        } else {
            json!({"status":status.as_u16(), "contentType":content_type,
                "body":serde_json::from_slice::<Value>(&bytes).unwrap()})
        };
        assert_eq!(actual, expected, "compositor HTTP fixture {index}");
    }
}

struct RawResponseCodec;

impl RasterCodec for RawResponseCodec {
    fn decode(&self, _input: &[u8]) -> Result<image::RgbaImage, Error> {
        Err(Error::InvalidImage)
    }

    fn encode(
        &self,
        image: &image::RgbaImage,
        _format: Format,
        _quality: Option<u8>,
    ) -> Result<Vec<u8>, Error> {
        Ok(image.as_raw().clone())
    }
}

#[test]
fn compositor_preserves_gradient_blending_nearest_masks_and_negative_clipping() {
    let doc: Document = serde_json::from_value(json!({
        "width":4,"height":2,"background":"#000",
        "layers":[
            {"kind":"gradient","position":{"x":0,"y":0,"width":4,"height":2},
                "gradient":{"type":"linear","x0":0,"y0":0,"x1":1,"y1":0,
                    "stops":[{"offset":1,"color":"#fff"},{"offset":0,"color":"black"}]}},
            {"kind":"fill","position":{"x":-1,"y":0,"width":4,"height":2},
                "color":"rgb(100% 0% 0%)","opacity":0.5,"blendMode":"screen",
                "mask":{"width":2,"height":1,"data":[255,0]}}
        ]
    }))
    .unwrap();
    let raster = composite_rgba(&doc, &NativeRasterCodec).unwrap();
    assert_eq!(
        raster.pixels().take(4).copied().collect::<Vec<_>>(),
        [
            [128, 0, 0, 255],
            [64, 64, 64, 255],
            [128, 128, 128, 255],
            [191, 191, 191, 255]
        ]
        .map(Rgba),
    );
    assert_eq!(parse_css_color("#AbC8"), Some([170, 187, 204, 136]));
    assert_eq!(
        parse_css_color("rgba(50%, 0, 255, 25%)"),
        Some([128, 0, 255, 64])
    );
    assert_eq!(parse_css_color("rgb(0,1,no)"), None);
    assert_eq!(blend_channel(BlendMode::Multiply, 128, 64), 32);
    assert_eq!(blend_channel(BlendMode::Overlay, 128, 200), 200);
}

#[test]
fn compositor_flattens_real_image_layers_and_encodes_png_jpeg_and_webp() {
    let input = image::RgbaImage::from_pixel(2, 2, Rgba([221, 42, 22, 255]));
    let png = NativeRasterCodec.encode(&input, Format::Png, None).unwrap();
    let doc: Document = serde_json::from_value(json!({
        "width":4,"height":2,"layers":[
            {"kind":"image","position":{"x":1,"y":0},"src":png},
            {"kind":"gradient","position":{"x":2,"y":0,"width":2,"height":2},
                "gradient":{"type":"radial","cx":0,"cy":0,"r":1,
                    "stops":[{"offset":0,"color":"#ff0000"},{"offset":1,"color":"transparent"}]}}
        ]
    }))
    .unwrap();
    let flat = composite_rgba(&doc, &NativeRasterCodec).unwrap();
    assert_eq!(flat.get_pixel(0, 1).0, [0, 0, 0, 0]);
    assert_eq!(flat.get_pixel(1, 0).0, [221, 42, 22, 255]);
    assert_eq!(flat.get_pixel(2, 0).0, [255, 0, 0, 255]);
    assert_eq!(flat.get_pixel(3, 0).0, [128, 0, 0, 128]);
    let registry = Registry::default();
    for (format, signature) in [
        (Format::Png, b"\x89PNG".as_slice()),
        (Format::Jpeg, b"\xff\xd8\xff".as_slice()),
        (Format::Webp, b"RIFF".as_slice()),
    ] {
        let encoded = composite_with_bonds(
            &doc,
            Options {
                format,
                quality: Some(90),
                resize: Some(Resize {
                    width: Some(8),
                    height: None,
                }),
            },
            &registry,
        )
        .unwrap();
        assert!(encoded.starts_with(signature));
        assert_eq!(
            NativeRasterCodec.decode(&encoded).unwrap().dimensions(),
            (8, 2)
        );
    }
}

#[test]
fn compositor_rejects_oversized_rasters_malformed_masks_and_invalid_quality() {
    let doc: Document = serde_json::from_value(json!({
        "width":3,"height":3,"layers":[
            {"kind":"fill","position":{"x":0,"y":0,"width":3,"height":3},"color":"white",
                "mask":{"width":2,"height":1,"data":[255]}}
        ]
    }))
    .unwrap();
    assert_eq!(
        composite_rgba(&doc, &NativeRasterCodec),
        Err(Error::InvalidMask)
    );
    let oversized = Document {
        width: 8193,
        ..doc.clone()
    };
    assert_eq!(
        composite_rgba(&oversized, &NativeRasterCodec),
        Err(Error::ResourceLimit)
    );
    let opts = Options {
        quality: Some(101),
        ..Options::default()
    };
    assert_eq!(
        composite_image(&doc, opts, &NativeRasterCodec),
        Err(Error::InvalidQuality)
    );
}

#[tokio::test]
async fn compositor_route_reads_node_buffers_and_returns_binary_attachment() {
    use std::sync::Arc;

    use axum::{
        body::{Body, to_bytes},
        http::{Request, StatusCode},
    };
    use molecule_api_image_compositor::http::CompositeRoute;
    use tower::ServiceExt;

    let image = image::RgbaImage::from_pixel(1, 1, Rgba([255, 9, 0, 255]));
    let data = NativeRasterCodec.encode(&image, Format::Png, None).unwrap();
    let app = CompositeRoute::new(Arc::new(Registry::default()))
        .with_filename("rust-composite")
        .unwrap()
        .with_validator(Arc::new(|document, _| {
            Box::pin(async move {
                if document.width > 2 {
                    Err("This fixture accepts two columns".into())
                } else {
                    Ok(())
                }
            })
        }))
        .router();
    let call = |body: serde_json::Value| {
        app.clone().oneshot(
            Request::post("/image/composite")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
    };
    let result = call(json!({"document":{"width":1,"height":1,"layers":[
        {"kind":"image","position":{"x":0,"y":0},"src":{"type":"Buffer","data":data}}
    ]},"options":{"format":"webp"}}))
    .await
    .unwrap();
    assert_eq!(result.status(), StatusCode::OK);
    assert_eq!(result.headers()["content-type"], "image/webp");
    assert_eq!(
        result.headers()["content-disposition"],
        "attachment; filename=\"rust-composite.webp\""
    );
    let length = result.headers()["content-length"]
        .to_str()
        .unwrap()
        .parse::<usize>()
        .unwrap();
    let bytes = to_bytes(result.into_body(), 1 << 20).await.unwrap();
    assert_eq!(bytes.len(), length);
    assert_eq!(NativeRasterCodec.decode(&bytes).unwrap(), image);
    for (body, error) in [
        (
            json!({"doc":{"width":3,"height":1,"layers":[]}}),
            "This fixture accepts two columns",
        ),
        (
            json!({"doc":{"width":1,"height":1,"layers":[{"kind":"image","position":{"x":0,"y":0},"src":{"type":"Buffer","data":[256]}}]}}),
            "doc.layers contains a malformed layer",
        ),
        (
            json!({"doc":{"width":1,"height":1,"layers":[]},"options":{"format":"gif"}}),
            "options.format must be one of: png, jpeg, webp",
        ),
    ] {
        let response = call(body).await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let bytes = to_bytes(response.into_body(), 10_000).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
            json!({"error":error})
        );
    }
}

#[tokio::test]
async fn compositor_exports_color_helpers_honors_bonded_codec_and_validates_http_edge_cases() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use axum::{
        body::{Body, to_bytes},
        http::{Request, StatusCode},
    };
    use molecule_api_image_compositor::http::{CompositeRoute, content_type, extension};
    use tower::ServiceExt;

    // Color helpers & clamp / lerp_rgba
    assert_eq!(clamp(5.0, 0.0, 10.0), 5.0);
    assert_eq!(clamp(-5.0, 0.0, 10.0), 0.0);
    assert_eq!(clamp(15.0, 0.0, 10.0), 10.0);
    assert_eq!(
        lerp_rgba([0, 0, 0, 255], [255, 255, 255, 255], 0.5),
        [128, 128, 128, 255]
    );
    assert_eq!(lerp_rgba([0, 0, 0, 255], [3, 0, 0, 0], 0.5), [2, 0, 0, 128]);
    assert_eq!(
        lerp_rgba([10, 20, 30, 40], [50, 60, 70, 80], -1.0),
        [10, 20, 30, 40]
    );
    assert_eq!(
        lerp_rgba([10, 20, 30, 40], [50, 60, 70, 80], 2.0),
        [50, 60, 70, 80]
    );
    assert_eq!(parse_css_color("transparent"), Some([0, 0, 0, 0]));
    assert_eq!(parse_css_color("  BLACK "), Some([0, 0, 0, 255]));
    assert_eq!(parse_css_color("WHITE"), Some([255, 255, 255, 255]));
    assert_eq!(parse_css_color("#F80"), Some([255, 136, 0, 255]));
    assert_eq!(parse_css_color("#FF880080"), Some([255, 136, 0, 128]));
    assert_eq!(
        parse_css_color("rgb(999, -50, 128)"),
        Some([255, 0, 128, 255])
    );
    assert_eq!(parse_css_color("#12345"), None);
    assert_eq!(parse_css_color("rebeccapurple"), None);

    // Blend & pixel composition + format helpers
    assert_eq!(blend_channel(BlendMode::Normal, 200, 50), 200);
    assert_eq!(blend_channel(BlendMode::Multiply, 128, 200), 100);
    assert_eq!(blend_channel(BlendMode::Screen, 128, 200), 228);
    assert_eq!(blend_channel(BlendMode::Overlay, 128, 64), 64);
    assert_eq!(blend_channel(BlendMode::Overlay, 128, 200), 200);
    assert_eq!(
        compose_pixel(BlendMode::Normal, 0.5, [0, 0, 0, 0], [255, 0, 0, 255]),
        [255, 0, 0, 128]
    );
    assert_eq!(
        compose_pixel(
            BlendMode::Normal,
            1.0,
            [10, 20, 30, 255],
            [255, 255, 255, 0]
        ),
        [10, 20, 30, 255]
    );
    assert_eq!(content_type(Format::Png), "image/png");
    assert_eq!(content_type(Format::Jpeg), "image/jpeg");
    assert_eq!(content_type(Format::Webp), "image/webp");
    assert_eq!(extension(Format::Png), "png");
    assert_eq!(extension(Format::Jpeg), "jpg");
    assert_eq!(extension(Format::Webp), "webp");

    // Bonded RASTER codec override & skip-noop-resize
    struct CountingCodec {
        encodes: AtomicUsize,
        resizes: AtomicUsize,
    }
    impl RasterCodec for CountingCodec {
        fn decode(&self, _: &[u8]) -> Result<image::RgbaImage, Error> {
            Err(Error::InvalidImage)
        }
        fn encode(
            &self,
            image: &image::RgbaImage,
            _: Format,
            _: Option<u8>,
        ) -> Result<Vec<u8>, Error> {
            self.encodes.fetch_add(1, Ordering::Relaxed);
            Ok(image.as_raw().clone())
        }
        fn resize(
            &self,
            _image: &image::RgbaImage,
            width: u32,
            height: u32,
        ) -> Result<image::RgbaImage, Error> {
            self.resizes.fetch_add(1, Ordering::Relaxed);
            Ok(image::RgbaImage::new(width, height))
        }
    }
    let codec = Arc::new(CountingCodec {
        encodes: AtomicUsize::new(0),
        resizes: AtomicUsize::new(0),
    });
    let bonds = Arc::new(Registry::default());
    bonds.bond(RASTER, codec.clone());
    let doc: Document = serde_json::from_value(json!({
        "width": 2, "height": 1, "background": "#ff0000", "layers": [
            {"kind":"gradient","position":{"x":0,"y":0,"width":2,"height":1},
             "gradient":{"type":"linear","x0":0,"y0":0,"x1":1,"y1":0,"stops":[]}}
        ]
    }))
    .unwrap();
    let out = composite_with_bonds(
        &doc,
        Options {
            format: Format::Png,
            quality: None,
            resize: Some(Resize {
                width: Some(2),
                height: Some(1),
            }),
        },
        &bonds,
    )
    .unwrap();
    assert_eq!(out, [255, 0, 0, 255, 255, 0, 0, 255]);
    assert_eq!(codec.encodes.load(Ordering::Relaxed), 1);
    assert_eq!(codec.resizes.load(Ordering::Relaxed), 0);

    // HTTP parsing edge cases matching TS handler.ts
    assert!(
        CompositeRoute::new(bonds.clone())
            .with_filename("bad/name")
            .is_err()
    );
    let router = CompositeRoute::new(bonds).router();
    for (payload, expected_error) in [
        ("null", "Request body must be a JSON object"),
        (
            "[]",
            "Request body must contain `doc` (the layered-image document)",
        ),
        (r#"{"doc":[]}"#, "doc.layers must be an array"),
        (
            r#"{"doc":{"width":1,"height":1}}"#,
            "doc.layers must be an array",
        ),
        (
            r#"{"doc":{"width":"1","height":1,"layers":[]}}"#,
            "doc.width and doc.height must be numbers",
        ),
        (
            r#"{"doc":{"width":1,"height":1,"background":null,"layers":[]}}"#,
            "doc has invalid dimensions or background",
        ),
        (
            r##"{"doc":{"width":1,"height":1,"layers":[{"kind":"fill","color":"#fff","opacity":null,"position":{"x":0,"y":0}}]}}"##,
            "doc.layers contains a malformed layer",
        ),
        (
            r#"{"doc":{"width":1,"height":1,"layers":[]},"options":{"format":null}}"#,
            "options.format must be one of: png, jpeg, webp",
        ),
        (
            r#"{"doc":{"width":1,"height":1,"layers":[]},"options":{"quality":null}}"#,
            "options has an invalid quality or resize",
        ),
        (
            r#"{"doc":{"width":1,"height":1,"layers":[]},"options":{"resize":null}}"#,
            "options has an invalid quality or resize",
        ),
    ] {
        let response = router
            .clone()
            .oneshot(
                Request::post("/image/composite")
                    .header("content-type", "application/json")
                    .body(Body::from(payload))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            StatusCode::BAD_REQUEST,
            "payload={payload}"
        );
        let bytes = to_bytes(response.into_body(), 10_000).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"error": expected_error}),
            "payload={payload}"
        );
    }
}
