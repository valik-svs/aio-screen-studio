//! Material animations: surfaces computed pixel by pixel at 128 or 160 points a
//! side and scaled up to the layer. A port of the frontend's `materials/`;
//! change both together.
//!
//! A material advances on a fixed 30 Hz tick of the layer clock, so the same
//! timestamps give the same picture here and in the editor.

mod curtain;
mod dunes;
mod ferro;
mod glowing;
mod ink;
mod shared;
mod wax;

use tiny_skia::Pixmap;

use super::canvas::Surface;
use super::layers::{metric_def, metric_value};
use super::theme::{Content, Layer};
use super::Inputs;
use shared::Material;

/// The drive at which a material runs exactly as its Heat slider says.
const REST: f32 = 0.35;

/// What the editor offers for one material.
struct Kind {
    /// Where the sliders start.
    knobs: &'static [f32],
    looks: usize,
    /// The look a new layer starts with.
    look: usize,
    create: fn() -> Box<dyn Material>,
}

pub const PRESETS: [&str; 10] =
    ["wax", "ink", "ferro", "curtain", "dunes", "plasma", "fire", "scope", "shaft", "chladni"];

fn kind(preset: &str) -> Option<Kind> {
    let kind = |knobs: &'static [f32], looks, look, create| Some(Kind { knobs, looks, look, create });
    match preset {
        "wax" => kind(&[0.42, 0.45, 0.55, 0.5], 3, 0, || Box::new(wax::Wax::new())),
        "ink" => kind(&[0.4, 0.5, 0.22, 0.3], 3, 0, || Box::new(ink::Ink::new())),
        "ferro" => kind(&[0.55, 0.5, 0.35, 0.62], 3, 0, || Box::new(ferro::Ferro::new())),
        "curtain" => kind(&[0.35, 0.5, 0.55, 0.55], 3, 0, || Box::new(curtain::Curtain::new())),
        "dunes" => kind(&[0.3, 0.5, 0.6, 0.3], 3, 0, || Box::new(dunes::Dunes::new())),
        "plasma" => kind(&[0.5, 0.4, 0.5, 0.5, 0.3, 0.6], 8, 6, || Box::new(glowing::Plasma::new())),
        "fire" => kind(&[0.5, 0.4, 0.5, 0.5, 0.5, 0.6], 8, 4, || Box::new(glowing::Fire::new())),
        "scope" => kind(&[0.45, 0.4, 0.6, 0.45, 0.35, 0.6], 8, 1, || Box::new(glowing::Scope::new())),
        "shaft" => kind(&[0.45, 0.35, 0.5, 0.65, 0.4, 0.6], 8, 4, || Box::new(glowing::Shaft::new())),
        "chladni" => kind(&[0.45, 0.35, 0.55, 0.3, 0.7, 0.6], 8, 3, || Box::new(glowing::Chladni::new())),
        _ => None,
    }
}

/// What one material layer keeps between frames.
pub struct State {
    material: Box<dyn Material>,
    last: f64,
    due: f64,
    drawn: Option<(Vec<f32>, usize)>,
    picture: Pixmap,
}

impl State {
    fn new(kind: &Kind, knobs: &[f32], drive: f32, timestamp: f64) -> Self {
        let mut material = (kind.create)();
        for _ in 0..material.warm() {
            material.settle(knobs, drive);
        }
        let side = material.size() as u32;
        let mut picture = Pixmap::new(side, side).unwrap();
        picture.data_mut().fill(255);
        // Half a tick past the first: on the boundary itself, 30 frames a second would get 0 or 2 ticks by rounding.
        Self { material, last: timestamp, due: 1.5, drawn: None, picture }
    }
}

fn read_knobs(kind: &Kind, layer: &Layer) -> Vec<f32> {
    let held = layer.content.get("knobs").and_then(|v| v.as_array());
    let set = |i: usize| held.and_then(|list| list.get(i)).and_then(|v| v.as_f64());
    kind.knobs.iter().enumerate().map(|(i, &start)| set(i).map_or(start, |v| (v as f32).clamp(0.0, 1.0))).collect()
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

/// `sound` is the audio drive, or `None` when the layer does not listen to sound.
#[allow(clippy::too_many_arguments)]
pub fn draw(
    s: &mut Surface,
    state: &mut Option<State>,
    preset: &str,
    layer: &Layer,
    timestamp: f64,
    speed: f32,
    sound: Option<f32>,
    inputs: &Inputs,
) {
    let Some(kind) = kind(preset) else { return };
    let knobs = read_knobs(&kind, layer);
    let look = layer.content.num("look", kind.look as f32).round().clamp(0.0, kind.looks as f32 - 1.0) as usize;
    let drive = sound.unwrap_or_else(|| sensor_drive(layer, inputs));
    let m = state.get_or_insert_with(|| State::new(&kind, &knobs, drive, timestamp));

    let elapsed = timestamp - m.last;
    m.last = timestamp;
    if elapsed > 0.0 && elapsed < 500.0 {
        m.due += elapsed / 1000.0 * 30.0 * speed as f64;
    }
    let ticks = m.due.floor().min(4.0) as u32;
    m.due -= m.due.floor();
    for _ in 0..ticks {
        m.material.step(&knobs, drive);
    }
    let shown = Some((knobs, look));
    if ticks > 0 || m.drawn != shown {
        m.drawn = shown;
        let (knobs, look) = m.drawn.as_ref().unwrap();
        m.material.paint(m.picture.data_mut(), knobs, drive, *look);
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
    let n = picture.width() as usize;
    // For each target pixel: the source pixel before it and the weight, of 256, of the next one.
    let sample = |at: i32, origin: i32, extent: f32| {
        let from = ((at - origin) as f32 + 0.5 + (side - extent) / 2.0) * n as f32 / side - 0.5;
        let from = from.clamp(0.0, (n - 1) as f32);
        let first = (from as usize).min(n - 2);
        (first, ((from - first as f32) * 256.0) as u32)
    };
    let across: Vec<(usize, u32)> = (x0..x1).map(|x| sample(x, left, s.w)).collect();
    let src = picture.data();
    // Source rows already widened, 8 fractional bits; consecutive target rows share them.
    let widen = |row: usize, out: &mut Vec<[u32; 3]>| {
        out.clear();
        let line = &src[row * n * 4..(row + 1) * n * 4];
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
        for preset in ["plasma", "wax"] {
            let kind = kind(preset).unwrap();
            let mut m = State::new(&kind, kind.knobs, REST, 0.0);
            m.material.paint(m.picture.data_mut(), kind.knobs, REST, kind.look);
            for (x, y, w, h) in [(0.0, 0.0, 320.0, 320.0), (-30.0, 40.0, 260.0, 260.0)] {
                let mut frames = [Pixmap::new(320, 320).unwrap(), Pixmap::new(320, 320).unwrap()];
                let [fast, general] = &mut frames;
                let base = Transform::from_translate(x, y);
                assert!(enlarge(&mut Surface { pm: fast, base, w, h }, &m.picture, w));
                Surface { pm: general, base, w, h }.draw_scaled(&m.picture, 0.0, 0.0, w, h, 1.0, true);
                let worst = fast.data().iter().zip(general.data()).map(|(a, b)| a.abs_diff(*b)).max().unwrap();
                assert!(worst <= 6, "{preset} {w} x {h} at {x}, {y}: off by {worst}");
            }
        }
    }
}
