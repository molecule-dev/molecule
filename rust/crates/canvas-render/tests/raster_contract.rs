use std::process::Command;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use molecule_api_canvas_render::{
    CanvasDocument, Format, RenderError, RenderOptions, render_canvas_document,
};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RasterCase {
    document: CanvasDocument,
    options: RenderOptions,
    content_type: String,
    extension: String,
    width: u32,
    height: u32,
    pixels: String,
}

#[test]
#[ignore = "requires the pinned published native Node renderer"]
fn native_png_matches_published_scaled_shapes_inline_images_and_group_alpha() {
    let output = Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/raster_reference.mjs"
        ))
        .output()
        .expect("published PNG fixture runs");
    assert!(output.status.success(), "published PNG fixture failed");
    let cases: Vec<RasterCase> = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(cases.len(), 3);
    for (index, case) in cases.into_iter().enumerate() {
        let rendered = render_canvas_document(&case.document, case.options).unwrap();
        assert_eq!(rendered.content_type, case.content_type);
        assert_eq!(rendered.extension, case.extension);
        let pixels = image::load_from_memory(&rendered.buffer)
            .unwrap()
            .to_rgba8();
        assert_eq!(pixels.dimensions(), (case.width, case.height));
        let reference = STANDARD.decode(case.pixels).unwrap();
        assert_eq!(pixels.as_raw().len(), reference.len());
        let mut softened_edges = 0;
        for (pixel, (native, published)) in pixels
            .as_raw()
            .chunks_exact(4)
            .zip(reference.chunks_exact(4))
            .enumerate()
        {
            if native == published {
                continue;
            }
            // The two rasterizers sample the diagonal of the rounded rectangle
            // at different subpixel positions. The published renderer uses a
            // fixed half-coverage color on those diagonal pixels.
            let width = case.width as usize;
            let rounded_edge = index == 2
                && pixel % width < 22
                && pixel / width < 16
                && published == [33, 93, 42, 255];
            let within_edge_tolerance = native
                .iter()
                .zip(published)
                .all(|(native, published)| native.abs_diff(*published) <= 20);
            assert!(
                rounded_edge && within_edge_tolerance,
                "fixture {index}, pixel {pixel}: {native:?} vs {published:?}"
            );
            softened_edges += 1;
        }
        assert!(
            softened_edges <= 24,
            "fixture {index}: {softened_edges} edge differences"
        );
    }
}

#[test]
fn native_png_rejects_external_files_and_invalid_inline_images() {
    for source in [
        json!({"src":"file:///rust-private-fixture.png"}),
        json!({"src":"https://example.test/rust-png-fixture"}),
        json!({"data":"data:image/png;base64,QVhVTQ=="}),
    ] {
        let mut layer = json!({"kind":"image","x":0,"y":0,"width":12,"height":15});
        layer
            .as_object_mut()
            .unwrap()
            .extend(source.as_object().unwrap().clone());
        let document =
            serde_json::from_value(json!({"width":40,"height":30,"layers":[layer]})).unwrap();
        assert_eq!(
            render_canvas_document(&document, RenderOptions::new(Format::Png)),
            Err(RenderError::InvalidImage)
        );
    }
}
