//! A port of the frontend's `materials/wax.ts`.

use super::shared::*;

const N: usize = 160;

const WAX: [[u32; 6]; 3] = [
    [0x5a0f0a, 0xa3200c, 0xdd4a10, 0xf78a22, 0xffc65a, 0xfff0b8],
    [0x06302a, 0x0b5a45, 0x1d8a5a, 0x5fb56a, 0xb4dc86, 0xf3f9c8],
    [0x4a3527, 0x7d5b41, 0xb28a63, 0xdcbb90, 0xf3e0bd, 0xfffaf0],
];
const BACK: [[u32; 4]; 3] = [
    [0x160504, 0x2a0806, 0x4b0f08, 0x8a230c],
    [0x020f10, 0x04191a, 0x062a28, 0x0c4a3e],
    [0x0e0a08, 0x17110d, 0x271c14, 0x4b3523],
];

struct Drop {
    x: f32,
    y: f32,
    vx: f32,
    vy: f32,
    r: f32,
    /// The radius it grows to.
    full: f32,
    heat: f32,
    phase: f32,
    pace: f32,
    dying: bool,
}

/// Wax that warms at the bottom, rises, cools and sinks.
pub struct Wax {
    random: Random,
    t: f64,
    drops: Vec<Drop>,
    sized: f32,
}

/// What the drops add up to at one point of a row.
#[derive(Clone, Copy, Default)]
struct Point {
    thick: f32,
    warmth: f32,
    gx: f32,
    gy: f32,
}

impl Wax {
    pub fn new() -> Self {
        let mut random = Random(3);
        let t = random.next() as f64 * 50.0;
        Self { random, t, drops: Vec::new(), sized: -1.0 }
    }

    fn add(&mut self, knobs: &[f32], y: Option<f32>) {
        let r = &mut self.random;
        let x = 0.15 + r.next() * 0.7;
        let y = y.unwrap_or_else(|| 0.1 + r.next() * 0.85);
        let full = radius(r, knobs);
        let (heat, phase, pace) = (r.next(), r.next() * 9.0, 0.55 + r.next() * 0.95);
        self.drops.push(Drop { x, y, vx: 0.0, vy: 0.0, r: 0.02, full, heat, phase, pace, dying: false });
    }
}

fn radius(r: &mut Random, knobs: &[f32]) -> f32 {
    lerp(0.05, 0.118, knobs[2]) * (0.72 + r.next() * 0.6)
}

impl Material for Wax {
    fn size(&self) -> usize {
        N
    }
    fn warm(&self) -> u32 {
        100
    }

    fn step(&mut self, knobs: &[f32], drive: f32) {
        let dt = TICK;
        self.t += dt as f64;
        let boil = 0.22 + knobs[0] * 0.75 + drive * drive * 1.25;
        let drag = lerp(1.1, 7.5, knobs[1]);
        if self.sized != knobs[2] {
            self.sized = knobs[2];
            for drop in &mut self.drops {
                drop.full = radius(&mut self.random, knobs);
            }
        }
        let wanted = (lerp(13.0, 4.5, knobs[2]) * lerp(0.55, 1.4, knobs[3])).round() as usize;
        let alive = self.drops.iter().filter(|d| !d.dying).count();
        if alive < wanted {
            let y = (self.drops.len() >= 3).then_some(0.97);
            self.add(knobs, y);
        }
        if alive > wanted + 1 {
            if let Some(drop) = self.drops.iter_mut().find(|d| !d.dying) {
                drop.dying = true;
            }
        }
        let sway = (self.t * 0.23).rem_euclid(std::f64::consts::TAU) as f32;
        let slow = (-drag * dt).exp();
        for i in (0..self.drops.len()).rev() {
            let (others, rest) = self.drops.split_at_mut(i);
            let drop = &mut rest[0];
            let heating = smooth(0.74, 0.94, drop.y);
            let cooling = 1.0 - smooth(0.1, 0.3, drop.y);
            let exchange = (0.14 + boil * 0.34) * drop.pace;
            drop.heat +=
                ((1.05 - drop.heat) * heating + (-0.02 - drop.heat) * cooling * 1.1 + (0.42 - drop.heat) * 0.015)
                    * dt
                    * exchange;
            let mut ax = (sway + drop.phase * 3.0).sin() * 0.035 * boil + (0.5 - drop.x) * 0.03;
            let mut ay = -(drop.heat - 0.5) * 1.5 * boil * drop.pace;
            for other in others {
                let (dx, dy) = (drop.x - other.x, drop.y - other.y);
                let reach = (drop.r + other.r) * 1.3;
                let square = dx * dx + dy * dy;
                if square >= reach * reach {
                    continue;
                }
                let distance = square.sqrt() + 1e-4;
                let push = (1.0 - distance / reach) * 0.8 / distance;
                let shared = (other.heat - drop.heat) * dt * 0.1;
                ax += dx * push;
                ay += dy * push;
                other.vx -= dx * push * dt;
                other.vy -= dy * push * dt;
                drop.heat += shared;
                other.heat -= shared;
            }
            drop.vx = (drop.vx + ax * dt) * slow;
            drop.vy = (drop.vy + ay * dt * (drag * 0.28 + 0.7)) * slow;
            drop.x += drop.vx * dt;
            drop.y += drop.vy * dt;
            let wall = drop.r * 0.7;
            if drop.x < wall {
                drop.x = wall;
                drop.vx = drop.vx.abs() * 0.3;
            }
            if drop.x > 1.0 - wall {
                drop.x = 1.0 - wall;
                drop.vx = -drop.vx.abs() * 0.3;
            }
            if !(0.02..=1.0).contains(&drop.y) {
                drop.y = drop.y.clamp(0.02, 1.0);
                drop.vy = 0.0;
            }
            drop.r += (if drop.dying { 0.0 } else { drop.full } - drop.r) * (dt * 1.6).min(1.0);
            if drop.dying && drop.r < 0.008 {
                self.drops.remove(i);
            }
        }
    }

    fn paint(&mut self, out: &mut [u8], knobs: &[f32], drive: f32, look: usize) {
        let (wax, back) = (ramp(&WAX[look]), ramp(&BACK[look]));
        let pool = lerp(0.0, 0.13, knobs[3]);
        let lamp = 0.55 + drive * 0.5 + knobs[0] * 0.2;
        // The surfaces of the pool the drops rise from and of the thinner one under the lid.
        let (w5, w37, w3) = (turn(self.t * 0.5), turn(self.t * 0.37), turn(self.t * 0.3));
        let surface: [(f32, f32); N] = std::array::from_fn(|col| {
            let u = col as f32 / N as f32;
            let low = 1.0 - pool - 0.018 * (u * 7.0 + w5).sin() - 0.014 * (u * 13.0 - w37).sin();
            (low, pool * 0.45 + 0.012 * (u * 9.0 - w3).sin())
        });
        for (row, line) in out.chunks_exact_mut(N * 4).enumerate() {
            let v = (row as f32 + 0.5) / N as f32;
            let mut points = [Point::default(); N];
            for drop in &self.drops {
                let reach = drop.r * 2.15;
                let dy = v - drop.y;
                let half = reach * reach - dy * dy;
                if half <= 0.0 {
                    continue;
                }
                let wide = half.sqrt();
                let scale = 1.0 / (reach * reach);
                let from = (((drop.x - wide) * N as f32) as usize).saturating_sub(1).min(N);
                let to = (((drop.x + wide) * N as f32) as usize + 2).min(N);
                for (col, point) in points.iter_mut().enumerate().take(to).skip(from) {
                    let dx = (col as f32 + 0.5) / N as f32 - drop.x;
                    let near = (1.0 - (dx * dx + dy * dy) * scale).max(0.0);
                    let square = near * near;
                    point.thick += square * near;
                    point.warmth += square * near * drop.heat;
                    point.gx += dx * square * scale;
                    point.gy += dy * square * scale;
                }
            }
            for ((px, point), &(low, high)) in line.chunks_exact_mut(4).zip(&points).zip(&surface) {
                let Point { mut thick, mut warmth, gx, mut gy } = *point;
                if v > 0.7 {
                    let deep = (v - low) * 9.0 + 0.3;
                    if deep > 0.0 {
                        thick += deep * deep;
                        warmth += deep * deep * 0.95;
                        gy -= deep * 3.0;
                    }
                } else if v < 0.2 && pool > 0.02 {
                    let deep = (high - v) * 9.0 + 0.3;
                    if deep > 0.0 {
                        thick += deep * deep;
                        warmth += deep * deep * 0.12;
                        gy += deep * 3.0;
                    }
                }
                let heat = if thick > 1e-4 { warmth / thick } else { 0.0 };
                let edge = (6.0 * (gx * gx + gy * gy).sqrt() / N as f32 * 0.75).max(0.012);
                let cover = smooth(-edge, edge, thick - 0.285);
                let halo = smooth(-0.1, 0.3, thick) * (1.0 - cover);
                let mut c = *shade(&back, v * v * (0.55 + 0.4 * lamp) + halo * (0.1 + heat * 0.3) * lamp + 0.04);
                if cover > 0.0 {
                    let flat = 0.85 - ((thick - 0.28) * 1.5).clamp(0.0, 1.0) * 0.5;
                    let (nx, ny) = (gx * flat, gy * flat);
                    let nz = 1.0 / (1.0 + nx * nx + ny * ny).sqrt();
                    let below = ny * nz * 0.5 + 0.5;
                    let facing = ((-nx * 0.5 - ny * 0.62) * nz + nz * 0.52).clamp(0.0, 1.0);
                    let tone = heat * 0.62 + (v - 0.5) * 0.22 + below * 0.5 + (drive - 0.4) * 0.22 - 0.13;
                    let front = shade(&wax, tone);
                    let glint = facing.powi(9) * 120.0;
                    let rim = 1.0 - 0.42 * (1.0 - nz).powf(1.3);
                    for (i, share) in [1.0, 0.8, 0.6].into_iter().enumerate() {
                        c[i] = lerp(c[i], front[i] * rim + glint * share, cover);
                    }
                }
                for i in 0..3 {
                    px[i] = byte(c[i]);
                }
            }
        }
    }
}
