use std::{path::Path, process::Command};

use molecule_api_utilities::animation::{
    AnimationDocument, AnimationFormat, CanvasAdapter, EncoderAdapter, LottieOptions, RasterFormat,
    RenderError, RenderOptionError, RenderOptions, Resolution, Snapshot, StandardRunner,
    snapshot_at_time, to_lottie,
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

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

struct SyntheticFrames;

#[async_trait::async_trait]
impl CanvasAdapter for SyntheticFrames {
    async fn render_png(
        &self,
        snapshot: Snapshot,
        resolution: Resolution,
    ) -> Result<Vec<u8>, RenderError> {
        assert_eq!((resolution.width, resolution.height), (320.0, 200.0));
        let position = snapshot.layers[0]["x"].as_f64().unwrap();
        Ok(position.to_le_bytes().to_vec())
    }
}

#[async_trait::async_trait]
impl EncoderAdapter for SyntheticFrames {
    async fn encode(
        &self,
        format: RasterFormat,
        frames: Vec<Vec<u8>>,
        resolution: Resolution,
        fps: f64,
    ) -> Result<Vec<u8>, RenderError> {
        assert_eq!(
            (resolution.width, resolution.height, fps),
            (320.0, 200.0, 2.0)
        );
        let mut output = match format {
            RasterFormat::Gif => b"rust-gif".to_vec(),
            RasterFormat::Mp4 => b"rust-mp4".to_vec(),
        };
        for frame in frames {
            output.extend(frame);
        }
        Ok(output)
    }
}

fn runner_document() -> Value {
    json!({
        "width":320,"height":200,"duration":1.5,"fps":2,
        "layers":[{
            "id":"rust-layer","kind":"rect","shape":{"width":1},
            "tracks":{"transform.x":[{"time":0,"value":0},{"time":1,"value":40}]}
        }]
    })
}

#[tokio::test]
async fn standard_animation_runner_orders_frames_and_observes_cancellation() {
    let document: AnimationDocument = serde_json::from_value(runner_document()).unwrap();
    let cancellation = CancellationToken::new();
    let mut progress = Vec::new();
    let lottie = StandardRunner::default()
        .render(
            &document,
            RenderOptions::default(),
            &cancellation,
            |value| progress.push(value),
        )
        .await
        .unwrap();
    assert_eq!(
        (lottie.content_type, lottie.extension),
        ("application/json", "json")
    );
    assert_eq!(progress, [3.0]);
    let payload: Value = serde_json::from_slice(&lottie.buffer).unwrap();
    assert_eq!(payload["op"].as_f64(), Some(3.0));

    let raster = RenderOptions {
        format: Some(AnimationFormat::Gif),
        ..RenderOptions::default()
    };
    let missing = StandardRunner::default()
        .render(&document, raster.clone(), &cancellation, |_| {})
        .await
        .unwrap_err();
    assert_eq!(missing, RenderError::MissingCanvas);
    let mut runner = StandardRunner {
        canvas: Some(&SyntheticFrames),
        encoder: None,
    };
    let missing = runner
        .render(&document, raster.clone(), &cancellation, |_| {})
        .await
        .unwrap_err();
    assert_eq!(missing, RenderError::MissingEncoder);
    runner.encoder = Some(&SyntheticFrames);
    progress.clear();
    let output = runner
        .render(&document, raster.clone(), &cancellation, |value| {
            progress.push(value)
        })
        .await
        .unwrap();
    assert_eq!(
        (output.content_type, output.extension),
        ("image/gif", "gif")
    );
    assert_eq!(progress, [1.0, 2.0, 3.0]);
    let positions: Vec<_> = output.buffer[b"rust-gif".len()..]
        .chunks_exact(8)
        .map(|frame| f64::from_le_bytes(frame.try_into().unwrap()))
        .collect();
    assert_eq!(positions, [0.0, 20.0, 40.0]);

    progress.clear();
    let interrupted = runner
        .render(&document, raster, &cancellation, |value| {
            progress.push(value);
            cancellation.cancel();
        })
        .await;
    assert_eq!(interrupted.unwrap_err(), RenderError::Cancelled);
    assert_eq!(progress, [1.0]);
}

#[tokio::test]
#[ignore = "requires the pinned published animation renderer"]
async fn standard_animation_runner_matches_published_adapter_protocol() {
    let module = std::env::var_os("MOLECULE_TEST_ANIMATION_JS_MODULE").unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/lottie-reference.mjs");
    let document = runner_document();
    let parsed: AnimationDocument = serde_json::from_value(document.clone()).unwrap();
    let runner = StandardRunner {
        canvas: Some(&SyntheticFrames),
        encoder: Some(&SyntheticFrames),
    };
    let mut cases = Vec::new();
    for format in [AnimationFormat::Mp4, AnimationFormat::Gif] {
        let options = RenderOptions {
            format: Some(format),
            ..RenderOptions::default()
        };
        let resolved = options.clone().resolve(&parsed).unwrap();
        let mut progress = Vec::new();
        let result = runner
            .render(&parsed, options, &CancellationToken::new(), |value| {
                progress.push(value)
            })
            .await
            .unwrap();
        cases.push(json!({
            "doc": document,
            "options": resolved,
            "actual": {
                "progress":progress, "frameCount":result.frame_count, "contentType":result.content_type,
                "extension":result.extension, "buffer":result.buffer
            }
        }));
    }
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(script)
        .arg(module)
        .arg(serde_json::to_string(&cases).unwrap())
        .arg("runner")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published synthetic animation adapter failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
#[ignore = "requires the pinned published animation renderer"]
fn animation_sampling_matches_published_nested_transforms() {
    let module = std::env::var_os("MOLECULE_TEST_ANIMATION_JS_MODULE").unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/lottie-reference.mjs");
    let doc = json!({
        "width":320,"height":200,"duration":1,"fps":2,"background":"#fff",
        "layers":[{
            "id":"rust-group","kind":"group","shape":{"rotation":5},
            "transform":{"opacity":0.75},
            "tracks":{"transform.rotation":[{"time":0,"value":5,"easing":"ease-out"},{"time":1,"value":25}]},
            "children":[{
                "id":"rust-rect","kind":"rect","shape":{"x":5,"width":15,"text":"left"},
                "transform":{"x":10,"scaleX":1.5},
                "tracks":{
                    "transform.x":[{"time":0,"value":10,"easing":"ease-in"},{"time":1,"value":42}],
                    "fill":[{"time":0,"value":"#fff"},{"time":1,"value":"#00000000"}],
                    "text":[{"time":0,"value":"left"},{"time":1,"value":"right"}],
                    "width":[]
                }
            }]
        }]
    });
    let document: AnimationDocument = serde_json::from_value(doc.clone()).unwrap();
    let cases: Vec<_> = [-1.0, 0.0, 0.25, 0.5, 1.0, 2.0]
        .into_iter()
        .map(|time| json!({"doc":doc,"options":{"time":time},"actual":snapshot_at_time(&document,time)}))
        .collect();
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(script)
        .arg(module)
        .arg(serde_json::to_string(&cases).unwrap())
        .arg("sampling")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published synthetic animation sampling failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}
