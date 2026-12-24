//! What the material animations have in common: the trait, random numbers,
//! noise and colour ramps.

use std::f64::consts::TAU;

pub trait Material: Send {
    /// Side of the square picture it paints.
    fn size(&self) -> usize;
    /// How many times `settle` runs before the first real tick.
    fn warm(&self) -> u32;
    fn settle(&mut self, knobs: &[f32], drive: f32) {
        self.step(knobs, drive);
    }
    /// Moves the material by one `TICK`.
    fn step(&mut self, knobs: &[f32], drive: f32);
    /// Paints RGB into an RGBA buffer whose alpha is already opaque.
    fn paint(&mut self, out: &mut [u8], knobs: &[f32], drive: f32, look: usize);
}

/// Materials advance this many seconds at a time.
pub const TICK: f32 = 1.0 / 30.0;

pub type Rgb = [f32; 3];
pub type Ramp = [Rgb; 256];

pub fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

pub fn smooth(from: f32, to: f32, v: f32) -> f32 {
    let t = ((v - from) / (to - from)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Rounds and saturates, like the Uint8ClampedArray on the other side.
pub fn byte(v: f32) -> u8 {
    (v + 0.5) as u8
}

pub const fn rgb(hex: u32) -> Rgb {
    [(hex >> 16 & 255) as f32, (hex >> 8 & 255) as f32, (hex & 255) as f32]
}

/// 256 colours running evenly through the given ones.
pub fn ramp(stops: &[u32]) -> Ramp {
    let last = stops.len() - 1;
    let mut table = [[0.0; 3]; 256];
    for (i, entry) in table.iter_mut().enumerate() {
        let at = i as f32 / 255.0 * last as f32;
        let from = (at as usize).min(last - 1);
        let (a, b) = (rgb(stops[from]), rgb(stops[from + 1]));
        *entry = [0, 1, 2].map(|c| lerp(a[c], b[c], at - from as f32));
    }
    table
}

pub fn shade(ramp: &Ramp, at: f32) -> &Rgb {
    &ramp[(at.clamp(0.0, 1.0) * 255.0) as usize]
}

/// The fixed sequence of the frontend's `random`, so a material starts the same way everywhere.
pub struct Random(pub u32);

impl Random {
    pub fn next(&mut self) -> f32 {
        self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        self.0 as f32 / 4_294_967_296.0
    }
}

const fn lattice() -> [f32; 4096] {
    let mut values = [0.0; 4096];
    let mut state = 7u32;
    let mut i = 0;
    while i < 4096 {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        values[i] = state as f32 / 4_294_967_296.0;
        i += 1;
    }
    values
}

/// 64 × 64 random values: the lattice of `noise`, and grain by itself.
pub static LATTICE: [f32; 4096] = lattice();

/// `floor` without the library call that plain x86-64 makes for it.
pub fn floor(v: f32) -> i32 {
    let i = v as i32;
    i - (v < i as f32) as i32
}

/// Value noise, 0–1, repeating every 64.
#[inline(always)]
pub fn noise(x: f32, y: f32) -> f32 {
    let (col, row) = (floor(x), floor(y));
    let (fx, fy) = (x - col as f32, y - row as f32);
    let fx = fx * fx * (3.0 - 2.0 * fx);
    let fy = fy * fy * (3.0 - 2.0 * fy);
    let (left, right) = ((col & 63) as usize, (col + 1 & 63) as usize);
    let (top, bottom) = ((row & 63) as usize * 64, (row + 1 & 63) as usize * 64);
    let upper = lerp(LATTICE[top + left], LATTICE[top + right], fx);
    let lower = lerp(LATTICE[bottom + left], LATTICE[bottom + right], fx);
    lerp(upper, lower, fy)
}

// Clocks are f64 and grow for as long as the daemon runs. Each term is wrapped
// before it becomes an f32, or the motion would turn jerky after days.

/// A phase for `sin` and `cos`.
pub fn turn(phase: f64) -> f32 {
    phase.rem_euclid(TAU) as f32
}

/// An offset for `noise`.
pub fn lap(offset: f64) -> f32 {
    offset.rem_euclid(64.0) as f32
}

/// Bilinear sample of a square grid; `x` and `y` must stay below `side - 1`.
#[inline(always)]
pub fn sample(grid: &[f32], side: usize, x: f32, y: f32) -> f32 {
    let (col, row) = (x as usize, y as usize);
    let (fx, fy) = (x - col as f32, y - row as f32);
    let at = row * side + col;
    let (upper, lower) = (&grid[at..at + 2], &grid[at + side..at + side + 2]);
    (upper[0] * (1.0 - fx) + upper[1] * fx) * (1.0 - fy) + (lower[0] * (1.0 - fx) + lower[1] * fx) * fy
}
