//! Draws a saved theme in the daemon, so the panel keeps playing with no
//! WebView behind it. A port of the frontend's `frameRenderer.ts`: the same
//! three passes (each layer on its own surface, then masks and corrections
//! reaching into the surfaces their scope names, then everything bottom to
//! top over black), then the display rotation.

mod animation;
mod canvas;
mod feed;
mod layers;
mod material;
pub use layers::Language;
mod media;
mod text;
pub mod theme;
pub mod video;
#[cfg(windows)]
mod video_mf;

use std::collections::{HashMap, VecDeque};
use std::f32::consts::PI;
use std::path::{Path, PathBuf};
use std::time::Instant;

use tiny_skia::{
    Color, FillRule, Mask, MaskType, Path as SkPath, PathBuilder, Pixmap, Rect, Transform,
};

use crate::telemetry::TelemetrySnapshot;
use canvas::{blur, premultiply, unpremultiply, Surface};
use media::{Channel, MediaCache};
use text::Fonts;
use theme::{fit_rect, Content, Layer, ThemeDocument};

pub const SIZE: u32 = 320;
pub const THEME_FILE: &str = "theme.json";

/// One second of each metric, two minutes back: what graphs draw from.
pub struct History {
    samples: HashMap<&'static str, VecDeque<Option<f32>>>,
    last: Option<Instant>,
    /// Bumped on every sample, so a graph knows when to redraw.
    pub version: u64,
}

pub const HISTORY_LENGTH: usize = 120;

impl History {
    pub fn new() -> Self {
        Self { samples: HashMap::new(), last: None, version: 0 }
    }

    /// Records a sample when a second has passed since the last one.
    pub fn record(&mut self, snapshot: Option<&TelemetrySnapshot>) {
        if self.last.is_some_and(|t| t.elapsed().as_millis() < 1000) {
            return;
        }
        self.last = Some(Instant::now());
        self.version += 1;
        for def in layers::METRICS {
            let q = self.samples.entry(def.key).or_default();
            q.push_back(layers::metric_value(snapshot, def.key));
            while q.len() > HISTORY_LENGTH {
                q.pop_front();
            }
        }
    }

    pub fn samples(&self, key: &str) -> Vec<Option<f32>> {
        self.samples.get(key).map(|q| q.iter().copied().collect()).unwrap_or_default()
    }
}

#[derive(Clone, Default)]
pub struct AudioInput {
    /// 1 when no layer reacts to sound, 0 when one does but nothing is captured.
    pub level: f32,
    pub bands: Vec<f32>,
    pub active: bool,
}

/// Which readings a theme asks for. The graphics card is asked only when one of
/// its own is shown.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct Sensors {
    pub gpu: bool,
}

pub struct Inputs<'a> {
    pub telemetry: Option<&'a TelemetrySnapshot>,
    pub history: &'a History,
    pub audio: AudioInput,
}

pub struct Renderer {
    theme: ThemeDocument,
    rotation: u16,
    language: layers::Language,
    fonts: Fonts,
    media: MediaCache,
    /// Capture layers by id.
    feeds: HashMap<String, feed::Feed>,
    anims: HashMap<String, animation::AnimState>,
    pool: Vec<Pixmap>,
    /// Which pooled surfaces were drawn on, so blank ones skip compositing.
    touched: Vec<bool>,
    /// Finished mask per mask layer, keyed by everything that shapes it.
    masks: HashMap<String, (String, Mask)>,
    /// Layers that only change now and then, kept as drawn, keyed by what they show.
    baked: HashMap<String, (String, Pixmap)>,
    /// What `out` was drawn from, while nothing in the theme moves by itself.
    shown: Option<Vec<String>>,
    frame: Vec<u8>,
    out: Vec<u8>,
}

impl Renderer {
    pub fn new(theme: ThemeDocument, dir: &Path, rotation: u16) -> Self {
        let mut media = MediaCache::new(dir);
        for layer in theme.layers.iter().filter(|l| l.visible) {
            let asset = layer.content.text("assetPath", "");
            if !asset.is_empty() {
                media.announce(&asset, layer.transform.width, layer.transform.height, &layer.transform.fit);
            }
        }
        Self {
            theme,
            rotation: rotation % 360 / 90 * 90,
            language: layers::Language::English,
            // Themes live in <data>/themes/<id>; the user's fonts in <data>/fonts.
            fonts: Fonts::with_user_fonts(dir.parent().and_then(|themes| themes.parent()).map(|data| data.join("fonts")).as_deref()),
            media,
            feeds: HashMap::new(),
            anims: HashMap::new(),
            pool: Vec::new(),
            touched: Vec::new(),
            masks: HashMap::new(),
            baked: HashMap::new(),
            shown: None,
            frame: vec![0; (SIZE * SIZE * 4) as usize],
            out: vec![0; (SIZE * SIZE * 4) as usize],
        }
    }

    /// Reads `theme.json` from a theme's directory.
    pub fn load(dir: &Path, rotation: u16) -> Result<Self, String> {
        let file = dir.join(THEME_FILE);
        let text = std::fs::read_to_string(&file).map_err(|e| format!("cannot read {}: {e}", file.display()))?;
        let theme: ThemeDocument = serde_json::from_str(&text).map_err(|e| format!("theme.json: {e}"))?;
        Ok(Self::new(theme, dir, rotation))
    }

    /// Names days and months in the app's language; English until set.
    pub fn set_language(&mut self, language: layers::Language) {
        self.language = language;
        self.baked.clear();
        self.shown = None;
    }

    pub fn theme(&self) -> &ThemeDocument {
        &self.theme
    }

    /// Gets every video of the theme ready to play. Fails when one of them
    /// cannot be read here: a format this Windows has no decoder for, or no
    /// Media Foundation at all. The app then draws the theme.
    pub fn prepare_videos(&mut self, deadline: Instant) -> Result<(), String> {
        for layer in self.theme.layers.iter().filter(|l| l.visible) {
            let Some(asset) = theme::video_asset(layer) else { continue };
            let Some(target) = video::Target::of(layer) else { continue };
            // A video has no alpha of its own, so as a mask only brightness can cut.
            let alpha = layer.kind == "media" || layer.content.text("channel", "luminance") == "alpha";
            let channel = if alpha { Channel::Colour } else { Channel::Luminance };
            self.media
                .prepare_video(&layer.id, &asset, target, channel, deadline)
                .map_err(|e| format!("video {asset}: {e}"))?;
        }
        Ok(())
    }

    /// Starts taking pictures for the capture layers.
    pub fn start_captures(&mut self) {
        for layer in self.theme.layers.iter().filter(|l| l.visible && l.kind == "capture") {
            if let Some(feed) = feed::Feed::of(layer) {
                self.feeds.insert(layer.id.clone(), feed);
            }
        }
    }

    pub fn uses_audio(&self) -> bool {
        self.theme
            .layers
            .iter()
            .any(|l| l.visible && l.kind == "animation" && animation::Config::read(l).uses_audio())
    }

    /// The sensors the theme shows; `None` when it shows none.
    pub fn sensors(&self) -> Option<Sensors> {
        let mut found: Option<Sensors> = None;
        for layer in self.theme.layers.iter().filter(|l| l.visible) {
            let (cpu, gpu) = match layer.kind.as_str() {
                "metrics" => {
                    let gpu = layer.content.text("metric", "cpu_usage").starts_with("gpu");
                    (!gpu, gpu)
                }
                "animation" => {
                    let driver = animation::Config::read(layer).driver(layer);
                    let gpu = driver.is_some_and(|key| key.starts_with("gpu"));
                    (driver.is_some() && !gpu, gpu)
                }
                "text" => {
                    let text = layer.content.text("text", "").to_ascii_uppercase();
                    (text.contains("{CPU"), text.contains("{GPU"))
                }
                _ => (false, false),
            };
            if cpu || gpu {
                found.get_or_insert_default().gpu |= gpu;
            }
        }
        found
    }

    /// Draws the frame at `ms` of playback; returns 320 × 320 RGBA. A theme
    /// that shows the same as last time is not drawn again.
    pub fn render(&mut self, ms: f64, inputs: &Inputs) -> &[u8] {
        let layers = std::mem::take(&mut self.theme.layers);
        let mut keys: Vec<Option<String>> = layers.iter().map(|l| if l.visible { self.bake_key(l, ms, inputs) } else { Some(String::new()) }).collect();
        let shown: Option<Vec<String>> = keys.iter().cloned().collect();
        if shown.is_some() && shown == self.shown {
            self.theme.layers = layers;
            return &self.out;
        }
        self.shown = shown;
        let mut drawn: Vec<(usize, Option<usize>)> = Vec::new();
        let mut used = 0;
        for (i, layer) in layers.iter().enumerate() {
            if !layer.visible {
                continue;
            }
            if layer.kind == "mask" || layer.kind == "correction" {
                drawn.push((i, None));
                continue;
            }
            if self.pool.len() <= used {
                self.pool.push(Pixmap::new(SIZE, SIZE).unwrap());
                self.touched.push(true);
            }
            let mut pm = std::mem::replace(&mut self.pool[used], Pixmap::new(1, 1).unwrap());
            let key = keys[i].take();
            let cached = key.as_ref().and_then(|k| self.baked.get(&layer.id).filter(|(held, _)| held == k));
            if let Some((_, baked)) = cached {
                // Copied, not shared: masks and corrections paint onto the pooled surface.
                pm.data_mut().copy_from_slice(baked.data());
                self.touched[used] = true;
            } else {
                if self.touched[used] {
                    pm.fill(Color::TRANSPARENT);
                }
                self.draw_layer(&mut pm, layer, ms, inputs);
                self.touched[used] = pm.pixels().iter().any(|p| p.alpha() != 0);
                match key {
                    Some(k) => {
                        self.baked.insert(layer.id.clone(), (k, pm.clone()));
                    }
                    None => {
                        self.baked.remove(&layer.id);
                    }
                }
            }
            self.pool[used] = pm;
            drawn.push((i, Some(used)));
            used += 1;
        }
        self.theme.layers = layers;

        for index in 0..drawn.len() {
            let layer = self.theme.layers[drawn[index].0].clone();
            if layer.kind == "mask" {
                self.apply_mask(&drawn, index, &layer, ms);
            } else if layer.kind == "correction" {
                self.apply_correction(&drawn, index, &layer);
            }
        }

        // Source-over, bottom to top, onto black.
        let frame = &mut self.frame;
        for px in frame.chunks_exact_mut(4) {
            px.copy_from_slice(&[0, 0, 0, 255]);
        }
        for &(_, surface) in &drawn {
            let Some(s) = surface else { continue };
            if !self.touched[s] {
                continue;
            }
            for (dst, src) in frame.chunks_exact_mut(4).zip(self.pool[s].data().chunks_exact(4)) {
                let a = src[3] as u32;
                if a == 0 {
                    continue;
                }
                if a == 255 {
                    dst[..3].copy_from_slice(&src[..3]);
                    continue;
                }
                let k = 255 - a;
                for c in 0..3 {
                    dst[c] = (src[c] as u32 + (dst[c] as u32 * k + 127) / 255).min(255) as u8;
                }
            }
        }

        // Display rotation: a pure permutation of pixels, so nothing is resampled.
        let n = SIZE as usize;
        match self.rotation {
            0 => self.out.copy_from_slice(frame),
            r => {
                let src: &[u32] = bytemuck_u32(frame);
                let dst: &mut [u32] = bytemuck_u32_mut(&mut self.out);
                for y in 0..n {
                    for x in 0..n {
                        // Where the source pixel (x, y) lands after turning clockwise by r.
                        let (dx, dy) = match r {
                            90 => (n - 1 - y, x),
                            180 => (n - 1 - x, n - 1 - y),
                            _ => (y, n - 1 - x),
                        };
                        dst[dy * n + dx] = src[y * n + x];
                    }
                }
            }
        }
        &self.out
    }

    /// What a layer's picture depends on, when that changes rarely enough to
    /// keep the drawing; `None` for layers that change every frame.
    fn bake_key(&mut self, layer: &Layer, ms: f64, inputs: &Inputs) -> Option<String> {
        let c = &layer.content;
        let own = format!("{}|{:?}", serde_json::Value::Object(c.clone()), layer.transform);
        match layer.kind.as_str() {
            "text" => Some(format!("{own}|{}", layers::resolve_text(&c.text("text", ""), inputs.telemetry, self.language))),
            "metrics" => {
                let value = layers::metric_value(inputs.telemetry, &c.text("metric", "cpu_usage"));
                let style = c.text("style", "circular");
                let graph = style == "graph" || style == "oscilloscope";
                Some(format!("{own}|{value:?}|{}", if graph { inputs.history.version } else { 0 }))
            }
            "media" => {
                let (speed, looping) = (c.num("speed", 1.0), c.not_false("loop"));
                let frame = if theme::video_asset(layer).is_some() {
                    self.media.track(&layer.id)?.frame_at(ms, speed, looping)
                } else {
                    self.media.get(&c.text("assetPath", "")).frame_at(ms, speed, looping)
                };
                Some(format!("{own}|{frame}|{:?}", layers::glitch_tick(c, ms)))
            }
            "capture" => Some(format!("{own}|{}", self.feeds.get(&layer.id).map_or(0, |feed| feed.look().0))),
            "mask" => Some(format!("{own}|{}", self.mask_frame(layer, ms))),
            "correction" => Some(own),
            _ => None,
        }
    }

    fn layer_transform(layer: &Layer) -> Transform {
        let t = &layer.transform;
        let mut m = Transform::from_translate(t.x + t.width / 2.0, t.y + t.height / 2.0);
        if t.rotation != 0.0 {
            m = m.pre_rotate(t.rotation);
        }
        m.pre_translate(-t.width / 2.0, -t.height / 2.0)
    }

    fn draw_layer(&mut self, pm: &mut Pixmap, layer: &Layer, ms: f64, inputs: &Inputs) {
        let t = &layer.transform;
        let opacity = t.opacity.clamp(0.0, 1.0);
        if opacity <= 0.0 || t.width <= 0.0 || t.height <= 0.0 {
            return;
        }
        let base = Self::layer_transform(layer);
        {
            let mut s = Surface { pm, base, w: t.width, h: t.height };
            match layer.kind.as_str() {
                "text" => layers::draw_text(&mut s, &mut self.fonts, layer, inputs, self.language),
                "media" => layers::draw_media(&mut s, &mut self.media, layer, ms),
                "capture" => {
                    if let Some(picture) = self.feeds.get(&layer.id).and_then(|feed| feed.look().1) {
                        let (tx, ty, tw, th) = fit_rect(picture.width() as f32, picture.height() as f32, t.width, t.height, &t.fit);
                        s.draw_scaled(&picture, tx, ty, tw, th, 1.0, true);
                    }
                }
                "metrics" => layers::draw_metrics(&mut s, &mut self.fonts, layer, inputs),
                "animation" => {
                    let state = self.anims.entry(layer.id.clone()).or_default();
                    animation::draw(&mut s, &mut self.fonts, state, layer, ms, inputs);
                }
                _ => {}
            }
        }
        // Everything is clipped to the layer's box, as the frontend clips.
        if let Some(rect) = Rect::from_xywh(0.0, 0.0, t.width, t.height) {
            let covers = t.rotation == 0.0 && t.x <= 0.0 && t.y <= 0.0 && t.x + t.width >= SIZE as f32 && t.y + t.height >= SIZE as f32;
            if !covers {
                let mut clip = Mask::new(SIZE, SIZE).unwrap();
                clip.fill_path(&PathBuilder::from_rect(rect), FillRule::Winding, true, base);
                pm.apply_mask(&clip);
            }
        }
        if opacity < 1.0 {
            canvas::fade(pm, opacity);
        }
    }

    fn scope_targets(drawn: &[(usize, Option<usize>)], layers: &[Layer], index: usize, scope: &str, target: &str) -> Vec<usize> {
        let below: Vec<(usize, usize)> = drawn[..index].iter().filter_map(|&(i, s)| s.map(|s| (i, s))).collect();
        let above: Vec<(usize, usize)> = drawn[index + 1..].iter().filter_map(|&(i, s)| s.map(|s| (i, s))).collect();
        match scope {
            "above-all" => above.into_iter().map(|e| e.1).collect(),
            "below-one" => below.into_iter().rev().find(|e| layers[e.0].id == target).map(|e| vec![e.1]).unwrap_or_default(),
            "above-one" => above.into_iter().find(|e| layers[e.0].id == target).map(|e| vec![e.1]).unwrap_or_default(),
            _ => below.into_iter().map(|e| e.1).collect(),
        }
    }

    /// Which frame of its file a mask shows at `ms`; 0 for a shape.
    fn mask_frame(&mut self, layer: &Layer, ms: f64) -> usize {
        let c = &layer.content;
        let asset = c.text("assetPath", "");
        if c.text("source", "") != "file" || asset.is_empty() {
            return 0;
        }
        let (speed, looping) = (c.num("speed", 1.0), c.not_false("loop"));
        if theme::video_asset(layer).is_some() {
            self.media.track(&layer.id).map_or(0, |track| track.frame_at(ms, speed, looping))
        } else {
            self.media.get(&asset).frame_at(ms, speed, looping)
        }
    }

    fn apply_mask(&mut self, drawn: &[(usize, Option<usize>)], index: usize, layer: &Layer, ms: f64) {
        let c = &layer.content;
        let source = c.text("source", "");
        if source != "shape" && source != "file" {
            return;
        }
        let asset = c.text("assetPath", "");
        if source == "file" && asset.is_empty() {
            return;
        }
        let scope = c.text("scope", "below-all");
        let targets = Self::scope_targets(drawn, &self.theme.layers, index, &scope, &c.text("targetId", ""));
        if targets.is_empty() {
            return;
        }

        let t = &layer.transform;
        let (w, h) = (t.width, t.height);
        let is_video = theme::video_asset(layer).is_some();
        let frame_index = self.mask_frame(layer, ms);
        let key = format!("{}|{:?}|{frame_index}", serde_json::Value::Object(c.clone()), t);
        if let Some((held, mask)) = self.masks.get(&layer.id) {
            if *held == key {
                let mask = mask.clone();
                for target in targets {
                    self.pool[target].apply_mask(&mask);
                }
                return;
            }
        }
        let base = Self::layer_transform(layer);
        let mut shape = Pixmap::new(SIZE, SIZE).unwrap();
        {
            let mut s = Surface { pm: &mut shape, base, w, h };
            if is_video {
                if let Some(track) = self.media.track(&layer.id) {
                    let (sw, sh) = track.size();
                    let (tx, ty, tw, th) = fit_rect(sw, sh, w, h, &t.fit);
                    s.draw_scaled(track.frame(frame_index), tx, ty, tw, th, 1.0, true);
                }
            } else if source == "file" {
                let channel = if c.text("channel", "luminance") == "alpha" { Channel::Colour } else { Channel::Luminance };
                if let Some((sw, sh)) = self.media.get(&asset).size() {
                    let frame = frame_index;
                    let (tx, ty, tw, th) = fit_rect(sw as f32, sh as f32, w, h, &t.fit);
                    if let Some(pm) = self.media.sized(&asset, frame, tw.round().max(1.0) as u32, th.round().max(1.0) as u32, channel) {
                        let pm = pm.clone();
                        s.draw_scaled(&pm, tx, ty, tw, th, 1.0, true);
                    }
                }
            } else if let Some(path) = mask_shape(c, w, h) {
                s.fill(&path, Color::WHITE, 1.0);
            }
        }
        let softness = c.clamped("softness", 0.0, 1.0, 0.15);
        let radius = softness * w.min(h) * 0.25;
        if radius > 0.5 {
            // CSS blur(r) is a Gaussian with σ = r.
            blur(&mut shape, radius);
        }
        if c.flag("invert") {
            for p in shape.pixels_mut() {
                let a = 255 - p.alpha();
                *p = tiny_skia::PremultipliedColorU8::from_rgba(a, a, a, a).unwrap();
            }
        }
        let mut mask = Mask::from_pixmap(shape.as_ref(), MaskType::Alpha);
        let opacity = t.opacity.clamp(0.0, 1.0);
        if opacity < 1.0 {
            // destination-in at globalAlpha a keeps dst·(1 − a + a·mask).
            for v in mask.data_mut() {
                *v = ((1.0 - opacity) * 255.0 + opacity * *v as f32).round() as u8;
            }
        }
        for target in targets {
            self.pool[target].apply_mask(&mask);
        }
        self.masks.insert(layer.id.clone(), (key, mask));
    }

    fn apply_correction(&mut self, drawn: &[(usize, Option<usize>)], index: usize, layer: &Layer) {
        let c = &layer.content;
        let brightness = c.clamped("brightness", 0.0, 2.0, 1.0);
        let contrast = c.clamped("contrast", 0.0, 2.0, 1.0);
        let saturation = c.clamped("saturation", 0.0, 2.0, 1.0);
        let hue = c.clamped("hue", -180.0, 180.0, 0.0);
        if brightness == 1.0 && contrast == 1.0 && saturation == 1.0 && hue == 0.0 {
            return;
        }
        let targets = Self::scope_targets(drawn, &self.theme.layers, index, &c.text("scope", "below-all"), &c.text("targetId", ""));
        let sat = saturate_matrix(saturation);
        let rot = hue_matrix(hue);
        for target in targets {
            for p in self.pool[target].pixels_mut() {
                if p.alpha() == 0 {
                    continue;
                }
                let mut v = unpremultiply(*p);
                for ch in 0..3 {
                    // brightness, then contrast, each clamped like the CSS filter chain.
                    let x = (v[ch] / 255.0 * brightness).clamp(0.0, 1.0);
                    v[ch] = ((x - 0.5) * contrast + 0.5).clamp(0.0, 1.0);
                }
                let s = mul(&sat, [v[0], v[1], v[2]]).map(|x| x.clamp(0.0, 1.0));
                let r = mul(&rot, s).map(|x| x.clamp(0.0, 1.0));
                *p = premultiply([r[0] * 255.0, r[1] * 255.0, r[2] * 255.0, v[3]]);
            }
        }
    }
}

fn bytemuck_u32(bytes: &[u8]) -> &[u32] {
    let (head, body, tail) = unsafe { bytes.align_to::<u32>() };
    assert!(head.is_empty() && tail.is_empty(), "frame buffer is not u32-aligned");
    body
}

fn bytemuck_u32_mut(bytes: &mut [u8]) -> &mut [u32] {
    let (head, body, tail) = unsafe { bytes.align_to_mut::<u32>() };
    assert!(head.is_empty() && tail.is_empty(), "frame buffer is not u32-aligned");
    body
}

fn mul(m: &[[f32; 3]; 3], v: [f32; 3]) -> [f32; 3] {
    [
        m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
        m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
        m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
    ]
}

/// The Filter Effects `saturate` matrix.
fn saturate_matrix(s: f32) -> [[f32; 3]; 3] {
    [
        [0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s],
        [0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s],
        [0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s],
    ]
}

/// The Filter Effects `hue-rotate` matrix.
fn hue_matrix(deg: f32) -> [[f32; 3]; 3] {
    let (sin, cos) = (deg * PI / 180.0).sin_cos();
    [
        [0.213 + cos * 0.787 - sin * 0.213, 0.715 - cos * 0.715 - sin * 0.715, 0.072 - cos * 0.072 + sin * 0.928],
        [0.213 - cos * 0.213 + sin * 0.143, 0.715 + cos * 0.285 + sin * 0.140, 0.072 - cos * 0.072 - sin * 0.283],
        [0.213 - cos * 0.213 - sin * 0.787, 0.715 - cos * 0.715 + sin * 0.715, 0.072 + cos * 0.928 + sin * 0.072],
    ]
}

/// The mask's own shape in layer-local coordinates.
fn mask_shape(c: &serde_json::Map<String, serde_json::Value>, w: f32, h: f32) -> Option<SkPath> {
    let shape = c.text("shape", "circle");
    match shape.as_str() {
        "rectangle" => {
            let r = (c.clamped("radius", 0.0, 1.0, 0.5) * w.min(h) / 2.0).min(w.min(h) / 2.0);
            round_rect(w, h, r)
        }
        "triangle" => canvas::polyline(&[(w / 2.0, 0.0), (w, h), (0.0, h)], true),
        "polygon" | "star" => {
            let corners = c.clamped("points", 3.0, 12.0, 6.0).round().max(3.0) as usize;
            let star = shape == "star";
            let inner = c.clamped("innerRadius", 0.1, 0.9, 0.5);
            let steps = if star { corners * 2 } else { corners };
            let pts: Vec<(f32, f32)> = (0..steps)
                .map(|step| {
                    let angle = step as f32 / steps as f32 * PI * 2.0 - PI / 2.0;
                    let k = if star && step % 2 == 1 { inner } else { 1.0 };
                    (w / 2.0 + angle.cos() * w / 2.0 * k, h / 2.0 + angle.sin() * h / 2.0 * k)
                })
                .collect();
            canvas::polyline(&pts, true)
        }
        _ => Rect::from_xywh(0.0, 0.0, w, h).map(PathBuilder::from_oval).flatten(),
    }
}

fn round_rect(w: f32, h: f32, r: f32) -> Option<SkPath> {
    if r <= 0.0 {
        return Rect::from_xywh(0.0, 0.0, w, h).map(PathBuilder::from_rect);
    }
    let k = 0.552_284_8 * r;
    let mut pb = PathBuilder::new();
    pb.move_to(r, 0.0);
    pb.line_to(w - r, 0.0);
    pb.cubic_to(w - r + k, 0.0, w, r - k, w, r);
    pb.line_to(w, h - r);
    pb.cubic_to(w, h - r + k, w - r + k, h, w - r, h);
    pb.line_to(r, h);
    pb.cubic_to(r - k, h, 0.0, h - r + k, 0.0, h - r);
    pb.line_to(0.0, r);
    pb.cubic_to(0.0, r - k, r - k, 0.0, r, 0.0);
    pb.close();
    pb.finish()
}

/// The directory a theme id lives in, under the app's data directory.
pub fn theme_dir(app_data: &Path, id: &str) -> Option<PathBuf> {
    let ok = !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    ok.then(|| app_data.join("themes").join(id))
}


#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn layer(id: &str, kind: &str, x: f32, y: f32, w: f32, h: f32, content: serde_json::Value) -> serde_json::Value {
        json!({ "id": id, "type": kind, "visible": true,
                "transform": { "x": x, "y": y, "width": w, "height": h, "rotation": 0, "opacity": 1, "fit": "contain" },
                "content": content })
    }

    fn theme(layers: Vec<serde_json::Value>) -> ThemeDocument {
        serde_json::from_value(json!({ "id": "test", "layers": layers })).unwrap()
    }

    fn telemetry() -> TelemetrySnapshot {
        TelemetrySnapshot { cpu_usage: 42.0, cpu_temp: 55.0, cpu_freq: 4200.0, ..Default::default() }
    }

    fn out_dir() -> Option<PathBuf> {
        std::env::var_os("AIO_RENDER_OUT").map(PathBuf::from)
    }

    fn save(name: &str, rgba: &[u8]) {
        if let Some(dir) = out_dir() {
            let _ = std::fs::create_dir_all(&dir);
            image::save_buffer(dir.join(format!("{name}.png")), rgba, SIZE, SIZE, image::ColorType::Rgba8).unwrap();
        }
    }

    /// Renders a frame per preset and a mixed theme; times them. Set
    /// AIO_RENDER_OUT to a folder to look at the pictures.
    #[test]
    fn renders_every_layer_kind() {
        let snap = telemetry();
        let mut history = History::new();
        history.record(Some(&snap));
        let dir = std::env::temp_dir();
        {
            let t = theme(vec![layer("a", "text", 0.0, 0.0, 320.0, 320.0, json!({ "text": "" }))]);
            let mut r = Renderer::new(t, &dir, 0);
            let inputs = Inputs { telemetry: Some(&snap), history: &history, audio: AudioInput::default() };
            r.render(0.0, &inputs);
            let began = Instant::now();
            for _ in 0..100 { r.render(0.0, &inputs); }
            println!("empty layer: {:.3} ms", began.elapsed().as_secs_f64() * 10.0);
        }
        let presets = ["matrix", "starfield", "waves", "bars", "orbit", "ripples", "aurora", "lava", "harmonograph", "life", "boids", "snow"];
        for preset in presets.into_iter().chain(material::PRESETS) {
            let t = theme(vec![layer("a", "animation", 0.0, 0.0, 320.0, 320.0, json!({ "preset": preset }))]);
            let mut r = Renderer::new(t, &dir, 0);
            let inputs = Inputs { telemetry: Some(&snap), history: &history, audio: AudioInput { level: 1.0, ..Default::default() } };
            let mut times: Vec<f64> = (0..180)
                .map(|f| {
                    let began = Instant::now();
                    r.render(1000.0 + f as f64 * 33.4, &inputs);
                    began.elapsed().as_secs_f64() * 1000.0
                })
                .collect();
            times.sort_by(f64::total_cmp);
            println!("{preset:>13}: median {:.2} ms, 95% under {:.2} ms", times[90], times[171]);
            let rgba = r.render(7045.0, &inputs).to_vec();
            assert!(rgba.chunks_exact(4).any(|p| p[0] > 20 || p[1] > 20 || p[2] > 20), "{preset} drew nothing");
            save(preset, &rgba);
        }

        let t = theme(vec![
            layer("bg", "animation", 0.0, 0.0, 320.0, 320.0, json!({ "preset": "aurora" })),
            layer("ring", "metrics", 60.0, 60.0, 200.0, 200.0, json!({ "metric": "cpu_temp", "style": "circular", "thickness": 14 })),
            layer("clock", "text", 0.0, 10.0, 320.0, 50.0, json!({ "text": "{HH:MM} CPU {CPU}%", "fontSize": 28, "bold": true })),
            layer("bar", "metrics", 20.0, 280.0, 280.0, 24.0, json!({ "metric": "cpu_usage", "style": "bar", "thickness": 10 })),
            layer("m", "mask", 10.0, 10.0, 300.0, 300.0, json!({ "source": "shape", "shape": "circle", "softness": 0.1, "scope": "below-all" })),
            layer("c", "correction", 0.0, 0.0, 320.0, 320.0, json!({ "hue": 40, "saturation": 1.3, "scope": "below-all" })),
        ]);
        let mut r = Renderer::new(t, &dir, 90);
        let inputs = Inputs { telemetry: Some(&snap), history: &history, audio: AudioInput { level: 1.0, ..Default::default() } };
        r.render(0.0, &inputs);
        let began = Instant::now();
        let rgba = r.render(1500.0, &inputs).to_vec();
        println!("mixed theme: {:.2} ms", began.elapsed().as_secs_f64() * 1000.0);
        save("mixed", &rgba);
        // The circle mask keeps the corners black.
        assert_eq!(&rgba[0..3], &[0, 0, 0]);
    }

    /// At 30 frames a second a material moves once in every frame.
    #[test]
    fn materials_move_every_frame() {
        let history = History::new();
        let inputs = Inputs { telemetry: None, history: &history, audio: AudioInput::default() };
        let t = theme(vec![layer("a", "animation", 0.0, 0.0, 320.0, 320.0, json!({ "preset": "shaft" }))]);
        let mut r = Renderer::new(t, &std::env::temp_dir(), 0);
        let mut last = Vec::new();
        for f in 0..60 {
            let frame = r.render(1000.0 + f as f64 * 1000.0 / 30.0, &inputs);
            assert!(frame != last.as_slice(), "frame {f} repeats");
            last = frame.to_vec();
        }
    }

    /// The clock starts with the theme, which stays up for weeks: a phase kept in
    /// an f32 moved in half the frames after one week and a quarter after two.
    #[test]
    fn animations_stay_smooth_for_weeks() {
        let history = History::new();
        let inputs = Inputs { telemetry: None, history: &history, audio: AudioInput::default() };
        let weeks = 60.0 * 24.0 * 3600.0 * 1000.0;
        for preset in ["starfield", "waves", "bars", "orbit", "ripples", "aurora", "lava", "harmonograph", "snow"] {
            let t = theme(vec![layer("a", "animation", 0.0, 0.0, 320.0, 320.0, json!({ "preset": preset }))]);
            let mut r = Renderer::new(t, &std::env::temp_dir(), 0);
            let mut last = Vec::new();
            for f in 0..30 {
                let frame = r.render(weeks + f as f64 * 1000.0 / 30.0, &inputs);
                assert!(frame != last.as_slice(), "{preset}: frame {f} repeats");
                last = frame.to_vec();
            }
        }
    }

    fn drawn(renderer: &mut Renderer, ms: f64, snap: &TelemetrySnapshot, history: &History) -> (bool, Vec<u8>) {
        let before = renderer.shown.take();
        renderer.shown = before.clone();
        let inputs = Inputs { telemetry: Some(snap), history, audio: AudioInput::default() };
        let out = renderer.render(ms, &inputs).to_vec();
        (before.is_none() || renderer.shown != before, out)
    }

    /// A theme that stands still is drawn once, and again when a reading, or
    /// anything else it shows, has changed.
    #[test]
    fn a_still_theme_is_drawn_only_when_it_changes() {
        let layers = || {
            vec![
                layer("t", "text", 0.0, 0.0, 320.0, 60.0, json!({ "text": "CPU {CPU}", "fontSize": 30 })),
                layer("r", "metrics", 60.0, 60.0, 200.0, 200.0, json!({ "metric": "cpu_usage", "style": "circular" })),
                layer("m", "mask", 10.0, 10.0, 300.0, 300.0, json!({ "source": "shape", "shape": "circle" })),
                layer("c", "correction", 0.0, 0.0, 320.0, 320.0, json!({ "hue": 40 })),
            ]
        };
        let history = History::new();
        let mut snap = telemetry();
        let mut r = Renderer::new(theme(layers()), &std::env::temp_dir(), 90);
        assert!(drawn(&mut r, 0.0, &snap, &history).0);
        assert!(!drawn(&mut r, 33.0, &snap, &history).0, "nothing had changed");
        snap.cpu_usage = 77.0;
        let (again, picture) = drawn(&mut r, 66.0, &snap, &history);
        assert!(again);
        let mut fresh = Renderer::new(theme(layers()), &std::env::temp_dir(), 90);
        assert!(picture == drawn(&mut fresh, 66.0, &snap, &history).1, "not what a first drawing gives");

        let mut moving = layers();
        moving.push(layer("a", "animation", 0.0, 0.0, 320.0, 320.0, json!({ "preset": "waves" })));
        let mut r = Renderer::new(theme(moving), &std::env::temp_dir(), 0);
        drawn(&mut r, 0.0, &snap, &history);
        assert!(drawn(&mut r, 33.0, &snap, &history).0, "an animation has to go on");
    }

    #[test]
    fn a_capture_is_drawn_when_the_screen_changes() {
        let t = theme(vec![layer("c", "capture", 0.0, 0.0, 160.0, 320.0, json!({ "source": "monitor" }))]);
        let mut r = Renderer::new(t, &std::env::temp_dir(), 0);
        r.feeds.insert("c".into(), feed::Feed::fake(|taken| if taken < 20 { 50 } else { 90 }));
        let (history, snap) = (History::new(), telemetry());
        let mut seen = vec![];
        let began = Instant::now();
        while seen.last() != Some(&90) && began.elapsed().as_secs() < 8 {
            let (again, picture) = drawn(&mut r, 0.0, &snap, &history);
            if again {
                // Fitted by the shape of the source, a square in the middle.
                assert_eq!(picture[(40 * 320 + 80) * 4], 0);
                // A picture that comes between the two looks is drawn twice.
                seen.push(picture[(160 * 320 + 80) * 4]);
                seen.dedup();
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert!(seen == [0, 50, 90] || seen == [50, 90], "{seen:?}");
    }

    #[test]
    fn a_theme_asks_only_for_the_sensors_it_shows() {
        let asked = |content: serde_json::Value, kind: &str| {
            Renderer::new(theme(vec![layer("a", kind, 0.0, 0.0, 320.0, 320.0, content)]), &std::env::temp_dir(), 0).sensors()
        };
        assert_eq!(asked(json!({ "text": "{HH:MM}" }), "text"), None);
        assert_eq!(asked(json!({ "text": "{cpu_temp}" }), "text"), Some(Sensors { gpu: false }));
        assert_eq!(asked(json!({ "text": "{CPU} {GPU_TEMP}" }), "text"), Some(Sensors { gpu: true }));
        assert_eq!(asked(json!({ "metric": "gpu_power" }), "metrics"), Some(Sensors { gpu: true }));
        assert_eq!(asked(json!({}), "metrics"), Some(Sensors { gpu: false }));
        assert_eq!(asked(json!({ "preset": "wax", "driver": "gpu_temp" }), "animation"), Some(Sensors { gpu: true }));
        assert_eq!(asked(json!({ "preset": "waves", "driver": "gpu_temp" }), "animation"), None);
    }

    /// A picture turned by 90° was squeezed to a single pixel and stretched back.
    #[test]
    fn a_turned_picture_keeps_its_detail() {
        let dir = std::env::temp_dir().join(format!("aio-turned-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        image::RgbaImage::from_fn(320, 320, |_, y| image::Rgba(if y < 160 { [255, 0, 0, 255] } else { [0, 0, 255, 255] })).save(dir.join("a.png")).unwrap();
        let mut picture = layer("p", "media", 0.0, 0.0, 320.0, 320.0, json!({ "assetPath": "a.png" }));
        picture["transform"]["rotation"] = json!(90);
        let history = History::new();
        let mut r = Renderer::new(theme(vec![picture]), &dir, 0);
        let out = r.render(0.0, &Inputs { telemetry: None, history: &history, audio: AudioInput::default() }).to_vec();
        let _ = std::fs::remove_dir_all(&dir);
        let at = |x: usize| &out[(160 * 320 + x) * 4..][..3];
        assert_eq!((at(40), at(280)), (&[0, 0, 255][..], &[255, 0, 0][..]));
    }

    #[test]
    fn text_tokens_resolve() {
        let snap = telemetry();
        let s = layers::resolve_text("CPU {cpu}% {CPU_TEMP}° GPU {GPU}", Some(&snap), layers::Language::English);
        assert_eq!(s, "CPU 42% 55° GPU —");
    }

    #[test]
    fn day_and_month_follow_the_language() {
        let en = layers::resolve_text("{DAY} {MONTH}", None, layers::Language::English);
        let ru = layers::resolve_text("{DAY} {MONTH}", None, layers::Language::Russian);
        assert!(en.is_ascii(), "{en}");
        assert!(!ru.is_ascii() && !ru.contains('{'), "{ru}");
        assert_eq!(layers::Language::from_code("RU"), layers::Language::Russian);
        assert_eq!(layers::Language::from_code("de"), layers::Language::English);
    }

    /// A clock a little taller than its box is cut at the edges, not dropped.
    #[test]
    fn a_line_taller_than_its_box_still_draws() {
        let history = History::new();
        let t = theme(vec![layer("t", "text", 0.0, 92.0, 320.0, 100.0, json!({ "text": "18:55", "fontSize": 84, "color": "#ffffff" }))]);
        let mut r = Renderer::new(t, &std::env::temp_dir(), 0);
        let inputs = Inputs { telemetry: None, history: &history, audio: AudioInput::default() };
        let rgba = r.render(0.0, &inputs);
        let lit = rgba.chunks(4).filter(|p| p[0] > 128).count();
        assert!(lit > 1000, "only {lit} lit pixels");
    }
}

#[cfg(test)]
mod breakdown {
    use super::*;
    use serde_json::json;

    #[test]
    fn cost_per_layer() {
        let snap = TelemetrySnapshot { cpu_usage: 42.0, cpu_temp: 55.0, ..Default::default() };
        let mut history = History::new();
        history.record(Some(&snap));
        let l = |id: &str, kind: &str, x: f32, y: f32, w: f32, h: f32, c: serde_json::Value| json!({ "id": id, "type": kind, "visible": true,
            "transform": { "x": x, "y": y, "width": w, "height": h, "rotation": 0, "opacity": 1, "fit": "contain" }, "content": c });
        let cases = vec![
            ("ring", l("ring", "metrics", 60.0, 60.0, 200.0, 200.0, json!({ "metric": "cpu_temp", "style": "circular", "thickness": 14 }))),
            ("clock", l("clock", "text", 0.0, 10.0, 320.0, 50.0, json!({ "text": "{HH:MM} CPU {CPU}%", "fontSize": 28, "bold": true }))),
            ("bar", l("bar", "metrics", 20.0, 280.0, 280.0, 24.0, json!({ "metric": "cpu_usage", "style": "bar", "thickness": 10 }))),
            ("mask", l("m", "mask", 10.0, 10.0, 300.0, 300.0, json!({ "source": "shape", "shape": "circle", "softness": 0.1 }))),
            ("correction", l("c", "correction", 0.0, 0.0, 320.0, 320.0, json!({ "hue": 40, "saturation": 1.3 }))),
        ];
        for (name, extra) in cases {
            let bg = l("bg", "text", 0.0, 0.0, 320.0, 320.0, json!({ "text": "x", "fontSize": 300 }));
            let t: ThemeDocument = serde_json::from_value(json!({ "id": "t", "layers": [bg, extra] })).unwrap();
            let mut r = Renderer::new(t, &std::env::temp_dir(), 0);
            let inputs = Inputs { telemetry: Some(&snap), history: &history, audio: AudioInput::default() };
            r.render(0.0, &inputs);
            let began = Instant::now();
            for _ in 0..50 { r.render(0.0, &inputs); }
            println!("{name:>11}: {:.3} ms", began.elapsed().as_secs_f64() * 1000.0 / 50.0);
        }
    }
}

#[cfg(test)]
mod file_render {
    use super::*;

    /// Renders the theme in AIO_RENDER_THEME to AIO_RENDER_PNG, with CPU at
    /// 42 % and 55 °C: for comparing against the app's own renderer.
    #[test]
    #[ignore]
    fn render_theme_file() {
        let dir = PathBuf::from(std::env::var("AIO_RENDER_THEME").expect("AIO_RENDER_THEME"));
        let out = PathBuf::from(std::env::var("AIO_RENDER_PNG").expect("AIO_RENDER_PNG"));
        let snap = TelemetrySnapshot { cpu_usage: 42.0, cpu_freq: 4200.0, cpu_temp: 55.0, ..Default::default() };
        let mut history = History::new();
        history.record(Some(&snap));
        let mut r = Renderer::load(&dir, 0).unwrap();
        let inputs = Inputs { telemetry: Some(&snap), history: &history, audio: AudioInput { level: 1.0, ..Default::default() } };
        let rgba = r.render(0.0, &inputs).to_vec();
        image::save_buffer(out, &rgba, SIZE, SIZE, image::ColorType::Rgba8).unwrap();
    }
}

#[cfg(test)]
mod video_layers {
    use super::video::tests::{folder, whole_panel, Fake};
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    fn renderer(dir: &Path, layers: serde_json::Value) -> Renderer {
        let theme = serde_json::from_value(json!({ "id": "test", "layers": layers })).unwrap();
        Renderer::new(theme, dir, 0)
    }

    fn layer(id: &str, kind: &str, x: f32, w: f32, content: serde_json::Value) -> serde_json::Value {
        json!({ "id": id, "type": kind, "transform": { "x": x, "y": 0, "width": w, "height": 320, "fit": "cover" }, "content": content })
    }

    /// Gives layer `id` a made-up video instead of a file.
    fn play(r: &mut Renderer, dir: &Path, id: &str, target: video::Target, channel: Channel, source: Fake) {
        let deadline = Instant::now() + Duration::from_secs(20);
        let copy = video::Copy::prepare(&dir.join("clip.mp4"), dir, &target, deadline, |_| Ok(Box::new(source))).unwrap();
        r.media.insert_track(id, video::Track::new(copy, channel).unwrap());
    }

    fn at(rgba: &[u8], x: usize, y: usize) -> [u8; 3] {
        let o = (y * SIZE as usize + x) * 4;
        [rgba[o], rgba[o + 1], rgba[o + 2]]
    }

    #[test]
    fn a_video_draws_and_cuts() {
        let (dir, _) = folder("draws");
        let history = History::new();
        let inputs = Inputs { telemetry: None, history: &history, audio: AudioInput::default() };
        let clip = json!({ "assetPath": "clip.mp4", "kind": "video" });

        let mut r = renderer(&dir, json!([layer("v", "media", 0.0, 320.0, clip)]));
        play(&mut r, &dir, "v", whole_panel(), Channel::Colour, Fake::new(320, 320, 10, 30.0));
        let first = r.render(0.0, &inputs).to_vec();
        let [red, green, _] = at(&first, 40, 160);
        assert!(red > green + 60, "left half red");
        std::thread::sleep(Duration::from_millis(500));
        assert!(at(r.render(300.0, &inputs), 280, 160)[1] > at(&first, 280, 160)[1] + 10, "it moves");

        // As a mask the same grey lets a layer through in part, and brighter
        // frames let through more.
        let text = layer("t", "metrics", 0.0, 320.0, json!({ "metric": "cpu_usage", "style": "bar", "thickness": 200 }));
        let mask = layer("m", "mask", 0.0, 320.0, json!({ "source": "file", "assetPath": "clip.mp4", "assetKind": "video", "softness": 0 }));
        let mut plain = renderer(&dir, json!([text]));
        let mut cut = renderer(&dir, json!([text, mask]));
        play(&mut cut, &dir, "m", whole_panel(), Channel::Luminance, Fake::new(320, 320, 10, 30.0));
        std::thread::sleep(Duration::from_millis(500));
        let sum = |rgba: &[u8]| rgba.chunks_exact(4).map(|p| p[0] as u64 + p[1] as u64 + p[2] as u64).sum::<u64>();
        let whole = sum(plain.render(0.0, &inputs));
        let dark = sum(cut.render(0.0, &inputs));
        let bright = sum(cut.render(300.0, &inputs));
        assert!(dark > 0 && dark < bright && bright < whole, "{dark} < {bright} < {whole}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A theme is refused with a reason the app can log, and only for a video
    /// that would be drawn.
    #[test]
    fn a_theme_with_an_unreadable_video_is_refused() {
        let (dir, _) = folder("theme");
        let theme = dir.join("data/themes/one");
        std::fs::create_dir_all(&theme).unwrap();
        std::fs::write(theme.join("clip.mp4"), b"not a video").unwrap();
        let clip = |visible: bool| {
            let mut l = layer("v", "media", 0.0, 320.0, json!({ "assetPath": "clip.mp4", "kind": "video" }));
            l["visible"] = json!(visible);
            json!([l])
        };
        let deadline = || Instant::now() + Duration::from_secs(20);
        let error = renderer(&theme, clip(true)).prepare_videos(deadline()).unwrap_err();
        assert!(error.starts_with("video clip.mp4: "), "{error}");
        assert!(renderer(&theme, clip(false)).prepare_videos(deadline()).is_ok());
        let shape = json!([layer("m", "mask", 0.0, 320.0, json!({ "source": "shape", "assetPath": "clip.mp4" }))]);
        assert!(renderer(&theme, shape).prepare_videos(deadline()).is_ok());
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// The point of the copy: a video costs a frame little more than a picture.
    #[test]
    fn video_frames_are_fast() {
        let (dir, _) = folder("fast");
        let history = History::new();
        let inputs = Inputs { telemetry: None, history: &history, audio: AudioInput::default() };
        let clip = json!({ "assetPath": "clip.mp4", "kind": "video" });
        let mut r = renderer(&dir, json!([layer("v", "media", 0.0, 320.0, clip)]));
        play(&mut r, &dir, "v", whole_panel(), Channel::Colour, Fake::new(640, 360, 90, 30.0));
        std::thread::sleep(Duration::from_millis(1500));
        let mut times: Vec<f64> = (0..180)
            .map(|f| {
                let began = Instant::now();
                r.render(f as f64 * 1000.0 / 30.0, &inputs);
                began.elapsed().as_secs_f64() * 1000.0
            })
            .collect();
        times.sort_by(f64::total_cmp);
        println!("video layer: median {:.2} ms, worst {:.2} ms", times[90], times[179]);
        assert!(times[90] < 33.0, "{:.1} ms a frame", times[90]);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
