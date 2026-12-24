//! The five materials painted from the shared palettes: each fills a field of
//! light, coloured by a look. A port of the frontend's `materials/glowing.ts`.

use std::f32::consts::{PI, TAU};

use super::shared::*;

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

const N: usize = 128;
const AREA: usize = N * N;
const STOPS: [f32; 5] = [0.0, 0.24, 0.52, 0.78, 1.0];

/// The colours of a look, with the brightness knob applied.
fn look_table(look: usize, brightness: f32) -> Ramp {
    let gain = 0.43 + brightness * 0.95;
    let mut table = [[0.0; 3]; 256];
    for (i, entry) in table.iter_mut().enumerate() {
        let at = i as f32 / 255.0;
        let mut s = 0;
        while s < 3 && at > STOPS[s + 1] {
            s += 1;
        }
        let f = (at - STOPS[s]) / (STOPS[s + 1] - STOPS[s]);
        let (a, b) = (rgb(LOOKS[look][s]), rgb(LOOKS[look][s + 1]));
        *entry = [0, 1, 2].map(|c| lerp(a[c], b[c], f) * gain);
    }
    table
}

/// The heat slider, moved by sound or a sensor.
fn heat(knobs: &[f32], drive: f32) -> f32 {
    (knobs[0] + (drive - super::REST) * 0.9).clamp(0.0, 1.0)
}

/// Puts one point on the picture: its place in the look and the white light on it.
#[inline(always)]
fn put(px: &mut [u8], table: &Ramp, field: f32, shine: f32) {
    let c = shade(table, field);
    let white = shine * 215.0;
    px[0] = byte(c[0] + white);
    px[1] = byte(c[1] + white);
    px[2] = byte(c[2] + white * 0.92);
}

/// Adds light to the four points around a position.
fn deposit(grid: &mut [f32], x: f32, y: f32, amount: f32) {
    let (col, row) = (floor(x), floor(y));
    if col < 0 || row < 0 || col >= N as i32 - 1 || row >= N as i32 - 1 {
        return;
    }
    let (fx, fy) = (x - col as f32, y - row as f32);
    let i = row as usize * N + col as usize;
    let near = &mut grid[i..i + N + 2];
    near[0] += amount * (1.0 - fx) * (1.0 - fy);
    near[1] += amount * fx * (1.0 - fy);
    near[N] += amount * (1.0 - fx) * fy;
    near[N + 1] += amount * fx * fy;
}

/// Folded cloth: a height field warped by itself three times, lit from the upper left.
pub struct Plasma {
    phase: f64,
    heights: Vec<f32>,
}

impl Plasma {
    pub fn new() -> Self {
        Self { phase: 31.0, heights: vec![0.0; AREA] }
    }
}

impl Material for Plasma {
    fn size(&self) -> usize {
        N
    }
    fn warm(&self) -> u32 {
        1
    }

    fn step(&mut self, knobs: &[f32], drive: f32) {
        self.phase += (TICK * (0.05 + knobs[1] * 0.75) * (0.6 + heat(knobs, drive) * 0.8)) as f64;
    }

    fn paint(&mut self, out: &mut [u8], knobs: &[f32], drive: f32, look: usize) {
        let heat = heat(knobs, drive);
        let table = look_table(look, knobs[5]);
        let (fold, crease, veins) = (knobs[2], knobs[3], knobs[4]);
        let span = 6.6 - fold * 4.9;
        let p = 0.25 + crease * 1.05;
        let wave = |rate: f64| turn(self.phase * rate);
        // Every use of `a` below multiplies it by a tenth, so it repeats every 10 turns.
        let drift = (self.phase * 0.13).rem_euclid(std::f64::consts::TAU * 10.0) as f32;
        let (w4, w5, w6, w7, w8, w9) = (wave(0.4), wave(0.5), wave(0.6), wave(0.7), wave(0.8), wave(0.9));

        // The first warp depends on the row or the column alone.
        let mut column = [(0.0f32, 0.0f32); N];
        for (col, (a, e)) in column.iter_mut().enumerate() {
            *a = (col as f32 / N as f32 - 0.5) * span + drift;
            *e = p * (*a * 1.1 - w5 + 2.0).sin();
        }
        let h = &mut self.heights;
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
        for row in 0..N {
            for col in 0..N {
                let i = row * N + col;
                let here = h[i];
                let dx = (h[if col < N - 1 { i + 1 } else { i }] - h[if col > 0 { i - 1 } else { i }]) * slope;
                let dy = (h[if row < N - 1 { i + N } else { i }] - h[if row > 0 { i - N } else { i }]) * slope;
                let light = ((-0.35 * dx - 0.6 * dy + 0.72) / (1.0 + dx * dx + dy * dy).sqrt()).clamp(0.0, 1.0);
                let band = here * 5.0 + 100.0;
                let vein = ((band - band as i32 as f32 - 0.5).abs() * 2.0).powi(14) * veins;
                let field = here * (0.6 + heat * 0.32) * (0.42 + 0.85 * light) + vein * 0.42 + heat * 0.05;
                let shine = (light * 1.02).min(1.0).powi(26) * 0.38 * (0.4 + here) + vein * 0.12;
                put(&mut out[i * 4..i * 4 + 3], &table, field, shine);
            }
        }
    }
}

/// Two octaves of noise turned against each other, read along a row of points `dx` apart.
struct Turbulence {
    dx: f32,
    u1: f32,
    v1: f32,
    u2: f32,
    v2: f32,
}

impl Turbulence {
    fn row(dx: f32, x: f64, y: f64) -> Self {
        Self {
            dx,
            u1: lap(x * 0.8 + y * 0.6),
            v1: lap(y * 0.8 - x * 0.6),
            u2: lap(x * 1.9 - y * 1.3 + 17.0),
            v2: lap(y * 1.9 + x * 1.3 + 5.0),
        }
    }

    #[inline(always)]
    fn at(&self, col: usize) -> f32 {
        let x = col as f32 * self.dx;
        noise(self.u1 + x * 0.8, self.v1 - x * 0.6) * 0.62 + noise(self.u2 + x * 1.9, self.v2 + x * 1.3) * 0.38
    }
}

struct Spark {
    x: f32,
    y: f32,
    left: f32,
    s: f32,
}

/// Heat carried upwards by a turbulent wind and cooling on the way.
pub struct Fire {
    t: f64,
    flame: Vec<f32>,
    next: Vec<f32>,
    field: Vec<f32>,
    shine: Vec<f32>,
    random: Random,
    sparks: Vec<Spark>,
}

const SPARKS: usize = 46;

fn sparks_lit(knobs: &[f32]) -> usize {
    ((SPARKS as f32 * knobs[4]).ceil() as usize).min(SPARKS)
}

impl Fire {
    pub fn new() -> Self {
        let mut r = Random(5);
        let sparks = (0..SPARKS).map(|_| Spark { x: r.next(), y: r.next(), left: r.next(), s: r.next() }).collect();
        let blank = || vec![0.0; AREA];
        Self { t: 0.0, flame: blank(), next: blank(), field: blank(), shine: blank(), random: r, sparks }
    }
}

impl Material for Fire {
    fn size(&self) -> usize {
        N
    }
    fn warm(&self) -> u32 {
        45
    }

    fn step(&mut self, knobs: &[f32], drive: f32) {
        let heat = heat(knobs, drive);
        let go = TICK * (0.45 + knobs[1] * 1.5);
        let wind = (knobs[3] - 0.5) * 1.1;
        let grain = (1.5 - knobs[2] * 0.95) / 4.0;
        let passes = if go > 0.03 { 2 } else { 1 };
        let part = go / passes as f32;

        for _ in 0..passes {
            self.t += part as f64;
            let t = self.t;
            let reach = part * N as f32 * 1.05;
            let cooling = part * (2.35 - heat * 1.15 - knobs[2] * 0.45);
            let flame = &self.flame;
            for (row, line) in self.next.chunks_exact_mut(N).enumerate() {
                let v = row as f32 / N as f32;
                let lean = wind * (1.15 - v);
                let height = (1.0 - v) * 0.22;
                let bed = smooth(0.93, 1.0, v);
                let down = (row as f32 * grain) as f64;
                let sway = Turbulence::row(grain * 0.8, -t * wind as f64 * 15.0, down * 0.5 + t * 17.0);
                let lick = Turbulence::row(grain * 1.7, 40.0, down * 0.6 + t * 20.0);
                let base = Turbulence::row(grain * 0.9, t * 4.0, t * 7.0 + 9.0);
                for (col, out) in line.iter_mut().enumerate() {
                    let (side, lift) = (sway.at(col), lick.at(col));
                    let x = (col as f32 - (lean + (side - 0.5) * 2.1) * reach).clamp(0.0, N as f32 - 1.01);
                    let y = (row as f32 + reach * (0.65 + lift * 0.7)).min(N as f32 - 1.01);
                    let across = (col as f32 / N as f32 - 0.5) * 2.0;
                    let edge = across * across;
                    let mut hot =
                        sample(flame, N, x, y) - cooling * (0.16 + lift * lift * 2.0 + height + edge * edge * 0.7);
                    if v > 0.93 {
                        let fuel = 0.62 + 0.75 * base.at(col);
                        hot = hot.max(bed * fuel * (1.05 - edge * 0.35) * (0.8 + heat * 0.4));
                    }
                    *out = hot.clamp(0.0, 1.2);
                }
            }
            std::mem::swap(&mut self.flame, &mut self.next);
        }

        let gust = lap(self.t * 5.0);
        let r = &mut self.random;
        for (i, spark) in self.sparks.iter_mut().take(sparks_lit(knobs)).enumerate() {
            spark.left -= go * (0.35 + spark.s * 0.35);
            spark.y -= go * (0.42 + spark.s * 0.4);
            let push = noise(spark.x * 15.0 + i as f32 * 7.0, spark.y * 12.0 + gust) - 0.5;
            spark.x += go * (wind * 0.9 + push * 1.3);
            if spark.left <= 0.0 || spark.y < 0.0 {
                spark.left = 0.7 + r.next() * 0.5;
                spark.x = 0.12 + r.next() * 0.76;
                spark.y = 0.96 - r.next() * 0.2;
                spark.s = r.next();
            }
        }
    }

    fn paint(&mut self, out: &mut [u8], knobs: &[f32], drive: f32, look: usize) {
        let heat = heat(knobs, drive);
        let (field, shine) = (&mut self.field, &mut self.shine);
        for (i, &hot) in self.flame.iter().enumerate() {
            field[i] = 0.02 + hot * (0.66 + heat * 0.2) + i as f32 / AREA as f32 * 0.06 * heat;
            shine[i] = if hot > 0.95 { (hot - 0.95) * 0.7 } else { 0.0 };
        }
        for spark in &self.sparks[..sparks_lit(knobs)] {
            let (x, y) = (spark.x * N as f32, spark.y * N as f32);
            let r = 0.75 + spark.s * 0.6;
            let glow = (spark.left * 1.6).clamp(0.0, 1.0) * 0.75;
            let white = spark.left.clamp(0.0, 1.0) * 0.5;
            let reach = (r * 2.0).ceil() as i32;
            let last = N as i32 - 1;
            for row in (floor(y) - reach).max(0)..=(floor(y) + reach + 1).min(last) {
                for col in (floor(x) - reach).max(0)..=(floor(x) + reach + 1).min(last) {
                    let far = (col as f32 - x).powi(2) + (row as f32 - y).powi(2);
                    let near = (-far / (r * r) * 0.9).exp();
                    let at = row as usize * N + col as usize;
                    field[at] = (field[at] + near * glow).min(1.0);
                    shine[at] = (shine[at] + near * white).min(1.0);
                }
            }
        }
        let table = look_table(look, knobs[5]);
        for ((px, &field), &shine) in out.chunks_exact_mut(4).zip(field.iter()).zip(shine.iter()) {
            put(px, &table, field, shine);
        }
    }
}

/// A beam tracing a slowly turning figure on phosphor that fades behind it.
pub struct Scope {
    t: f64,
    phase: f64,
    phosphor: Vec<f32>,
    half_blurred: Vec<f32>,
    blurred: Vec<f32>,
}

const BEAM_POINTS: usize = 300;

impl Scope {
    pub fn new() -> Self {
        let blank = || vec![0.0; AREA];
        Self { t: 4.0, phase: 1.0, phosphor: blank(), half_blurred: blank(), blurred: blank() }
    }
}

impl Material for Scope {
    fn size(&self) -> usize {
        N
    }
    fn warm(&self) -> u32 {
        25
    }

    fn step(&mut self, knobs: &[f32], drive: f32) {
        let heat = heat(knobs, drive);
        let go = TICK * (0.12 + knobs[1] * 1.3);
        let fade = (-TICK / (0.05 + knobs[3] * knobs[3] * 1.3)).exp();
        self.t += go as f64;
        self.phase += go as f64 * 0.55;
        let t = self.t;
        let order = 1.0 + knobs[4] * 4.0;
        let whole = order.floor();
        let a = whole + smooth(0.3, 0.7, order - whole);
        let b = a + 1.0 + (knobs[4] * 1.99).floor();
        let centre = N as f32 / 2.0;
        let radius = (0.2 + knobs[2] * 0.27) * N as f32;
        for lit in self.phosphor.iter_mut() {
            *lit = if *lit < 1e-4 { 0.0 } else { *lit * fade };
        }

        let (turn_sin, turn_cos) = turn(t * 0.31).sin_cos();
        let (tilt_sin, tilt_cos) = (0.45 * turn(t * 0.2).sin()).sin_cos();
        let (phase, shiver, swing) = (turn(self.phase), turn(t * 17.0), turn(t * 0.4));
        let beam = ((1.0 - fade) * 0.55 + 0.035) * (0.55 + heat * 0.9);
        let tremble = (heat - 0.55).max(0.0) * 0.09;
        for line in 0..5 {
            let lag = line as f32 * (0.09 + heat * 0.07);
            let power = if line == 0 { 1.7 } else { 0.62 } * beam;
            let (mut from_x, mut from_y) = (0.0, 0.0);
            for i in 0..=BEAM_POINTS {
                let at = i as f32 / BEAM_POINTS as f32 * TAU;
                let shake = if tremble > 0.0 { 1.0 + tremble * (at * 23.0 + shiver).sin() } else { 1.0 };
                let fx = (a * at + phase + lag).sin() * shake;
                let fy = (b * at + lag * 0.6).sin() * shake;
                let fz = (at * a + lag * 2.0 + swing).cos() * 0.8;
                let depth = fz * turn_cos - fx * turn_sin;
                let near = 1.5 / (1.55 - (depth * tilt_cos + fy * tilt_sin) * 0.32);
                let x = centre + (fx * turn_cos + fz * turn_sin) * radius * near;
                let y = centre + (fy * tilt_cos - depth * tilt_sin) * radius * near;
                if i > 0 {
                    let (dx, dy) = (x - from_x, y - from_y);
                    let length = (dx * dx + dy * dy).sqrt();
                    let dots = length.ceil().min(12.0);
                    // A fast beam leaves less light behind.
                    let slow = 0.55 + length * BEAM_POINTS as f32 / (N as f32 * 6.5);
                    let amount = power * (0.6 + 0.4 * near) * 1.7 / slow;
                    for dot in 0..dots as i32 {
                        let share = dot as f32 / dots;
                        deposit(&mut self.phosphor, from_x + dx * share, from_y + dy * share, amount);
                    }
                }
                (from_x, from_y) = (x, y);
            }
        }
    }

    fn paint(&mut self, out: &mut [u8], knobs: &[f32], _drive: f32, look: usize) {
        for (from, to) in self.phosphor.chunks_exact(N).zip(self.half_blurred.chunks_exact_mut(N)) {
            spread_along(from, to);
        }
        spread_down(&self.half_blurred, &mut self.blurred);
        let table = look_table(look, knobs[5]);
        for (i, px) in out.chunks_exact_mut(4).enumerate() {
            let grid = if i % N & 15 == 0 || i / N & 15 == 0 { 0.045 } else { 0.0 };
            let lit = self.phosphor[i];
            let core = if lit > 0.0 { (1.0 - (-lit * 1.5).exp()) * 0.8 } else { 0.0 };
            let halo = (1.0 - (-self.blurred[i] * 2.1).exp()) * 0.42;
            put(px, &table, 0.03 + grid + core + halo, ((lit - 1.1) * 0.35).clamp(0.0, 0.6));
        }
    }
}

/// Blurs a row with a decay running both ways.
fn spread_along(from: &[f32], to: &mut [f32]) {
    let mut held = 0.0;
    for (out, v) in to.iter_mut().zip(from) {
        held += (v - held) * 0.22;
        *out = held;
    }
    held = 0.0;
    for (out, v) in to.iter_mut().zip(from).rev() {
        held += (v - held) * 0.22;
        *out = (*out + held) * 0.5;
    }
}

/// The same down every column, a whole row at a time.
fn spread_down(from: &[f32], to: &mut [f32]) {
    let mut held = [0.0f32; N];
    for (out, line) in to.chunks_exact_mut(N).zip(from.chunks_exact(N)) {
        for ((out, v), held) in out.iter_mut().zip(line).zip(held.iter_mut()) {
            *held += (v - *held) * 0.22;
            *out = *held;
        }
    }
    held = [0.0; N];
    for (out, line) in to.chunks_exact_mut(N).zip(from.chunks_exact(N)).rev() {
        for ((out, v), held) in out.iter_mut().zip(line).zip(held.iter_mut()) {
            *held += (v - *held) * 0.22;
            *out = (*out + *held) * 0.5;
        }
    }
}

/// A tunnel of plates seen from inside, with a glow at its far end.
pub struct Shaft {
    depth: f64,
    t: f64,
}

impl Shaft {
    pub fn new() -> Self {
        Self { depth: 0.0, t: 0.0 }
    }
}

impl Material for Shaft {
    fn size(&self) -> usize {
        N
    }
    fn warm(&self) -> u32 {
        1
    }

    fn step(&mut self, knobs: &[f32], _drive: f32) {
        self.depth += (TICK * (0.5 + knobs[1] * 4.2)) as f64;
        self.t += (TICK * (0.2 + knobs[1] * 0.45)) as f64;
    }

    fn paint(&mut self, out: &mut [u8], knobs: &[f32], drive: f32, look: usize) {
        let heat = heat(knobs, drive);
        let table = look_table(look, knobs[5]);
        let t = self.t;
        // Rings alternate by 2, light up by 7 and take their tones by 64.
        let depth = self.depth.rem_euclid(448.0) as f32;
        let spin = (t * 0.012).rem_euclid(1.0) as f32;
        let width = 0.13 + knobs[2] * 0.24;
        let twist = (knobs[3] - 0.5) * 0.5;
        let count = 6 + (knobs[4] * 5.0).round() as i32 * 2;
        let plates = count as f32;
        let pixel = 1.4 / N as f32;
        let wave = |rate: f64| turn(t * rate);
        let drift_x = 0.15 * wave(0.9).sin() + 0.06 * wave(2.1).sin();
        let drift_y = 0.13 * wave(0.7).cos() + 0.05 * wave(1.7).sin();
        let lamp = wave(0.5).sin() * 0.5;
        for (i, px) in out.chunks_exact_mut(4).enumerate() {
            let x = (i % N) as f32 / N as f32 - 0.5;
            let y = (i / N) as f32 / N as f32 - 0.5;
            let pull = 1.0 / (1.0 + (x * x + y * y) * 9.0);
            let (x, y) = (x - drift_x * pull, y - drift_y * pull);
            let r = (x * x + y * y).sqrt() + 0.004;
            let far = width / r;
            let along = far * 3.4 + depth;
            let ring = floor(along);
            let in_ring = along - ring as f32;
            let around = (y.atan2(x) / TAU + 1.0 + spin + far * twist + (ring & 1) as f32 * 0.5 / plates) * plates;
            let plate = floor(around);
            let in_plate = around - plate as f32;
            let ring_scale = r * r / (width * 3.4);
            let gap = (in_ring.min(1.0 - in_ring) * ring_scale).min(in_plate.min(1.0 - in_plate) * r * TAU / plates);
            let detail = (1.0 - pixel * 0.7 / ring_scale).clamp(0.0, 1.0);
            let solid = smooth(0.004, 0.004 + pixel * 1.3, gap);
            let tone = LATTICE[(plate.rem_euclid(count) * 37 + (ring & 63) * 101 & 1023) as usize];
            let near = (-far * 0.5).exp();
            let lit = ring % 7 == 0;
            let pulse = (0.5 + 0.5 * ((along - 0.5) / 7.0 * TAU).cos()).powi(8);
            let facing = (0.5 + 0.5 * (y / r * 0.8 + x / r * lamp)).clamp(0.0, 1.0).powi(3);
            let bevel = (1.0 - smooth(0.004, 0.03, gap)) * solid;
            let mut light =
                0.13 + 0.12 * tone + facing * 0.2 + bevel * 0.13 * (0.4 + facing) + pulse * (0.16 + 0.2 * heat);
            if tone > 0.93 - heat * 0.36 {
                light += (0.22 + 0.32 * heat) * (1.0 - 0.5 * (in_ring - 0.5).abs());
            }
            if lit {
                light = 0.6 + 0.35 * heat;
            }
            light = lerp(0.26, lerp(0.03 + pulse * 0.16, light, solid), detail);
            let glow = (1.0 - near).powf(1.6) * (0.55 + heat * 0.52);
            let field = light * (0.25 + 0.75 * near) + glow * 0.9;
            let lit_edge = if lit { 0.12 * solid * near } else { 0.0 };
            let shine = (glow - 0.8).max(0.0) * 1.3 + lit_edge + bevel * facing * 0.22 * near;
            put(px, &table, field, shine);
        }
    }
}

/// Pairs of wave numbers, simple figures first.
const MODES: [(f32, f32); 12] = [
    (1.0, 2.0),
    (1.0, 3.0),
    (2.0, 3.0),
    (1.0, 4.0),
    (3.0, 4.0),
    (2.0, 5.0),
    (3.0, 5.0),
    (4.0, 5.0),
    (2.0, 7.0),
    (5.0, 6.0),
    (3.0, 7.0),
    (5.0, 7.0),
];
const GRAINS: usize = 7000;

/// Sand on a square plate, shaken away from where the plate moves.
pub struct Chladni {
    t: f64,
    random: Random,
    x: Vec<f32>,
    y: Vec<f32>,
    sand: Vec<f32>,
    wave: Vec<f32>,
}

impl Chladni {
    pub fn new() -> Self {
        let mut r = Random(23);
        let x = (0..GRAINS).map(|_| r.next()).collect();
        let y = (0..GRAINS).map(|_| r.next()).collect();
        Self { t: 0.0, random: r, x, y, sand: vec![0.0; AREA], wave: vec![0.0; AREA] }
    }
}

/// The two standing waves of a figure, along one side of the plate.
fn mode(turn: f64, size: f32) -> [[f32; N]; 2] {
    let pick = floor((1.0 - size) * 8.0 + (turn * 5.0).rem_euclid(4.0) as f32).clamp(0, 11);
    let (m, n) = MODES[pick as usize];
    [m, n].map(|k| std::array::from_fn(|i| (k * (i as f32 + 0.5) / N as f32 * PI).cos()))
}

impl Material for Chladni {
    fn size(&self) -> usize {
        N
    }
    fn warm(&self) -> u32 {
        110
    }

    fn step(&mut self, knobs: &[f32], drive: f32) {
        let heat = heat(knobs, drive);
        self.t += (TICK * (0.03 + knobs[1] * 0.28) * (0.6 + heat)) as f64;
        let turn = self.t.floor();
        let change = smooth(0.62, 1.0, (self.t - turn) as f32);
        let [am, an] = mode(turn, knobs[2]);
        let [bm, bn] = mode(turn + 1.0, knobs[2]);
        for (row, line) in self.wave.chunks_exact_mut(N).enumerate() {
            for (col, out) in line.iter_mut().enumerate() {
                let now = am[col] * an[row] - an[col] * am[row];
                let then = bm[col] * bn[row] - bn[col] * bm[row];
                *out = lerp(now, then, change).abs() * 0.5;
            }
        }
        let fade = (-TICK * 9.0).exp();
        let shaking = 0.3 + heat * 1.3;
        let loose = 1.0 - knobs[3];
        let slide = TICK * (0.3 + loose * 0.7) * shaking * 1.1;
        let jump = TICK.sqrt() * (0.1 + loose * 0.12) * shaking;
        for v in self.sand.iter_mut() {
            *v = if *v < 1e-4 { 0.0 } else { *v * fade };
        }
        let amount = (1.0 - fade) * 0.62;
        let grains = (GRAINS as f32 * (0.3 + knobs[4] * 0.7)) as usize;
        let (r, wave) = (&mut self.random, &self.wave);
        for (gx, gy) in self.x.iter_mut().zip(self.y.iter_mut()).take(grains) {
            let cell = |v: f32| ((v * N as f32) as usize).clamp(2, N - 3);
            let at = cell(*gy) * N + cell(*gx);
            let hop = jump * (wave[at] * 1.6 + 0.3);
            let mut x = *gx - (wave[at + 2] - wave[at - 2]) * slide + (r.next() - 0.5) * hop;
            let mut y = *gy - (wave[at + N * 2] - wave[at - N * 2]) * slide + (r.next() - 0.5) * hop;
            if !(0.004..=0.996).contains(&x) || !(0.004..=0.996).contains(&y) {
                x = r.next();
                y = r.next();
            }
            (*gx, *gy) = (x, y);
            deposit(&mut self.sand, x * N as f32, y * N as f32, amount);
        }
    }

    fn paint(&mut self, out: &mut [u8], knobs: &[f32], drive: f32, look: usize) {
        let heat = heat(knobs, drive);
        let table = look_table(look, knobs[5]);
        for (i, px) in out.chunks_exact_mut(4).enumerate() {
            let here = self.sand[i];
            let moving = self.wave[i];
            let rise = here - self.sand[if i >= N { i - N } else { i }];
            let cover = if here > 0.0 { 1.0 - (-here * 1.35).exp() } else { 0.0 };
            let field = 0.035
                + moving * moving * (0.2 + 0.3 * heat) * (1.0 - cover)
                + cover * (0.5 + heat * 0.18 + moving * 0.6)
                + rise * 0.1;
            put(px, &table, field, (rise * 0.22 * cover).clamp(0.0, 0.5));
        }
    }
}
