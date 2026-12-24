//! The animation presets, ported from the frontend's
//! `drawAnimationLayer`, `drawAnimationPreset` and `proceduralEffects.ts`.
//!
//! The stateless presets are pure functions of the layer clock and match the
//! editor's drawing. Game of Life and the flock carry state between frames
//! and seed it randomly, so they look alike rather than identical.

use std::f32::consts::{PI, TAU};

use tiny_skia::{Color, LineCap, Pixmap, PremultipliedColorU8, Transform};

use super::canvas::{arc, circle, color_or, fade, parse_color, polyline, premultiply, Surface};
use super::material;
use super::text::{Align, Baseline, FontSpec, Fonts};
use super::theme::{noise, Content, Layer};
use super::Inputs;

type Rgb = [f32; 3];

pub struct Config {
    preset: String,
    color_css: String,
    color: Rgb,
    color2: Rgb,
    density: f32,
    speed: f32,
    scale: f32,
    reverse: bool,
    audio: bool,
    reaction: String,
    sensitivity: f32,
    rainbow: bool,
    trail: f32,
    wind: f32,
    detail: f32,
    smooth: bool,
}

const PRESETS: [&str; 12] = [
    "matrix", "starfield", "waves", "bars", "orbit", "ripples", "aurora", "lava", "harmonograph", "life", "boids", "snow",
];

fn default_color2(preset: &str) -> &'static str {
    match preset {
        "starfield" => "#7aa2ff",
        "waves" => "#7b5cff",
        "bars" => "#ff5ca8",
        "orbit" => "#ef476f",
        "ripples" => "#1b3b6f",
        "aurora" => "#7b5cff",
        "lava" => "#d6204e",
        "harmonograph" => "#ff5c7a",
        "life" => "#1f6b8f",
        "boids" => "#5ec8ff",
        "snow" => "#a9c8ff",
        _ => "#0b3d22",
    }
}

/// `rgbOf`: hex only, white for anything else. Alpha is ignored.
fn rgb_of(value: &str) -> Rgb {
    match value.trim().strip_prefix('#') {
        Some(_) => match parse_color(value) {
            Some(c) => [c.red() * 255.0, c.green() * 255.0, c.blue() * 255.0],
            None => [255.0; 3],
        },
        None => [255.0; 3],
    }
}

impl Config {
    pub fn read(layer: &Layer) -> Self {
        let c = &layer.content;
        let preset = c.text("preset", "matrix");
        let preset = if PRESETS.contains(&preset.as_str()) || material::PRESETS.contains(&preset.as_str()) { preset } else { "matrix".into() };
        let color_css = c.text("color", "#57d98a");
        let color2 = c.text("color2", default_color2(&preset));
        let reaction = c.text("reaction", "volume");
        Self {
            color: rgb_of(&color_css),
            color2: rgb_of(&color2),
            color_css,
            density: c.clamped("density", 0.1, 1.0, 0.6),
            speed: c.clamped("speed", 0.25, 4.0, 1.0),
            scale: c.clamped("scale", 0.5, 2.0, 1.0),
            reverse: c.text("direction", "forward") == "reverse",
            audio: c.text("audioSource", "none") == "system",
            reaction: if reaction == "spectrum" || reaction == "pulse" { reaction } else { "volume".into() },
            sensitivity: c.clamped("audioSensitivity", 0.5, 2.0, 1.0),
            rainbow: c.text("colorMode", "gradient") == "rainbow",
            trail: c.clamped("trail", 0.0, 0.97, 0.8),
            wind: c.clamped("wind", -1.0, 1.0, 0.0),
            detail: c.clamped("detail", 0.25, 1.0, 0.5),
            smooth: c.not_false("smooth"),
            preset,
        }
    }

    pub fn uses_audio(&self) -> bool {
        self.audio
    }

    /// The metric that drives this animation, if one does.
    pub fn driver(&self, layer: &Layer) -> Option<&'static str> {
        if !material::PRESETS.contains(&self.preset.as_str()) || self.audio {
            return None;
        }
        material::driver(layer)
    }
}

fn mix(a: Rgb, b: Rgb, t: f32) -> Rgb {
    [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

fn hue(h: f32) -> Rgb {
    let (s, l) = (0.85f32, 0.58f32);
    let k = |n: f32| (n + h * 12.0).rem_euclid(12.0);
    let a = s * l.min(1.0 - l);
    let f = |n: f32| l - a * (k(n) - 3.0).min(9.0 - k(n)).min(1.0).max(-1.0);
    [f(0.0) * 255.0, f(8.0) * 255.0, f(4.0) * 255.0]
}

/// `css()` truncates channels to integers.
fn col(rgb: Rgb) -> Color {
    Color::from_rgba8(rgb[0].clamp(0.0, 255.0) as u8, rgb[1].clamp(0.0, 255.0) as u8, rgb[2].clamp(0.0, 255.0) as u8, 255)
}

fn shade(cfg: &Config, t: f32) -> Rgb {
    if cfg.rainbow {
        return hue(t.rem_euclid(1.0));
    }
    mix(cfg.color2, cfg.color, t.clamp(0.0, 1.0))
}

const WHITE: Rgb = [255.0; 3];

/// `x` radians, wrapped to one turn.
fn turn(x: f64) -> f32 {
    x.rem_euclid(std::f64::consts::TAU) as f32
}

/// The part of `x` past the last whole number.
fn cycle(x: f64) -> f32 {
    x.rem_euclid(1.0) as f32
}

fn hash(n: f32) -> f32 {
    noise(n as f64) as f32
}

/// Fixed-tick clock: `ticksDue`.
#[derive(Default)]
struct Clock {
    last: f64,
    acc: f64,
}

impl Clock {
    fn at(t: f64) -> Self {
        Self { last: t, acc: 0.0 }
    }
    fn due(&mut self, timestamp: f64, rate: f64, max: u32) -> u32 {
        let dt = timestamp - self.last;
        self.last = timestamp;
        if dt <= 0.0 || dt > 500.0 {
            return 0;
        }
        self.acc += dt / 1000.0 * rate;
        let steps = (self.acc.floor() as u32).min(max);
        self.acc -= self.acc.floor();
        steps
    }
}

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> f32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 40) as f32 / (1u64 << 24) as f32
    }
}

struct Life {
    cols: usize,
    rows: usize,
    grid: Vec<u8>,
    next: Vec<u8>,
    age: Vec<f32>,
    clock: Clock,
    history: Vec<i32>,
    still: u32,
}

struct Boids {
    b: Vec<f32>,
    clock: Clock,
}

/// What one animation layer keeps between frames.
#[derive(Default)]
pub struct AnimState {
    life: Option<Life>,
    boids: Option<Boids>,
    palette: Option<(String, Vec<[u8; 4]>)>,
    buffer: Option<Pixmap>,
    trail: Option<Pixmap>,
    rng: Option<Rng>,
    material: Option<material::State>,
    /// `Frame::loud` and the `Frame::seconds` it was counted up to.
    loud: Option<(f64, f64)>,
}

impl AnimState {
    fn rng(&mut self) -> &mut Rng {
        self.rng.get_or_insert_with(|| {
            let seed = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0x9e37_79b9_7f4a_7c15);
            Rng(seed | 1)
        })
    }

    fn buffer(&mut self, w: u32, h: u32) -> &mut Pixmap {
        let fits = self.buffer.as_ref().is_some_and(|p| p.width() == w && p.height() == h);
        if !fits {
            self.buffer = Pixmap::new(w.max(1), h.max(1));
        }
        self.buffer.as_mut().unwrap()
    }
}

pub struct Frame<'a> {
    pub cfg: &'a Config,
    pub width: f32,
    pub height: f32,
    /// Layer clock in ms, before speed.
    pub timestamp: f64,
    /// Seconds scaled by speed and direction. A theme runs for weeks, and an f32
    /// has lost a frame's worth of precision after one: work out phases in f64
    /// and narrow them only once wrapped, with `turn` or `cycle`.
    pub seconds: f64,
    /// `seconds` counted at the pace of the sound: the level summed over time. A
    /// level multiplied by all the time that has passed throws the picture
    /// about, further with every minute. Equal to `seconds` without sound.
    pub loud: f64,
    pub level: f32,
}

pub fn draw(s: &mut Surface, fonts: &mut Fonts, state: &mut AnimState, layer: &Layer, timestamp: f64, inputs: &Inputs) {
    let cfg = Config::read(layer);
    let level = inputs.audio.level;
    let mut drive_level = if cfg.audio { (level * cfg.sensitivity).clamp(0.0, 1.0) } else { 1.0 };
    if cfg.audio && cfg.reaction == "pulse" {
        drive_level = ((drive_level - 0.25) * 1.7).clamp(0.0, 1.0);
    }
    let (width, height) = (layer.transform.width, layer.transform.height);
    let seconds = timestamp / 1000.0 * cfg.speed as f64 * if cfg.reverse { -1.0 } else { 1.0 };
    let loud = if cfg.audio {
        let (held, at) = state.loud.unwrap_or((seconds * drive_level as f64, seconds));
        // A change of speed moves `seconds` at once; that is not time passing.
        let passed = seconds - at;
        let passed = if passed.abs() < 4.0 { passed } else { 0.0 };
        state.loud = Some((held + passed * drive_level as f64, seconds));
        held + passed * drive_level as f64
    } else {
        seconds
    };
    let f = Frame {
        cfg: &cfg,
        width,
        height,
        timestamp,
        seconds,
        loud,
        level: drive_level,
    };
    match cfg.preset.as_str() {
        "lava" => lava(s, state, &f),
        "harmonograph" => harmonograph(s, &f),
        "snow" => snow(s, &f),
        "life" => life(s, state, &f),
        "boids" => boids(s, state, &f),
        "matrix" => matrix(s, fonts, &f),
        "starfield" => starfield(s, &f),
        "waves" => waves(s, &f),
        "orbit" => orbit(s, &f),
        "ripples" => ripples(s, &f),
        "aurora" => aurora(s, &f),
        preset if material::PRESETS.contains(&preset) => {
            let sound = cfg.audio.then_some(f.level);
            material::draw(s, &mut state.material, preset, layer, timestamp, cfg.speed, sound, inputs)
        }
        _ => bars(s, &f, inputs),
    }
}

// ---------------------------------------------------------------- classic presets

const MATRIX_GLYPHS: &str = "01ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉ";

fn matrix(s: &mut Surface, fonts: &mut Fonts, f: &Frame) {
    let cfg = f.cfg;
    let glyphs: Vec<char> = MATRIX_GLYPHS.chars().collect();
    let cell = ((f.width.min(f.height) / 18.0) * cfg.scale).round().max(6.0);
    let columns = (f.width / cell).floor().max(1.0) as i64;
    let rows = ((f.height / cell).ceil() + 2.0).max(1.0) as i64;
    let fallen = f.seconds * 0.6 + f.loud * 0.8;
    let spec = FontSpec::new("Consolas, monospace", cell);
    let color = color_or(&cfg.color_css, Color::from_rgba8(0x57, 0xd9, 0x8a, 255));
    let tick = (f.timestamp / 90.0).floor();
    for column in 0..columns {
        let c = column as f64;
        if noise(c * 3.7) > cfg.density as f64 {
            continue;
        }
        let column_speed = 0.4 + noise(c * 1.9) * 0.9;
        let raw_head = fallen * column_speed + noise(c * 5.1) * rows as f64;
        let head = raw_head.rem_euclid(rows as f64);
        let trail = (3.0 + noise(c * 7.3) * 6.0 + f.level as f64 * 4.0).round() as i64;
        for step in 0..trail {
            let row = head.floor() as i64 + if cfg.reverse { step } else { -step };
            if row < 0 || row > rows {
                continue;
            }
            let pick = (noise(c * 11.0 + row as f64 * 13.0 + tick) * glyphs.len() as f64).floor() as usize;
            let glyph = glyphs[pick.min(glyphs.len() - 1)];
            let alpha = if step == 0 { 1.0 } else { (1.0 - step as f32 / trail as f32).max(0.0) * 0.75 };
            let fill = if step == 0 { Color::WHITE } else { color };
            let mut buf = [0u8; 4];
            fonts.fill_text(
                s,
                glyph.encode_utf8(&mut buf),
                &spec,
                column as f32 * cell + cell / 2.0,
                row as f32 * cell + cell / 2.0,
                Align::Center,
                Baseline::Middle,
                fill,
                alpha,
            );
        }
    }
}

fn css_color(cfg: &Config) -> Color {
    color_or(&cfg.color_css, Color::from_rgba8(0x57, 0xd9, 0x8a, 255))
}

fn starfield(s: &mut Surface, f: &Frame) {
    let cfg = f.cfg;
    let color = css_color(cfg);
    let count = (20.0 + cfg.density * 180.0).round() as i32;
    let (cx, cy) = (f.width / 2.0, f.height / 2.0);
    let reach = cx.hypot(cy);
    for star in 0..count {
        let n = star as f32;
        let angle = hash(n * 2.3) * TAU;
        let pace = 0.15 + hash(n * 3.1) * 0.25;
        let phase = cycle(hash(n * 5.7) as f64 + (f.seconds * 0.6 + f.loud * 0.8) * pace as f64);
        let distance = phase * reach;
        let size = (phase * 2.4 * cfg.scale).max(0.6);
        if let Some(p) = circle(cx + angle.cos() * distance, cy + angle.sin() * distance, size) {
            s.fill(&p, color, (phase * 2.0).min(1.0));
        }
    }
}

fn waves(s: &mut Surface, f: &Frame) {
    let cfg = f.cfg;
    let color = css_color(cfg);
    let lines = (3.0 + cfg.density * 9.0).round() as i32;
    let width = (f.width.min(f.height) / 90.0).max(1.0);
    for line in 0..lines {
        let l = line as f32;
        let offset = l / lines as f32;
        let amplitude = (f.height / 6.0) * cfg.scale * (0.35 + f.level * 0.65) * (0.5 + hash(l * 4.1));
        let phase = turn(f.seconds * (1.0 + l as f64 * 0.2));
        let mut pts = Vec::new();
        let mut x = 0.0;
        while x <= f.width {
            let t = x / f.width;
            let y = f.height * (0.15 + offset * 0.7) + (t * TAU * (1.0 + l * 0.35) + phase).sin() * amplitude;
            pts.push((x, y));
            x += 2.0;
        }
        if let Some(p) = polyline(&pts, false) {
            s.stroke(&p, color, 0.25 + 0.75 * (1.0 - offset), width, LineCap::Butt);
        }
    }
}

fn orbit(s: &mut Surface, f: &Frame) {
    let cfg = f.cfg;
    let color = css_color(cfg);
    let rings = (1.0 + cfg.density * 3.0).round() as i32;
    let dots = (5.0 + cfg.density * 13.0).round() as i32;
    let extent = f.width.min(f.height) * 0.44 * cfg.scale;
    let (cx, cy) = (f.width / 2.0, f.height / 2.0);
    for ring in 0..rings {
        let r = ring as f32;
        let radius = extent * (r + 1.0) / rings as f32;
        if let Some(p) = arc(cx, cy, radius, 0.0, TAU) {
            s.stroke(&p, color, 0.16, 1.0, LineCap::Butt);
        }
        let dir = if ring % 2 == 1 { -1.0 } else { 1.0 };
        let spin = turn(f.seconds * (0.35 + r as f64 * 0.13) * dir);
        for dot in 0..dots {
            let d = dot as f32;
            let angle = d / dots as f32 * TAU + spin;
            let size = (1.2 + hash(d * 4.7 + r) * 2.2) * cfg.scale * (0.7 + f.level * 0.4);
            if let Some(p) = circle(cx + angle.cos() * radius, cy + angle.sin() * radius, size) {
                s.fill(&p, color, 0.35 + hash(d * 3.9 + r) * 0.65);
            }
        }
    }
}

fn ripples(s: &mut Surface, f: &Frame) {
    let cfg = f.cfg;
    let color = css_color(cfg);
    let rings = (2.0 + cfg.density * 6.0).round() as i32;
    let reach = f.width.hypot(f.height) * 0.56 * cfg.scale;
    let width = (2.0 * cfg.scale).max(1.0);
    for ring in 0..rings {
        let phase = cycle(ring as f64 / rings as f64 + f.seconds * 0.18 + f.loud * 0.13);
        if let Some(p) = arc(f.width / 2.0, f.height / 2.0, (phase * reach).max(1.0), 0.0, TAU) {
            s.stroke(&p, color, (1.0 - phase) * 0.85, width, LineCap::Butt);
        }
    }
}

fn aurora(s: &mut Surface, f: &Frame) {
    let cfg = f.cfg;
    let color = css_color(cfg);
    let ribbons = (2.0 + cfg.density * 5.0).round() as i32;
    for ribbon in 0..ribbons {
        let r = ribbon as f32;
        let centre = f.height * (r + 1.0) / (ribbons as f32 + 1.0);
        let amplitude = f.height * 0.08 * cfg.scale * (0.6 + f.level * 0.5);
        let phase = turn(f.seconds * (0.5 + r as f64 * 0.12)) + r * 1.7;
        let mut top = Vec::new();
        let mut x = 0.0;
        while x <= f.width {
            let wave = ((x / f.width.max(1.0)) * TAU * (1.2 + r * 0.15) + phase).sin();
            top.push((x, centre + wave * amplitude));
            x += 4.0;
        }
        let drop = f.height * 0.12 * cfg.scale;
        let mut pts = top.clone();
        pts.extend(top.iter().rev().map(|&(x, y)| (x, y + drop)));
        if let Some(p) = polyline(&pts, true) {
            s.fill(&p, color, 0.12 + f.level * 0.08);
            s.stroke(&p, color, 0.35 + f.level * 0.2, cfg.scale.max(1.0), LineCap::Butt);
        }
    }
}

fn bars(s: &mut Surface, f: &Frame, inputs: &Inputs) {
    let cfg = f.cfg;
    let color = css_color(cfg);
    let bars = (4.0 + cfg.density * 28.0).round() as i32;
    let gap = (f.width / (bars as f32 * 6.0)).max(1.0);
    let bar_width = ((f.width - gap * (bars as f32 - 1.0)) / bars as f32).max(1.0);
    let spectrum: &[f32] = if cfg.audio && cfg.reaction == "spectrum" && inputs.audio.active { &inputs.audio.bands } else { &[] };
    for bar in 0..bars {
        let b = bar as f32;
        let wobble = (turn(f.seconds * (1.2 + hash(b * 2.7) as f64 * 1.6)) + hash(b * 6.1) * PI * 2.0).sin();
        let value = if spectrum.is_empty() {
            ((0.5 + wobble * 0.5) * (0.35 + f.level * 0.75)).clamp(0.05, 1.0)
        } else {
            let i = ((b / bars as f32) * spectrum.len() as f32).floor() as usize;
            (spectrum[i.min(spectrum.len() - 1)] * cfg.sensitivity).clamp(0.05, 1.0)
        };
        let bh = (value * (0.65 + cfg.scale * 0.35)).min(1.0) * f.height;
        s.fill_rect(b * (bar_width + gap), f.height - bh, bar_width, bh, color, 1.0);
    }
}

// ---------------------------------------------------------------- procedural presets

fn buffer_size(width: f32, height: f32, detail: f32) -> (u32, u32) {
    ((width * detail).round().max(8.0) as u32, (height * detail).round().max(8.0) as u32)
}

struct Stop {
    at: f32,
    rgb: Rgb,
    a: f32,
}

fn build_palette(stops: &[Stop]) -> Vec<[u8; 4]> {
    (0..256)
        .map(|i| {
            let t = i as f32 / 255.0;
            let mut s = 0;
            while s < stops.len() - 2 && t > stops[s + 1].at {
                s += 1;
            }
            let (a, b) = (&stops[s], &stops[s + 1]);
            let f = if b.at == a.at { 0.0 } else { ((t - a.at) / (b.at - a.at)).clamp(0.0, 1.0) };
            let rgb = mix(a.rgb, b.rgb, f);
            let alpha = (a.a + (b.a - a.a) * f) * 255.0;
            // Uint8ClampedArray rounds.
            [rgb[0].round() as u8, rgb[1].round() as u8, rgb[2].round() as u8, alpha.round() as u8]
        })
        .collect()
}

fn put(pm: &mut Pixmap, i: usize, rgba: [u8; 4]) {
    pm.pixels_mut()[i] = premultiply([rgba[0] as f32, rgba[1] as f32, rgba[2] as f32, rgba[3] as f32]);
}

fn lava(s: &mut Surface, state: &mut AnimState, f: &Frame) {
    let cfg = f.cfg;
    let (w, h) = buffer_size(f.width, f.height, cfg.detail);
    let count = (3.0 + cfg.density * 9.0).round() as usize;
    let t = f.seconds;
    let side = w.min(h) as f32;
    let (wf, hf) = (w as f32, h as f32);
    let mut balls = Vec::with_capacity(count);
    for b in 0..count {
        let n = b as f32;
        let bx = wf * (0.5 + (turn(t * (0.21 + hash(n * 1.3) as f64 * 0.3)) + hash(n * 2.1) * 6.28).sin() * 0.38);
        let by = hf * (0.5 + (turn(t * (0.17 + hash(n * 3.7) as f64 * 0.25)) + hash(n * 4.9) * 6.28).sin() * 0.4);
        let r = side * (0.07 + hash(n * 5.3) * 0.07) * cfg.scale * (0.85 + f.level * 0.3);
        balls.push((bx, by, r * r));
    }
    let key = format!("{}|{:?}|{:?}", cfg.rainbow, cfg.color, cfg.color2);
    if state.palette.as_ref().map(|p| &p.0) != Some(&key) {
        let core = if cfg.rainbow { hue(0.15) } else { cfg.color };
        let edge = if cfg.rainbow { hue(0.85) } else { cfg.color2 };
        let lut = build_palette(&[
            Stop { at: 0.0, rgb: edge, a: 0.0 },
            Stop { at: 0.22, rgb: edge, a: 0.3 },
            Stop { at: 0.25, rgb: edge, a: 1.0 },
            Stop { at: 0.7, rgb: core, a: 1.0 },
            Stop { at: 1.0, rgb: mix(core, WHITE, 0.45), a: 1.0 },
        ]);
        state.palette = Some((key, lut));
    }
    let lut: Vec<PremultipliedColorU8> = state.palette.as_ref().unwrap().1.iter().map(|c| {
        premultiply([c[0] as f32, c[1] as f32, c[2] as f32, c[3] as f32])
    }).collect();
    let pm = state.buffer(w, h);
    let px = pm.pixels_mut();
    for y in 0..h {
        for x in 0..w {
            let mut field = 0.0f32;
            for &(bx, by, r2) in &balls {
                let dx = x as f32 - bx;
                let dy = y as f32 - by;
                field += r2 / (dx * dx + dy * dy + 1.0);
            }
            let i = (((field - 0.55) / 1.95) * 255.0).round().clamp(0.0, 255.0) as usize;
            px[(y * w + x) as usize] = lut[i];
        }
    }
    let pm = state.buffer.take().unwrap();
    s.draw_scaled(&pm, 0.0, 0.0, f.width, f.height, 1.0, cfg.smooth);
    state.buffer = Some(pm);
}

fn harmonograph(s: &mut Surface, f: &Frame) {
    let cfg = f.cfg;
    let t = f.seconds;
    let (cx, cy) = (f.width / 2.0, f.height / 2.0);
    let size = f.width.min(f.height) * 0.22 * cfg.scale * (0.85 + f.level * 0.15);
    let f1 = 2.0 + (t * 0.013).sin() * 0.02;
    let f2 = 3.0 + (t * 0.011).sin() * 0.02;
    let f3 = 3.0 + (t * 0.017).cos() * 0.02;
    let f4 = 2.0 + (t * 0.019).cos() * 0.02;
    let window = 6.0 + cfg.density as f64 * 50.0;
    let points = (window * 40.0).round() as usize;
    // How far each pendulum has swung: its frequency summed over time. The
    // frequency times all the time so far would whirl faster every hour.
    let rising = |f0: f64, w: f64| 1.6 * (f0 * t + 0.02 * (1.0 - (t * w).cos()) / w);
    let falling = |f0: f64, w: f64| 1.6 * (f0 * t + 0.02 * (t * w).sin() / w);
    let (s1, s2, s3, s4) = (rising(2.0, 0.013), rising(3.0, 0.011), falling(3.0, 0.017), falling(2.0, 0.019));
    // `p` is counted back from the pen, which is at 0.
    let at = |p: f64| {
        (
            cx + size * ((s1 + f1 * p).sin() + (s2 + f2 * p + 1.3).sin()) as f32,
            cy + size * ((s3 + f3 * p + 0.7).sin() + (s4 + f4 * p + 2.1).sin()) as f32,
        )
    };
    let chunks = 24;
    let width = (1.4 * cfg.scale).max(1.0);
    for c in 0..chunks {
        let from = (c * points) / chunks;
        let to = ((c + 1) * points) / chunks;
        let progress = (c + 1) as f32 / chunks as f32;
        let color = shade(cfg, if cfg.rainbow { progress * 0.8 + cycle(t * 0.02) } else { progress });
        let pts: Vec<(f32, f32)> = (from..=to).map(|p| at((p as f64 / points as f64) * window - window)).collect();
        if let Some(path) = polyline(&pts, false) {
            s.stroke(&path, col(color), progress.powf(1.6 - cfg.trail), width, LineCap::Round);
        }
    }
    let (hx, hy) = at(0.0);
    if let Some(p) = circle(hx, hy, (2.5 * cfg.scale).max(1.5)) {
        s.fill(&p, col(mix(shade(cfg, 1.0), WHITE, 0.6)), 1.0);
    }
}

fn snow(s: &mut Surface, f: &Frame) {
    let cfg = f.cfg;
    let count = (20.0 + cfg.density * 220.0).round() as i32;
    let t = f.seconds * 0.75 + f.loud * 0.5;
    let overscan = cfg.wind.abs() * f.height * 0.8;
    for d in 0..count {
        let n = d as f32;
        let depth = hash(n * 7.1);
        let span = f.height + 8.0;
        let progress = cycle(hash(n * 3.3) as f64 + t * (0.08 + depth as f64 * 0.12));
        let y = progress * span - 4.0;
        let sway = (turn(t * (1.0 + depth as f64)) + n).sin() * 6.0 * cfg.scale;
        let x = hash(n * 1.9) * (f.width + overscan * 2.0) - overscan + cfg.wind * y * 0.8 + sway;
        let color = if cfg.rainbow { hue(hash(n * 2.7)) } else { mix(cfg.color2, cfg.color, depth) };
        if let Some(p) = circle(x, y, (0.8 + depth * 2.2) * cfg.scale) {
            s.fill(&p, col(color), 0.35 + depth * 0.65);
        }
    }
}

fn seed(rng: &mut Rng, grid: &mut [u8], amount: f32) {
    for cell in grid.iter_mut() {
        if rng.next() < amount {
            *cell = 1;
        }
    }
}

fn life(s: &mut Surface, state: &mut AnimState, f: &Frame) {
    let cfg = f.cfg;
    let cell = (5.0 * cfg.scale).round().max(2.0);
    let cols = ((f.width / cell).floor() as usize).max(8);
    let rows = ((f.height / cell).floor() as usize).max(8);
    let fresh = !state.life.as_ref().is_some_and(|l| l.cols == cols && l.rows == rows);
    if fresh {
        let mut grid = vec![0u8; cols * rows];
        seed(state.rng(), &mut grid, 0.15 + cfg.density * 0.3);
        state.life = Some(Life {
            cols,
            rows,
            grid,
            next: vec![0; cols * rows],
            age: vec![0.0; cols * rows],
            clock: Clock::at(f.timestamp),
            history: Vec::new(),
            still: 0,
        });
    }
    let mut rng = state.rng.take();
    let rng = rng.get_or_insert_with(|| Rng(0x2545_f491_4f6c_dd1d));
    let lf = state.life.as_mut().unwrap();
    let steps = lf.clock.due(f.timestamp, 10.0 * cfg.speed as f64, 3);
    for _ in 0..steps {
        let mut population = 0usize;
        let mut signature: i32 = 0;
        for y in 0..rows {
            for x in 0..cols {
                let mut n = 0;
                for dy in [rows - 1, 0, 1] {
                    let yy = (y + dy) % rows;
                    for dx in [cols - 1, 0, 1] {
                        if dx == 0 && dy == 0 {
                            continue;
                        }
                        n += lf.grid[yy * cols + (x + dx) % cols];
                    }
                }
                let i = y * cols + x;
                let alive = if lf.grid[i] == 1 { n == 2 || n == 3 } else { n == 3 };
                lf.next[i] = alive as u8;
                if alive {
                    population += 1;
                    signature = signature.wrapping_mul(31).wrapping_add(i as i32);
                }
            }
        }
        std::mem::swap(&mut lf.grid, &mut lf.next);
        for i in 0..lf.age.len() {
            lf.age[i] = if lf.grid[i] == 1 { 1.0 } else { lf.age[i] * cfg.trail };
        }
        lf.still = if lf.history.contains(&signature) { lf.still + 1 } else { 0 };
        lf.history.push(signature);
        if lf.history.len() > 6 {
            lf.history.remove(0);
        }
        if (population as f32) < (cols * rows) as f32 * 0.02 || lf.still > 20 {
            seed(rng, &mut lf.grid, 0.08 + cfg.density * 0.2);
            lf.still = 0;
        }
        if cfg.audio && f.level > 0.6 {
            seed(rng, &mut lf.grid, (f.level - 0.6) * 0.05);
        }
    }
    let ages = lf.age.clone();
    state.rng = Some(Rng(rng.0));
    let pm = state.buffer(cols as u32, rows as u32);
    for (i, &age) in ages.iter().enumerate() {
        let c = if cfg.rainbow {
            hue(((i % cols) as f32 / cols as f32 + (i as f32 / cols as f32 / rows as f32) * 0.5) % 1.0)
        } else if age >= 1.0 {
            cfg.color
        } else {
            cfg.color2
        };
        let a = if age >= 1.0 { 255.0 } else { (age * 200.0).round() };
        // ImageData stores channels truncated by Uint8ClampedArray rounding.
        put(pm, i, [c[0].round() as u8, c[1].round() as u8, c[2].round() as u8, a as u8]);
    }
    let pm = state.buffer.take().unwrap();
    s.draw_scaled(&pm, 0.0, 0.0, cols as f32 * cell, rows as f32 * cell, 1.0, false);
    state.buffer = Some(pm);
}

fn boids(s: &mut Surface, state: &mut AnimState, f: &Frame) {
    let cfg = f.cfg;
    let count = (15.0 + cfg.density * 185.0).round() as usize;
    let (fw, fh) = (f.width.max(1.0), f.height.max(1.0));
    if state.boids.as_ref().map(|b| b.b.len() / 4) != Some(count) {
        let rng = state.rng();
        let mut b = vec![0f32; count * 4];
        for i in 0..count {
            let a = rng.next() * TAU;
            b[i * 4] = rng.next() * fw;
            b[i * 4 + 1] = rng.next() * fh;
            b[i * 4 + 2] = a.cos() * 1.5;
            b[i * 4 + 3] = a.sin() * 1.5;
        }
        state.boids = Some(Boids { b, clock: Clock::at(f.timestamp) });
    }
    let (tw, th) = (fw.round().max(1.0) as u32, fh.round().max(1.0) as u32);
    if !state.trail.as_ref().is_some_and(|p| p.width() == tw && p.height() == th) {
        state.trail = Pixmap::new(tw, th);
    }
    let max_speed = 1.6 * (0.7 + f.level * 0.6);
    let (view, personal) = (28.0f32, 9.0f32);
    let flock = state.boids.as_mut().unwrap();
    let steps = flock.clock.due(f.timestamp, 30.0 * cfg.speed as f64, 2);
    let b = &mut flock.b;
    for _ in 0..steps {
        for i in 0..count {
            let (x, y) = (b[i * 4], b[i * 4 + 1]);
            let (mut ax, mut ay, mut cx, mut cy, mut sx, mut sy, mut n) = (0f32, 0f32, 0f32, 0f32, 0f32, 0f32, 0u32);
            for j in 0..count {
                if j == i {
                    continue;
                }
                let mut dx = b[j * 4] - x;
                let mut dy = b[j * 4 + 1] - y;
                if dx > fw / 2.0 {
                    dx -= fw;
                } else if dx < -fw / 2.0 {
                    dx += fw;
                }
                if dy > fh / 2.0 {
                    dy -= fh;
                } else if dy < -fh / 2.0 {
                    dy += fh;
                }
                let d2 = dx * dx + dy * dy;
                if d2 > view * view {
                    continue;
                }
                n += 1;
                ax += b[j * 4 + 2];
                ay += b[j * 4 + 3];
                cx += dx;
                cy += dy;
                if d2 < personal * personal {
                    sx -= dx / (d2 + 0.1);
                    sy -= dy / (d2 + 0.1);
                }
            }
            let (mut vx, mut vy) = (b[i * 4 + 2], b[i * 4 + 3]);
            if n > 0 {
                let nf = n as f32;
                vx += (ax / nf - vx) * 0.05 + (cx / nf) * 0.003 + sx * 1.5;
                vy += (ay / nf - vy) * 0.05 + (cy / nf) * 0.003 + sy * 1.5;
            }
            vx += cfg.wind * 0.02;
            let speed = { let h = vx.hypot(vy); if h == 0.0 { 1.0 } else { h } };
            let limit = max_speed.min((max_speed * 0.5).max(speed));
            b[i * 4 + 2] = vx / speed * limit;
            b[i * 4 + 3] = vy / speed * limit;
        }
        for i in 0..count {
            b[i * 4] = (b[i * 4] + b[i * 4 + 2] + fw) % fw;
            b[i * 4 + 1] = (b[i * 4 + 1] + b[i * 4 + 3] + fh) % fh;
        }
    }
    let trail = state.trail.as_mut().unwrap();
    if steps > 0 {
        fade(trail, (1.0 - (1.0 - cfg.trail).max(0.03)).max(0.0));
    }
    let size = 2.0 + 3.0 * cfg.scale;
    let mut ts = Surface { pm: trail, base: Transform::identity(), w: fw, h: fh };
    for i in 0..count {
        let (x, y) = (b[i * 4], b[i * 4 + 1]);
        let angle = b[i * 4 + 3].atan2(b[i * 4 + 2]);
        let color = shade(cfg, if cfg.rainbow { angle / TAU + 0.5 } else { hash(i as f32 * 3.3) });
        let pts = [
            (x + angle.cos() * size, y + angle.sin() * size),
            (x + (angle + 2.5).cos() * size * 0.6, y + (angle + 2.5).sin() * size * 0.6),
            (x + (angle - 2.5).cos() * size * 0.6, y + (angle - 2.5).sin() * size * 0.6),
        ];
        if let Some(p) = polyline(&pts, true) {
            ts.fill(&p, col(color), 1.0);
        }
    }
    let trail = state.trail.take().unwrap();
    s.draw_scaled(&trail, 0.0, 0.0, f.width, f.height, 1.0, true);
    state.trail = Some(trail);
}
