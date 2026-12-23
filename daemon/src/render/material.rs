//! Material animations: per-pixel surfaces computed at 128 × 128 and scaled up
//! to the layer. A port of the frontend's `materials.ts`; change both together.
//!
//! A material advances on a fixed 30 Hz tick of the layer clock, so the same
//! timestamps give the same picture here and in the editor.

use std::f64::consts::TAU;

use tiny_skia::{Pixmap, PremultipliedColorU8};

use super::canvas::Surface;
use super::layers::{metric_def, metric_value};
use super::theme::{Content, Layer};
use super::Inputs;

const LOOKS: [[u32; 5]; 8] = [
    [0x050b16, 0x0f3357, 0x2f82b8, 0xa5e0f2, 0xf6fdff], // Ice
    [0x03110f, 0x0a4545, 0x18948a, 0x86e2c4, 0xf4fff0], // Sea
    [0x090f07, 0x2a4419, 0x76942a, 0xd2dc5e, 0xfdffe2], // Moss
    [0x120a04, 0x5c2e08, 0xc97a10, 0xffd152, 0xfffbe2], // Honey
    [0x10060a, 0x5e1010, 0xda3a14, 0xffa032, 0xfff4cc], // Magma
    [0x12060f, 0x5a1034, 0xc92a58, 0xff9186, 0xfff1e4], // Raspberry
    [0x0a0f26, 0x35244f, 0xc14a5a, 0xffb562, 0xfff4d4], // Sunset
    [0x0a0a0a, 0x36332e, 0x8f887b, 0xdcd4c2, 0xffffff], // Bone
];
/// Heat, speed, fold size, creases, veins, brightness.
const PLASMA_KNOBS: [f32; 6] = [0.5, 0.4, 0.5, 0.5, 0.3, 0.6];
const PLASMA_LOOK: f32 = 6.0;
/// The drive at which a material runs exactly as its Heat slider says.
const REST: f32 = 0.35;

const N: usize = 128;
const STOPS: [f32; 5] = [0.0, 0.24, 0.52, 0.78, 1.0];

/// What one material layer keeps between frames.
pub struct Material {
    phase: f64,
    last: f64,
    due: f64,
    drawn: Option<([f32; 6], usize)>,
    heights: Vec<f32>,
    picture: Pixmap,
}

impl Material {
    fn new(timestamp: f64) -> Self {
        Self {
            phase: 31.0,
            last: timestamp,
            due: 2.0,
            drawn: None,
            heights: vec![0.0; N * N],
            picture: Pixmap::new(N as u32, N as u32).unwrap(),
        }
    }
}

fn read_knobs(layer: &Layer) -> [f32; 6] {
    let mut knobs = PLASMA_KNOBS;
    if let Some(held) = layer.content.get("knobs").and_then(|v| v.as_array()) {
        for (knob, value) in knobs.iter_mut().zip(held) {
            if let Some(v) = value.as_f64() {
                *knob = (v as f32).clamp(0.0, 1.0);
            }
        }
    }
    knobs
}

/// The sensor that heats the material up, if the layer names one.
pub fn driver(layer: &Layer) -> Option<&'static str> {
    let held = layer.content.text("driver", "none");
    ["cpu_temp", "gpu_temp", "cpu_usage", "gpu_usage"].into_iter().find(|k| *k == held)
}

fn sensor_drive(layer: &Layer, inputs: &Inputs) -> f32 {
    let Some(key) = driver(layer) else { return REST };
    let Some(value) = metric_value(inputs.telemetry, key) else { return REST };
    if key.ends_with("_temp") {
        return ((value - 35.0) / 55.0).clamp(0.0, 1.0);
    }
    let def = metric_def(key);
    ((value - def.min) / (def.max - def.min)).clamp(0.0, 1.0)
}

/// 256 RGB entries of a look, with the brightness knob applied.
fn look_table(look: usize, brightness: f32) -> [[f32; 3]; 256] {
    let gain = 0.43 + brightness * 0.95;
    let channel = |stop: usize, c: usize| (LOOKS[look][stop] >> (16 - 8 * c) & 255) as f32;
    let mut lut = [[0.0; 3]; 256];
    for (i, entry) in lut.iter_mut().enumerate() {
        let at = i as f32 / 255.0;
        let mut s = 0;
        while s < 3 && at > STOPS[s + 1] {
            s += 1;
        }
        let f = (at - STOPS[s]) / (STOPS[s + 1] - STOPS[s]);
        for (c, out) in entry.iter_mut().enumerate() {
            *out = (channel(s, c) + (channel(s + 1, c) - channel(s, c)) * f) * gain;
        }
    }
    lut
}

/// Folded cloth: a height field warped by itself three times, lit from the upper left.
fn paint_plasma(m: &mut Material, heat: f32, knobs: &[f32; 6], lut: &[[f32; 3]; 256]) {
    let [_, _, fold, crease, veins, _] = *knobs;
    let span = 6.6 - fold * 4.9;
    let p = 0.25 + crease * 1.05;
    // The phase grows for as long as the daemon runs. Each term is wrapped
    // before it becomes an f32, or the motion would turn jerky after days.
    let wave = |rate: f64| (m.phase * rate).rem_euclid(TAU) as f32;
    // Every use of `a` below multiplies it by a tenth, so it repeats every 10 turns.
    let drift = (m.phase * 0.13).rem_euclid(TAU * 10.0) as f32;
    let (w4, w5, w6, w7, w8, w9) = (wave(0.4), wave(0.5), wave(0.6), wave(0.7), wave(0.8), wave(0.9));

    // The first warp depends on the row or the column alone.
    let mut column = [(0.0f32, 0.0f32); N];
    for (col, (a, e)) in column.iter_mut().enumerate() {
        *a = (col as f32 / N as f32 - 0.5) * span + drift;
        *e = p * (*a * 1.1 - w5 + 2.0).sin();
    }
    let h = &mut m.heights;
    for (row, line) in h.chunks_exact_mut(N).enumerate() {
        let base = (row as f32 / N as f32 - 0.5) * span;
        let shift = p * (base * 1.3 + w7).sin();
        for (out, &(ca, ce)) in line.iter_mut().zip(&column) {
            let (a, e) = (ca + shift, base + ce);
            let (a, e) = (a + p * 0.7 * (e * 1.9 - w6 + 1.0).sin(), e + p * 0.7 * (a * 1.7 + w8).sin());
            let (a, e) = (a + p * 0.42 * (e * 3.1 + w9).sin(), e + p * 0.42 * (a * 2.9 - w7).sin());
            *out = 0.5 + 0.27 * (a * 1.2 + e * 0.5).sin() + 0.23 * (e * 1.35 - a * 0.4 + w4).sin();
        }
    }

    let slope = 7.0 + crease * 5.0;
    let px = m.picture.pixels_mut();
    for row in 0..N {
        for col in 0..N {
            let i = row * N + col;
            let here = h[i];
            let dx = (h[if col < N - 1 { i + 1 } else { i }] - h[if col > 0 { i - 1 } else { i }]) * slope;
            let dy = (h[if row < N - 1 { i + N } else { i }] - h[if row > 0 { i - N } else { i }]) * slope;
            let light = ((-0.35 * dx - 0.6 * dy + 0.72) / (1.0 + dx * dx + dy * dy).sqrt()).clamp(0.0, 1.0);
            let vein = (((here * 5.0 + 100.0).fract() - 0.5).abs() * 2.0).powi(14) * veins;
            let field = here * (0.6 + heat * 0.32) * (0.42 + 0.85 * light) + vein * 0.42 + heat * 0.05;
            let shine = ((light * 1.02).min(1.0).powi(26) * 0.38 * (0.4 + here) + vein * 0.12) * 215.0;
            let c = lut[(field.clamp(0.0, 1.0) * 255.0) as usize];
            // `as` saturates, like the Uint8ClampedArray on the other side.
            px[i] = PremultipliedColorU8::from_rgba(
                (c[0] + shine).round() as u8,
                (c[1] + shine).round() as u8,
                (c[2] + shine * 0.92).round() as u8,
                255,
            )
            .unwrap();
        }
    }
}

/// `sound` is the audio drive, or `None` when the layer does not listen to sound.
pub fn draw_plasma(
    s: &mut Surface,
    state: &mut Option<Material>,
    layer: &Layer,
    timestamp: f64,
    speed: f32,
    sound: Option<f32>,
    inputs: &Inputs,
) {
    let knobs = read_knobs(layer);
    let look = layer.content.num("look", PLASMA_LOOK).round().clamp(0.0, 7.0) as usize;
    let m = state.get_or_insert_with(|| Material::new(timestamp));

    let elapsed = timestamp - m.last;
    m.last = timestamp;
    if elapsed > 0.0 && elapsed < 500.0 {
        m.due += elapsed / 1000.0 * 30.0 * speed as f64;
    }
    let ticks = m.due.floor().min(4.0);
    m.due -= m.due.floor();

    let drive = sound.unwrap_or_else(|| sensor_drive(layer, inputs));
    let heat = (knobs[0] + (drive - REST) * 0.9).clamp(0.0, 1.0);
    m.phase += ticks / 30.0 * (0.05 + knobs[1] as f64 * 0.75) * (0.6 + heat as f64 * 0.8);
    if ticks > 0.0 || m.drawn != Some((knobs, look)) {
        paint_plasma(m, heat, &knobs, &look_table(look, knobs[5]));
        m.drawn = Some((knobs, look));
    }

    // Square, covering the layer: a stretched layer crops instead of distorting.
    let side = s.w.max(s.h);
    if !enlarge(s, &m.picture, side) {
        s.draw_scaled(&m.picture, (s.w - side) / 2.0, (s.h - side) / 2.0, side, side, 1.0, true);
    }
}

/// Bilinear enlargement of the opaque picture for a layer that sits square on
/// whole pixels, which is nearly every layer: tiny-skia's general sampler costs
/// more than computing the picture does. False when the layer needs that sampler.
fn enlarge(s: &mut Surface, picture: &Pixmap, side: f32) -> bool {
    let t = s.base;
    let upright = t.sx == 1.0 && t.sy == 1.0 && t.kx == 0.0 && t.ky == 0.0;
    if !upright || [t.tx, t.ty, s.w, s.h].iter().any(|v| v.fract() != 0.0) {
        return false;
    }
    let (pw, ph) = (s.pm.width() as i32, s.pm.height() as i32);
    let (left, top) = (t.tx as i32, t.ty as i32);
    let (x0, x1) = (left.max(0), (left + s.w as i32).min(pw));
    let (y0, y1) = (top.max(0), (top + s.h as i32).min(ph));
    if x0 >= x1 || y0 >= y1 {
        return true;
    }
    // For each target pixel: the source pixel before it and the weight, of 256, of the next one.
    let sample = |at: i32, origin: i32, extent: f32| {
        let from = ((at - origin) as f32 + 0.5 + (side - extent) / 2.0) * N as f32 / side - 0.5;
        let from = from.clamp(0.0, (N - 1) as f32);
        let first = (from as usize).min(N - 2);
        (first, ((from - first as f32) * 256.0) as u32)
    };
    let across: Vec<(usize, u32)> = (x0..x1).map(|x| sample(x, left, s.w)).collect();
    let src = picture.data();
    // Source rows already widened, 8 fractional bits; consecutive target rows share them.
    let widen = |row: usize, out: &mut Vec<[u32; 3]>| {
        out.clear();
        let line = &src[row * N * 4..(row + 1) * N * 4];
        out.extend(across.iter().map(|&(x, f)| {
            let p = &line[x * 4..x * 4 + 8];
            [0, 1, 2].map(|c| p[c] as u32 * (256 - f) + p[c + 4] as u32 * f)
        }));
    };
    let (mut above, mut below) = (Vec::new(), Vec::new());
    let mut held = usize::MAX;
    for y in y0..y1 {
        let (row, f) = sample(y, top, s.h);
        if row != held {
            if held != usize::MAX && row == held + 1 {
                std::mem::swap(&mut above, &mut below);
            } else {
                widen(row, &mut above);
            }
            widen(row + 1, &mut below);
            held = row;
        }
        let from = ((y * pw + x0) * 4) as usize;
        let line = &mut s.pm.data_mut()[from..from + across.len() * 4];
        for ((out, a), b) in line.chunks_exact_mut(4).zip(&above).zip(&below) {
            for c in 0..3 {
                out[c] = ((a[c] * (256 - f) + b[c] * f + 32_768) >> 16) as u8;
            }
            out[3] = 255;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use tiny_skia::Transform;

    /// The shortcut and the general sampler agree, for a layer partly off the screen too.
    #[test]
    fn enlarging_matches_the_general_sampler() {
        let mut m = Material::new(0.0);
        paint_plasma(&mut m, 0.5, &PLASMA_KNOBS, &look_table(6, 0.6));
        for (x, y, w, h) in [(0.0, 0.0, 320.0, 320.0), (-30.0, 40.0, 260.0, 260.0)] {
            let mut frames = [Pixmap::new(320, 320).unwrap(), Pixmap::new(320, 320).unwrap()];
            let [fast, general] = &mut frames;
            let base = Transform::from_translate(x, y);
            assert!(enlarge(&mut Surface { pm: fast, base, w, h }, &m.picture, w));
            Surface { pm: general, base, w, h }.draw_scaled(&m.picture, 0.0, 0.0, w, h, 1.0, true);
            let worst = fast.data().iter().zip(general.data()).map(|(a, b)| a.abs_diff(*b)).max().unwrap();
            assert!(worst <= 6, "{w} x {h} at {x}, {y}: off by {worst}");
        }
    }
}
