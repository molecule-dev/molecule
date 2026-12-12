use std::{io::Cursor, process::Command, sync::Arc};

use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api_canvas_render::{
    CanvasDocument, Format, Handler, HandlerOptions, RasterSize, Rasterizer, RenderError,
    RenderOptions, Validator, render_canvas_document, render_canvas_document_with,
};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VectorCase {
    document: CanvasDocument,
    options: RenderOptions,
    buffer: String,
    content_type: String,
    extension: String,
}

#[derive(Deserialize)]
struct Reference {
    vectors: Vec<VectorCase>,
    http: Vec<HttpCase>,
}

#[derive(Deserialize)]
struct HttpCase {
    body: Value,
    status: u16,
    headers: std::collections::BTreeMap<String, String>,
    buffer: Option<String>,
    json: Option<Value>,
}

fn reference() -> Reference {
    let output = Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/vector_reference.mjs"
        ))
        .output()
        .expect("published canvas fixture launches");
    assert!(output.status.success(), "published canvas fixture failed");
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
#[ignore = "requires the pinned published JavaScript renderer"]
fn svg_and_pdf_match_published_vector_assets_byte_for_byte() {
    let cases = reference().vectors;
    assert_eq!(cases.len(), 6);
    for case in cases {
        let actual = render_canvas_document(&case.document, case.options).unwrap();
        assert_eq!(actual.content_type, case.content_type);
        assert_eq!(actual.extension, case.extension);
        let expected = STANDARD.decode(case.buffer).unwrap();
        assert_eq!(actual.buffer, expected, "{:?}", case.options.format);
    }
}

struct RejectWidth;

#[async_trait::async_trait]
impl Validator for RejectWidth {
    async fn validate(
        &self,
        document: &CanvasDocument,
        _options: RenderOptions,
    ) -> Result<(), String> {
        if document.width == 41.0 {
            Err("rust fixture rejected canvas width".to_owned())
        } else {
            Ok(())
        }
    }
}

#[tokio::test]
#[ignore = "requires the pinned published JavaScript renderer"]
async fn canvas_post_handler_matches_published_validation_and_vector_headers() {
    let handler = Handler::new(HandlerOptions {
        filename: "rust-canvas".to_owned(),
        validator: Some(Arc::new(RejectWidth)),
        ..HandlerOptions::default()
    })
    .unwrap();
    let cases = reference().http;
    assert_eq!(cases.len(), 12);
    for case in cases {
        let response = handler.handle(case.body).await.unwrap();
        assert_eq!(response.status().as_u16(), case.status);
        for (header, value) in case.headers {
            assert_eq!(response.headers()[header].to_str().unwrap(), value);
        }
        if let Some(buffer) = case.buffer {
            assert_eq!(response.body(), &STANDARD.decode(buffer).unwrap());
        }
        if let Some(json) = case.json {
            assert_eq!(
                serde_json::from_slice::<Value>(response.body()).unwrap(),
                json
            );
        }
    }
    assert!(
        Handler::new(HandlerOptions {
            filename: "unsafe\nattachment".to_owned(),
            ..HandlerOptions::default()
        })
        .is_err()
    );
}

struct SolidRaster;

impl Rasterizer for SolidRaster {
    fn png(&self, _document: &CanvasDocument, size: RasterSize) -> Result<Vec<u8>, RenderError> {
        assert_eq!(
            size,
            RasterSize {
                pixel_width: 21,
                pixel_height: 30,
                scale_x: 0.525,
                scale_y: 1.0
            }
        );
        let mut output = Vec::new();
        let mut encoder = png::Encoder::new(&mut output, size.pixel_width, size.pixel_height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().unwrap();
        writer
            .write_image_data(
                &[41, 80, 101].repeat((size.pixel_width * size.pixel_height) as usize),
            )
            .unwrap();
        writer.finish().unwrap();
        Ok(output)
    }
}

#[test]
fn png_adapter_receives_bounded_dimensions_and_reports_valid_png() {
    let document = serde_json::from_value(json!({"width":40,"height":30,"layers":[]})).unwrap();
    let mut options = RenderOptions {
        format: Format::Png,
        width: Some(10.5),
        height: Some(15.0),
        dpi: Some(2.0),
    };
    let result = render_canvas_document_with(&document, options, Some(&SolidRaster)).unwrap();
    assert_eq!(result.content_type, "image/png");
    let reader = png::Decoder::new(Cursor::new(result.buffer))
        .read_info()
        .unwrap();
    assert_eq!((reader.info().width, reader.info().height), (21, 30));
    options.width = Some(20_000.0);
    assert_eq!(
        render_canvas_document_with(&document, options, Some(&SolidRaster)),
        Err(RenderError::RasterLimit)
    );
}

#[test]
fn canvas_vector_input_rejects_invalid_geometry_and_ambiguous_image_sources() {
    let mut document: CanvasDocument =
        serde_json::from_value(json!({"width":40,"height":30,"layers":[]})).unwrap();
    document.width = f64::NAN;
    assert_eq!(
        render_canvas_document(&document, RenderOptions::new(Format::Svg)),
        Err(RenderError::Dimensions)
    );
    for source in [
        json!({}),
        json!({"src":"https://example.test/rust","data":"image/png;base64,AA"}),
    ] {
        let mut layer = json!({"kind":"image","x":0,"y":0,"width":20,"height":30});
        layer
            .as_object_mut()
            .unwrap()
            .extend(source.as_object().unwrap().clone());
        assert!(
            serde_json::from_value::<CanvasDocument>(
                json!({"width":40,"height":30,"layers":[layer]})
            )
            .is_err()
        );
    }

    document.width = 40.0;
    document.background = Some(format!("rgb({},0,0)", "9".repeat(400)));
    let pdf = render_canvas_document(&document, RenderOptions::new(Format::Pdf)).unwrap();
    assert!(
        pdf.buffer
            .windows(b"1 0 0 rg".len())
            .any(|line| line == b"1 0 0 rg")
    );
}

#[test]
fn standalone_svg_and_pdf_renderers_cover_all_layers_escaping_and_constants() {
    use molecule_api_canvas_render::{
        PDF_CONTENT_TYPE, PNG_CONTENT_TYPE, SVG_CONTENT_TYPE, render_pdf, render_svg,
    };

    assert_eq!(PNG_CONTENT_TYPE, "image/png");
    assert_eq!(SVG_CONTENT_TYPE, "image/svg+xml");
    assert_eq!(PDF_CONTENT_TYPE, "application/pdf");

    let doc: CanvasDocument = serde_json::from_value(json!({
        "width": 200,
        "height": 100,
        "background": "#0f8",
        "layers": [
            { "kind": "rect", "x": 10, "y": 20, "width": 50, "height": 30, "radius": 4, "fill": "#f00", "stroke": "#000", "strokeWidth": 2 },
            { "kind": "ellipse", "x": 5, "y": 5, "width": 20, "height": 10, "fill": "#00f", "opacity": 0.5 },
            { "kind": "line", "x1": 0, "y1": 0, "x2": 10, "y2": 20, "fill": "ignored", "stroke": "#123" },
            { "kind": "path", "d": "M0,0 L10,10 Z", "fill": "#abc", "rotation": 45, "scaleX": 2 },
            { "kind": "text", "x": 1, "y": 2, "text": "<a & \"b\">", "fontWeight": 650.123456, "italic": true, "align": "center", "baseline": "top" },
            {
                "kind": "group",
                "x": 4,
                "children": [
                    { "kind": "image", "x": 0, "y": 0, "width": 10, "height": 10, "data": "image/png;base64,AA==" }
                ]
            }
        ]
    }))
    .unwrap();

    let svg_bytes = render_svg(
        &doc,
        RenderOptions {
            format: Format::Svg,
            width: Some(400.0),
            height: Some(200.0),
            dpi: None,
        },
    )
    .unwrap();
    let svg = String::from_utf8(svg_bytes).unwrap();
    assert!(svg.starts_with(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200" viewBox="0 0 200 100">"#
    ));
    assert!(svg.contains(r##"<rect x="0" y="0" width="200" height="100" fill="#0f8"/>"##));
    assert!(svg.contains(r#"rx="4" ry="4""#));
    assert!(svg.contains(
        r##"<line x1="0" y1="0" x2="10" y2="20" fill="none" stroke="#123" stroke-width="1"/>"##
    ));
    assert!(svg.contains(r#"font-weight="650.123456""#));
    assert!(svg.contains(r#"font-style="italic""#));
    assert!(svg.contains(r#"text-anchor="middle""#));
    assert!(svg.contains(r#"dominant-baseline="hanging""#));
    assert!(svg.contains("&lt;a &amp; \"b\"&gt;"));
    assert!(svg.contains(r#"href="data:image/png;base64,AA==""#));

    let pdf_bytes = render_pdf(&doc, RenderOptions::new(Format::Pdf)).unwrap();
    let pdf = String::from_utf8_lossy(&pdf_bytes);
    assert!(pdf.starts_with("%PDF-1.4\n"));
    assert!(pdf.contains("/MediaBox [0 0 200 100]"));
    assert!(pdf.contains("(canvas \\(6 layers\\)) Tj"));
    assert!(pdf.contains("/Subtype /image#2Bsvg+xml"));
    assert!(pdf.ends_with("%%EOF\n"));

    // Nesting depth >= 32 returns RenderError::Nesting.
    let mut nested = json!({ "kind": "rect", "x": 0, "y": 0, "width": 1, "height": 1 });
    for _ in 0..33 {
        nested = json!({ "kind": "group", "children": [nested] });
    }
    let deep_doc: CanvasDocument =
        serde_json::from_value(json!({ "width": 10, "height": 10, "layers": [nested] })).unwrap();
    assert_eq!(
        render_svg(&deep_doc, RenderOptions::new(Format::Svg)),
        Err(RenderError::Nesting)
    );
}

#[tokio::test]
async fn canvas_http_handler_validates_payloads_and_sets_download_headers() {
    let handler = Handler::new(HandlerOptions {
        filename: "report-chart".to_owned(),
        validator: Some(Arc::new(RejectWidth)),
        ..HandlerOptions::default()
    })
    .unwrap();
    assert!(
        Handler::new(HandlerOptions {
            filename: "../escape".to_owned(),
            ..HandlerOptions::default()
        })
        .is_err()
    );

    let doc = json!({ "width": 48, "height": 32, "layers": [] });
    let cases = [
        (json!(null), "Request body must be a JSON object"),
        (
            json!({ "doc": [] }),
            "Request body must contain `doc` (the canvas document)",
        ),
        (
            json!({ "doc": { "width": 48, "height": 32 }, "options": { "format": "svg" } }),
            "doc.layers must be an array",
        ),
        (
            json!({ "doc": { "width": "48", "height": 32, "layers": [] }, "options": { "format": "svg" } }),
            "doc.width and doc.height must be numbers",
        ),
        (
            json!({ "doc": doc, "options": { "format": "jpeg" } }),
            "options.format must be one of: png, svg, pdf",
        ),
        (
            json!({ "doc": { "width": 48, "height": 32, "background": 123, "layers": [] }, "options": { "format": "svg" } }),
            "doc dimensions and background must be valid",
        ),
        (
            json!({ "doc": { "width": 48, "height": 32, "layers": [{ "kind": "image", "x": 0, "y": 0, "width": 5, "height": 5, "buffer": [1, 2] }] }, "options": { "format": "svg" } }),
            "doc.layers contains a malformed layer",
        ),
        (
            json!({ "doc": doc, "options": { "format": "svg", "dpi": "2" } }),
            "options.width, options.height and options.dpi must be numbers",
        ),
        (
            json!({ "doc": { "width": 41, "height": 32, "layers": [] }, "options": { "format": "svg" } }),
            "rust fixture rejected canvas width",
        ),
    ];
    for (body, expected_error) in cases {
        let resp = handler.handle(body).await.unwrap();
        assert_eq!(resp.status().as_u16(), 400);
        let payload: Value = serde_json::from_slice(resp.body()).unwrap();
        assert_eq!(payload["error"], expected_error);
    }

    // Accepts `document` fallback alias when `doc` is null and emits download headers.
    let resp = handler
        .handle(json!({
            "doc": null,
            "document": { "width": 48, "height": 32, "layers": [] },
            "options": { "format": "svg" }
        }))
        .await
        .unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    assert_eq!(resp.headers()["content-type"], "image/svg+xml");
    assert_eq!(
        resp.headers()["content-disposition"],
        r#"attachment; filename="report-chart.svg""#
    );
    assert_eq!(
        resp.headers()["content-length"],
        resp.body().len().to_string().as_str()
    );
}
