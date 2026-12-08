use image::Rgba;
use molecule_api::bond::Registry;
use molecule_api_image_compositor::{
    BlendMode, Document, Error, Format, NativeRasterCodec, Options, RasterCodec, Resize,
    blend_channel, composite_image, composite_rgba, composite_with_bonds, parse_css_color,
};
use serde_json::json;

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
