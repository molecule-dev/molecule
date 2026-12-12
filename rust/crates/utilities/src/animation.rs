//! Evaluate animation keyframes and produce per-frame canvas documents.

use std::fmt::Write;

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

mod handler;
mod lottie;
mod queue;
mod render;
mod runner;

pub use handler::{AnimationHandlers, AnimationValidator};
pub use lottie::{LottieDocument, LottieOptions, to_lottie};
pub use queue::{
    AnimationRunner, JobError, RenderJob, RenderJobSnapshot, RenderJobStatus, RenderQueue,
    RendererConfig,
};
pub use render::{
    AnimationFormat, RenderOptionError, RenderOptions, Resolution, ResolvedRenderOptions,
};
pub use runner::{
    CanvasAdapter, EncoderAdapter, RasterFormat, RenderError, RenderResult, StandardRunner,
};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Easing {
    #[default]
    Linear,
    Step,
    EaseIn,
    EaseOut,
    EaseInOut,
}

pub fn apply_easing(u: f64, easing: Easing) -> f64 {
    if u <= 0.0 {
        return 0.0;
    }
    if u >= 1.0 {
        return 1.0;
    }
    match easing {
        Easing::Linear => u,
        Easing::Step => 0.0,
        Easing::EaseIn => u * u,
        Easing::EaseOut => 1.0 - (1.0 - u).powi(2),
        Easing::EaseInOut if u < 0.5 => 2.0 * u * u,
        Easing::EaseInOut => 1.0 - (-2.0 * u + 2.0).powi(2) / 2.0,
    }
}

pub fn lerp(start: f64, end: f64, u: f64) -> f64 {
    start + (end - start) * u
}

/// Decode CSS RGB shorthand, RGB or RGBA. Missing alpha is fully opaque.
fn channels(color: &str) -> Option<([u8; 4], bool)> {
    let digits = color.strip_prefix('#')?.as_bytes();
    if !matches!(digits.len(), 3 | 6 | 8) || !digits.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    let mut rgba = [255; 4];
    let width = if digits.len() == 3 { 1 } else { 2 };
    for (channel, pair) in rgba.iter_mut().zip(digits.chunks_exact(width)) {
        let n = u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?;
        *channel = if width == 1 { n * 17 } else { n };
    }
    Some((rgba, digits.len() == 8))
}

pub fn lerp_color(start: &str, end: &str, u: f64) -> String {
    let (Some((a, alpha_a)), Some((b, alpha_b))) = (channels(start), channels(end)) else {
        return if u < 0.5 { start } else { end }.to_owned();
    };
    let mut color = String::from("#");
    let len = if alpha_a || alpha_b { 4 } else { 3 };
    for i in 0..len {
        let channel = lerp(f64::from(a[i]), f64::from(b[i]), u).round() as u8;
        write!(color, "{channel:02x}").expect("writing to a string cannot fail");
    }
    color
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(untagged)]
pub enum TrackValue {
    Number(f64),
    Text(String),
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Keyframe {
    pub time: f64,
    pub value: TrackValue,
    #[serde(default)]
    pub easing: Easing,
}

/// Sample an ordered track in seconds. Outside the track, hold its nearest endpoint.
pub fn value_at_time(track: &[Keyframe], time: f64) -> Option<TrackValue> {
    let first = track.first()?;
    let last = track.last()?;
    if time <= first.time {
        return Some(first.value.clone());
    }
    if time >= last.time {
        return Some(last.value.clone());
    }
    for pair in track.windows(2) {
        let (a, b) = (&pair[0], &pair[1]);
        if time >= a.time && time <= b.time {
            let span = b.time - a.time;
            let u = if span <= 0.0 {
                1.0
            } else {
                apply_easing((time - a.time) / span, a.easing)
            };
            return Some(match (&a.value, &b.value) {
                (TrackValue::Number(x), TrackValue::Number(y)) => {
                    TrackValue::Number(lerp(*x, *y, u))
                }
                (TrackValue::Text(x), TrackValue::Text(y)) => TrackValue::Text(lerp_color(x, y, u)),
                _ if u < 1.0 => a.value.clone(),
                _ => b.value.clone(),
            });
        }
    }
    Some(last.value.clone())
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LayerKind {
    Rect,
    Ellipse,
    Line,
    Path,
    Text,
    Image,
    Group,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transform {
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub rotation: Option<f64>,
    pub scale_x: Option<f64>,
    pub scale_y: Option<f64>,
    pub opacity: Option<f64>,
}

#[derive(Debug, Deserialize)]
pub struct Layer {
    pub id: String,
    pub kind: LayerKind,
    pub shape: Map<String, Value>,
    #[serde(default)]
    pub tracks: IndexMap<String, Vec<Keyframe>>,
    #[serde(default)]
    pub transform: Transform,
    pub children: Option<Vec<Layer>>,
}

#[derive(Debug, Deserialize)]
pub struct AnimationDocument {
    pub width: f64,
    pub height: f64,
    pub duration: f64,
    pub fps: Option<f64>,
    pub background: Option<String>,
    pub layers: Vec<Layer>,
}

#[derive(Debug, Serialize)]
pub struct Snapshot {
    pub width: f64,
    pub height: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
    pub layers: Vec<Map<String, Value>>,
}

pub fn snapshot_at_time(doc: &AnimationDocument, time: f64) -> Snapshot {
    Snapshot {
        width: doc.width,
        height: doc.height,
        background: doc.background.clone().filter(|s| !s.is_empty()),
        layers: doc
            .layers
            .iter()
            .map(|layer| layer.snapshot(time))
            .collect(),
    }
}

impl Layer {
    fn snapshot(&self, time: f64) -> Map<String, Value> {
        let mut out = self.shape.clone();
        out.insert("kind".into(), serde_json::json!(self.kind));
        let transform = &self.transform;
        for (name, value) in [
            ("x", transform.x),
            ("y", transform.y),
            ("rotation", transform.rotation),
            ("scaleX", transform.scale_x),
            ("scaleY", transform.scale_y),
            ("opacity", transform.opacity),
        ] {
            if let Some(value) = value {
                out.insert(name.into(), Value::from(value));
            }
        }
        for (key, track) in &self.tracks {
            if let Some(value) = value_at_time(track, time) {
                let key = key.strip_prefix("transform.").unwrap_or(key);
                out.insert(key.into(), serde_json::json!(value));
            }
        }
        if let (LayerKind::Group, Some(children)) = (self.kind, &self.children) {
            let layers = children
                .iter()
                .map(|child| Value::Object(child.snapshot(time)))
                .collect();
            out.insert("children".into(), Value::Array(layers));
        }
        out
    }
}
