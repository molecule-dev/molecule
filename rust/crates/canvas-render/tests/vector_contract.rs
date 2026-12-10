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
