//! The theme document as the daemon reads it: the same `theme.json` the app
//! writes, kept loose (layer content stays JSON) so a field the renderer does
//! not know yet is ignored instead of failing the whole theme.

use serde::Deserialize;
use serde_json::{Map, Value};

#[derive(Deserialize, Clone, Debug)]
pub struct ThemeDocument {
    pub id: String,
    #[serde(default)]
    pub layers: Vec<Layer>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Layer {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default = "yes")]
    pub visible: bool,
    pub transform: LayerTransform,
    #[serde(default)]
    pub content: Map<String, Value>,
}

fn yes() -> bool {
    true
}

#[derive(Deserialize, Clone, Debug)]
pub struct LayerTransform {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    #[serde(default)]
    pub rotation: f32,
    #[serde(default = "one")]
    pub opacity: f32,
    #[serde(default = "contain")]
    pub fit: String,
}

fn one() -> f32 {
    1.0
}

fn contain() -> String {
    "contain".into()
}

/// Typed reads of layer content with the frontend's fallbacks and clamps.
pub trait Content {
    fn num(&self, key: &str, fallback: f32) -> f32;
    fn clamped(&self, key: &str, min: f32, max: f32, fallback: f32) -> f32;
    fn text(&self, key: &str, fallback: &str) -> String;
    fn flag(&self, key: &str) -> bool;
    fn not_false(&self, key: &str) -> bool;
}

impl Content for Map<String, Value> {
    fn num(&self, key: &str, fallback: f32) -> f32 {
        match self.get(key).and_then(Value::as_f64) {
            Some(v) if v.is_finite() => v as f32,
            _ => fallback,
        }
    }
    fn clamped(&self, key: &str, min: f32, max: f32, fallback: f32) -> f32 {
        match self.get(key).and_then(Value::as_f64) {
            Some(v) if v.is_finite() => (v as f32).clamp(min, max),
            _ => fallback,
        }
    }
    fn text(&self, key: &str, fallback: &str) -> String {
        self.get(key).and_then(Value::as_str).unwrap_or(fallback).to_string()
    }
    fn flag(&self, key: &str) -> bool {
        self.get(key).and_then(Value::as_bool) == Some(true)
    }
    fn not_false(&self, key: &str) -> bool {
        self.get(key).and_then(Value::as_bool) != Some(false)
    }
}

/// Fit a `sw × sh` source into a `bw × bh` box, as the frontend's `fitRect`.
pub fn fit_rect(sw: f32, sh: f32, bw: f32, bh: f32, fit: &str) -> (f32, f32, f32, f32) {
    if sw <= 0.0 || sh <= 0.0 || fit == "stretch" {
        return (0.0, 0.0, bw, bh);
    }
    let sx = bw / sw;
    let sy = bh / sh;
    let s = if fit == "cover" { sx.max(sy) } else { sx.min(sy) };
    let (w, h) = (sw * s, sh * s);
    ((bw - w) / 2.0, (bh - h) / 2.0, w, h)
}

/// The JS renderer's deterministic noise, bit for bit: `fract(sin(seed·12.9898)·43758.5453)`.
pub fn noise(seed: f64) -> f64 {
    let v = (seed * 12.9898).sin() * 43758.5453;
    v - v.floor()
}

/// Layers whose output the daemon cannot draw at all. A theme with one of these
/// is left to the app's own renderer. A video is not listed: whether this
/// Windows can read it shows only on opening it (`Renderer::prepare_videos`).
pub fn unsupported_reason(theme: &ThemeDocument) -> Option<String> {
    for layer in theme.layers.iter().filter(|l| l.visible) {
        if layer.kind == "capture" {
            return Some("screen capture layer".into());
        }
    }
    None
}

/// The video file a layer plays, as a picture or as a mask.
pub fn video_asset(layer: &Layer) -> Option<String> {
    let c = &layer.content;
    let kind = match layer.kind.as_str() {
        "media" => c.text("kind", ""),
        "mask" if c.text("source", "") == "file" => c.text("assetKind", ""),
        _ => return None,
    };
    let path = c.text("assetPath", "");
    (!path.is_empty() && (kind == "video" || is_video_path(&path))).then_some(path)
}

pub fn is_video_path(path: &str) -> bool {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    matches!(ext.as_str(), "mp4" | "webm" | "mov" | "m4v" | "mkv" | "avi" | "ogv")
}
