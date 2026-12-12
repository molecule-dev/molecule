//! Encode animation keyframes as a Lottie 5.7 document.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::{AnimationDocument, Easing, Keyframe, Layer, LayerKind, TrackValue};

/// Frame rate and output dimensions for the Lottie document.
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct LottieOptions {
    pub fps: f64,
    pub width: f64,
    pub height: f64,
}

/// Serializable Lottie 5.7 output. Shape payloads borrow the input document.
#[derive(Debug, Serialize)]
pub struct LottieDocument<'a> {
    v: &'static str,
    fr: f64,
    ip: u8,
    op: f64,
    w: f64,
    h: f64,
    nm: &'static str,
    ddd: u8,
    assets: [(); 0],
    layers: Vec<LottieLayer<'a>>,
}

#[derive(Debug, Serialize)]
struct LottieLayer<'a> {
    nm: &'a str,
    ty: u8,
    ind: usize,
    sr: u8,
    ip: u8,
    op: f64,
    st: u8,
    bm: u8,
    ks: LottieTransform,
    shapes: [Shape<'a>; 1],
}

#[derive(Debug, Serialize)]
struct Shape<'a> {
    ty: &'static str,
    nm: String,
    kind: LayerKind,
    payload: &'a Map<String, Value>,
}

#[derive(Debug, Serialize)]
struct LottieTransform {
    a: Property,
    p: Property,
    s: Property,
    r: Property,
    o: Property,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum Property {
    Scalar { a: u8, k: f64 },
    Position { a: u8, k: [f64; 3] },
    Keyframes { a: u8, k: Vec<Frame> },
}

#[derive(Debug, Serialize)]
struct Frame {
    t: f64,
    s: Vec<f64>,
    #[serde(flatten)]
    easing: Curve,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum Curve {
    Hold { h: u8 },
    Bezier { i: Handle, o: Handle },
}

#[derive(Debug, Serialize)]
struct Handle {
    x: [f64; 1],
    y: [f64; 1],
}

/// Encode layers in their source order and convert all times from seconds to frames.
pub fn to_lottie(doc: &AnimationDocument, options: LottieOptions) -> LottieDocument<'_> {
    let frames = (doc.duration * options.fps).floor().max(1.0);
    LottieDocument {
        v: "5.7.6",
        fr: options.fps,
        ip: 0,
        op: frames,
        w: options.width,
        h: options.height,
        nm: "molecule-animation",
        ddd: 0,
        assets: [],
        layers: doc
            .layers
            .iter()
            .enumerate()
            .map(|(index, layer)| LottieLayer {
                nm: &layer.id,
                ty: 4,
                ind: index,
                sr: 1,
                ip: 0,
                op: frames,
                st: 0,
                bm: 0,
                ks: transform(layer, options.fps),
                shapes: [Shape {
                    ty: match layer.kind {
                        LayerKind::Rect => "rc",
                        LayerKind::Ellipse => "el",
                        LayerKind::Line | LayerKind::Path => "sh",
                        LayerKind::Text => "tx",
                        LayerKind::Image => "im",
                        LayerKind::Group => "gr",
                    },
                    nm: format!("{}-shape", layer.id),
                    kind: layer.kind,
                    payload: &layer.shape,
                }],
            })
            .collect(),
    }
}

fn transform(layer: &Layer, fps: f64) -> LottieTransform {
    let tracks = &layer.tracks;
    let defaults = &layer.transform;
    LottieTransform {
        a: Property::Position { a: 0, k: [0.0; 3] },
        p: position(layer, fps),
        s: scalar(
            tracks.get("transform.scaleX").map(Vec::as_slice),
            defaults.scale_x.unwrap_or(1.0) * 100.0,
            100.0,
            fps,
        ),
        r: scalar(
            tracks.get("transform.rotation").map(Vec::as_slice),
            defaults.rotation.unwrap_or(0.0),
            1.0,
            fps,
        ),
        o: scalar(
            tracks.get("transform.opacity").map(Vec::as_slice),
            defaults.opacity.unwrap_or(1.0) * 100.0,
            100.0,
            fps,
        ),
    }
}

fn position(layer: &Layer, fps: f64) -> Property {
    let x_track = layer.tracks.get("transform.x").map(Vec::as_slice);
    let y_track = layer.tracks.get("transform.y").map(Vec::as_slice);
    let x = layer.transform.x.unwrap_or(0.0);
    let y = layer.transform.y.unwrap_or(0.0);
    if x_track.is_none() && y_track.is_none() {
        return Property::Position {
            a: 0,
            k: [x, y, 0.0],
        };
    }
    let mut times: Vec<_> = x_track
        .unwrap_or_default()
        .iter()
        .chain(y_track.unwrap_or_default())
        .map(|frame| frame.time)
        .collect();
    times.sort_by(f64::total_cmp);
    times.dedup();
    Property::Keyframes {
        a: 1,
        k: times
            .into_iter()
            .enumerate()
            .map(|(index, time)| {
                let x_value = position_value(x_track, index, x);
                let y_value = position_value(y_track, index, y);
                let curve = x_track
                    .and_then(|track| track.get(index))
                    .or_else(|| y_track.and_then(|track| track.get(index)))
                    .map_or(Easing::default(), |frame| frame.easing);
                frame(time, vec![x_value, y_value, 0.0], curve, fps)
            })
            .collect(),
    }
}

fn position_value(track: Option<&[Keyframe]>, index: usize, default: f64) -> f64 {
    track
        .filter(|track| !track.is_empty())
        .and_then(|track| track.get(index.min(track.len() - 1)))
        .and_then(number)
        .unwrap_or(default)
}

fn scalar(track: Option<&[Keyframe]>, default: f64, unit: f64, fps: f64) -> Property {
    match track.unwrap_or_default() {
        [] => Property::Scalar { a: 0, k: default },
        [only] => Property::Scalar {
            a: 0,
            k: number(only).unwrap_or(default) * unit,
        },
        frames => Property::Keyframes {
            a: 1,
            k: frames
                .iter()
                .map(|each| {
                    frame(
                        each.time,
                        vec![number(each).unwrap_or(0.0) * unit],
                        each.easing,
                        fps,
                    )
                })
                .collect(),
        },
    }
}

fn number(frame: &Keyframe) -> Option<f64> {
    match frame.value {
        TrackValue::Number(value) => Some(value),
        TrackValue::Text(_) => None,
    }
}

fn frame(time: f64, s: Vec<f64>, easing: Easing, fps: f64) -> Frame {
    let frames = time * fps;
    let lower = frames.floor();
    let t = if frames - lower >= 0.5 {
        lower + 1.0
    } else {
        lower
    };
    Frame {
        t,
        s,
        easing: match easing {
            Easing::Step => Curve::Hold { h: 1 },
            Easing::Linear => bezier(1.0, 0.0),
            Easing::EaseIn => bezier(1.0, 0.42),
            Easing::EaseOut => bezier(0.58, 0.0),
            Easing::EaseInOut => bezier(0.58, 0.42),
        },
    }
}

fn bezier(incoming: f64, outgoing: f64) -> Curve {
    Curve::Bezier {
        i: Handle {
            x: [incoming],
            y: [1.0],
        },
        o: Handle {
            x: [outgoing],
            y: [0.0],
        },
    }
}
