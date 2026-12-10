use std::{path::Path, process::Command};

use molecule_api_utilities::animation::{
    AnimationDocument, AnimationFormat, LottieOptions, RenderOptionError, RenderOptions, to_lottie,
};
use serde_json::{Value, json};

fn document() -> Value {
    json!({
        "width": 800, "height": 600, "fps": 30, "duration": 1.8,
        "layers": [
            {
                "id": "rust-rect", "kind": "rect", "shape": {"width": 20, "height": 10},
                "transform": {"x": 5, "y": 6, "scaleX": 2, "opacity": 0.75},
                "tracks": {
                    "transform.x": [
                        {"time": 0.25, "value": 10, "easing": "ease-in"},
                        {"time": 0.75, "value": 100, "easing": "ease-out"}
                    ],
                    "transform.y": [
                        {"time": -0.25, "value": 12, "easing": "step"},
                        {"time": 0.25, "value": "invalid"},
                        {"time": 1.25, "value": 32, "easing": "ease-in-out"}
                    ],
                    "transform.rotation": [
                        {"time": 0, "value": "invalid"},
                        {"time": 1, "value": 90, "easing": "step"}
                    ],
                    "transform.scaleX": [{"time": 0.5, "value": 1.5}]
                }
            },
            {"id": "rust-ellipse", "kind": "ellipse", "shape": {}, "tracks": {"transform.y": []}},
            {"id": "rust-line", "kind": "line", "shape": {}, "transform": {"x": 7, "y": 4}},
            {"id": "rust-path", "kind": "path", "shape": {"d": "M0 0 L1 1"}},
            {"id": "rust-text", "kind": "text", "shape": {"text": "Fixture"}},
            {"id": "rust-image", "kind": "image", "shape": {"src": "rust-placeholder"}},
            {"id": "rust-group", "kind": "group", "shape": {"opacity": 0.5}}
        ]
    })
}

fn rendered(document: Value, options: Value) -> Value {
    let document: AnimationDocument = serde_json::from_value(document).unwrap();
    let options: LottieOptions = serde_json::from_value(options).unwrap();
    serde_json::to_value(to_lottie(&document, options)).unwrap()
}

#[test]
fn lottie_encodes_ordered_shapes_easing_and_frame_units() {
    let result = rendered(document(), json!({"fps": 2, "width": 110, "height": 90}));
    assert_eq!(result["v"], "5.7.6");
    assert_eq!(result["op"].as_f64(), Some(3.0));
    assert_eq!(result["w"].as_f64(), Some(110.0));
    let layers = result["layers"].as_array().unwrap();
    assert_eq!(layers.len(), 7);
    for (index, expected) in ["rc", "el", "sh", "sh", "tx", "im", "gr"]
        .iter()
        .enumerate()
    {
        assert_eq!(layers[index]["ind"].as_u64(), Some(index as u64));
        assert_eq!(layers[index]["shapes"][0]["ty"], *expected);
    }
    let transform = &layers[0]["ks"];
    assert_eq!(transform["p"]["k"][0]["t"].as_f64(), Some(0.0));
    assert_eq!(transform["p"]["k"][1]["s"][1].as_f64(), Some(6.0));
    assert_eq!(transform["p"]["k"][2]["i"]["x"][0].as_f64(), Some(0.58));
    assert_eq!(transform["p"]["k"][3]["s"][0].as_f64(), Some(100.0));
    assert_eq!(transform["r"]["k"][0]["s"][0].as_f64(), Some(0.0));
    assert_eq!(transform["r"]["k"][1]["h"], 1);
    assert_eq!(transform["o"]["k"].as_f64(), Some(75.0));
    assert_eq!(transform["s"]["k"].as_f64(), Some(150.0));
    assert_eq!(layers[1]["ks"]["p"], json!({"a": 1, "k": []}));
    assert_eq!(layers[2]["ks"]["p"]["k"], json!([7.0, 4.0, 0.0]));
}

#[test]
#[ignore = "requires the pinned published animation renderer"]
fn lottie_matches_the_published_animation_serializer() {
    let module = std::env::var_os("MOLECULE_TEST_ANIMATION_JS_MODULE").unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/lottie-reference.mjs");
    let options = json!({"fps": 2, "width": 110, "height": 90});
    let mut short = document();
    short["duration"] = json!(0.1);
    let mut cases = Vec::new();
    for doc in [document(), short] {
        let actual = rendered(doc.clone(), options.clone());
        cases.push(json!({"doc": doc, "options": options, "actual": actual}));
    }
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(script)
        .arg(module)
        .arg(serde_json::to_string(&cases).unwrap())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published synthetic Lottie fixture failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn animation_render_options_validate_geometry_and_bound_raster_frames() {
    let mut doc: AnimationDocument = serde_json::from_value(document()).unwrap();
    doc.fps = None;
    let defaults = RenderOptions::default().resolve(&doc).unwrap();
    assert_eq!(defaults.format, AnimationFormat::Lottie);
    assert_eq!((defaults.fps, defaults.total_frames), (30.0, 54.0));
    assert_eq!((defaults.width, defaults.height), (800.0, 600.0));
    let options: RenderOptions = serde_json::from_value(json!({
        "format": "mp4", "fps": 2, "resolution": {"width": 100, "height": 90}, "jobId": "rust-render"
    }))
    .unwrap();
    let overrides = options.resolve(&doc).unwrap();
    assert_eq!(overrides.format, AnimationFormat::Mp4);
    assert_eq!(
        (
            overrides.fps,
            overrides.total_frames,
            overrides.width,
            overrides.height
        ),
        (2.0, 3.0, 100.0, 90.0)
    );
    assert_eq!(overrides.job_id.as_deref(), Some("rust-render"));
    assert_eq!(Some(overrides.lottie_options().fps), Some(2.0));
    let bad_fps = RenderOptions {
        fps: Some(0.0),
        ..RenderOptions::default()
    };
    assert_eq!(
        bad_fps.resolve(&doc).unwrap_err(),
        RenderOptionError::NonPositiveFrameRate
    );
    doc.duration = 20_000.0;
    let raster = RenderOptions {
        format: Some(AnimationFormat::Gif),
        ..RenderOptions::default()
    };
    assert_eq!(
        raster.resolve(&doc).unwrap_err(),
        RenderOptionError::InvalidRasterDimensionsOrFrameCount
    );
    assert!(RenderOptions::default().resolve(&doc).is_ok());
    doc.width = f64::INFINITY;
    assert_eq!(
        RenderOptions::default().resolve(&doc).unwrap_err(),
        RenderOptionError::InvalidGeometry
    );
}

#[test]
#[ignore = "requires the pinned published animation renderer"]
fn render_options_match_published_defaults_and_rejections() {
    let module = std::env::var_os("MOLECULE_TEST_ANIMATION_JS_MODULE").unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/lottie-reference.mjs");
    let mut doc = document();
    doc.as_object_mut().unwrap().remove("fps");
    let mut cases = Vec::new();
    for options in [
        json!({}),
        json!({"resolution":{"width":90.5,"height":87},"fps":4,"jobId":"rust-overrides"}),
        json!({"fps":0}),
        json!({"format":"gif","resolution":{"width":90.5,"height":87}}),
        json!({"format":"mp4","fps":10_000}),
        json!({"format":"mp4","fps":2}),
        json!({"fps":1.7e308}),
    ] {
        let document: AnimationDocument = serde_json::from_value(doc.clone()).unwrap();
        let decoded: RenderOptions = serde_json::from_value(options.clone()).unwrap();
        let actual = match decoded.resolve(&document) {
            Ok(resolved) => json!({"options":resolved}),
            Err(error) => json!({"error":error.to_string()}),
        };
        cases.push(json!({"doc":doc,"options":options,"actual":actual}));
    }
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(script)
        .arg(module)
        .arg(serde_json::to_string(&cases).unwrap())
        .arg("options")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published synthetic animation options failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}
