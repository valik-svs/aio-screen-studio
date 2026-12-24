//! A port of the frontend's `materials/ink.ts`. The flow is chaotic, so long
//! runs here and in the editor look alike rather than identical.

use std::mem::swap;

use super::shared::*;

/// Ink is carried on a grid of `N`, the water moves on one of half that.
const N: usize = 128;
const M: usize = 64;

struct Look {
    water: Rgb,
    milk: bool,
    /// The two inks: what they absorb, or in milk mode their own colours.
    a: Rgb,
    b: Rgb,
}

const LOOKS: [Look; 3] = [
    Look { water: rgb(0xefeade), milk: false, a: [2.5, 1.75, 0.72], b: [0.35, 1.5, 1.75] },
    Look { water: rgb(0xece6da), milk: false, a: [1.9, 1.95, 2.05], b: [0.7, 1.5, 2.1] },
    Look { water: rgb(0x08161f), milk: true, a: rgb(0xf3e9d8), b: rgb(0xc98f5f) },
];

struct Falling {
    x: f32,
    y: f32,
    left: f32,
    second: bool,
    r: f32,
    push: f32,
}

/// Drops of ink in water: a small fluid simulation that keeps its curls.
pub struct Ink {
    random: Random,
    t: f64,
    wait: f32,
    falling: Vec<Falling>,
    u: Vec<f32>,
    v: Vec<f32>,
    next_u: Vec<f32>,
    next_v: Vec<f32>,
    pressure: Vec<f32>,
    divergence: Vec<f32>,
    curl: Vec<f32>,
    /// Amounts of the two inks.
    ink: Vec<[f32; 2]>,
    next_ink: Vec<[f32; 2]>,
}

/// The cells within `reach` of `centre`, between `low` and `high`.
fn around(centre: f32, reach: f32, low: usize, high: usize) -> std::ops::Range<usize> {
    low.max((centre - reach) as usize)..high.min((centre + reach).ceil() as usize)
}

impl Ink {
    pub fn new() -> Self {
        let water = || vec![0.0; M * M];
        let ink = || vec![[0.0; 2]; N * N];
        Self {
            random: Random(5),
            t: 0.0,
            wait: 0.0,
            falling: Vec::new(),
            u: water(),
            v: water(),
            next_u: water(),
            next_v: water(),
            pressure: water(),
            divergence: water(),
            curl: water(),
            ink: ink(),
            next_ink: ink(),
        }
    }

    fn splat(&mut self, drop: &Falling) {
        let (n, m) = (N as f32, M as f32);
        let (cx, cy) = (drop.x * n, drop.y * n);
        let reach = (drop.r * n * 2.4).ceil();
        let scale = 1.0 / (drop.r * drop.r * n * n);
        for row in around(cy, reach, 0, N) {
            for col in around(cx, reach, 0, N) {
                let far = ((col as f32 - cx).powi(2) + (row as f32 - cy).powi(2)) * scale;
                if far < 5.0 {
                    let held = &mut self.ink[row * N + col][drop.second as usize];
                    *held = (*held + TICK * 14.0 * (-far).exp()).min(2.6);
                }
            }
        }
        let wide = drop.r * 1.3;
        let (cx, cy) = (drop.x * m, drop.y * m);
        let reach = (wide * m * 2.4).ceil();
        let scale = 1.0 / (wide * wide * m * m);
        for row in around(cy, reach, 1, M - 1) {
            for col in around(cx, reach, 1, M - 1) {
                let near = (-((col as f32 - cx).powi(2) + (row as f32 - cy).powi(2)) * scale).exp();
                self.u[row * M + col] += drop.push * TICK * 5.0 * near;
                self.v[row * M + col] += TICK * 5.0 * near;
            }
        }
    }

    /// Water does not compress: solves for the pressure and takes its slope away.
    fn project(&mut self) {
        let (u, v, p, d) = (&mut self.u, &mut self.v, &mut self.pressure, &mut self.divergence);
        for row in 1..M - 1 {
            for i in row * M + 1..row * M + M - 1 {
                d[i] = (u[i + 1] - u[i - 1] + v[i + M] - v[i - M]) * 0.5;
                p[i] *= 0.85;
            }
        }
        for _ in 0..12 {
            for row in 1..M - 1 {
                // One row at a time, with the rows beside it held apart: no bounds checks inside.
                let (above, rest) = p[(row - 1) * M..(row + 2) * M].split_at_mut(M);
                let (here, below) = rest.split_at_mut(M);
                let (above, below, d) = (&above[..M], &below[..M], &d[row * M..row * M + M]);
                let mut left = here[0];
                for i in 1..M - 1 {
                    left = (left + here[i + 1] + above[i] + below[i] - d[i]) * 0.25;
                    here[i] = left;
                }
            }
        }
        for i in 0..M {
            p[i] = p[i + M];
            p[(M - 1) * M + i] = p[(M - 2) * M + i];
            p[i * M] = p[i * M + 1];
            p[i * M + M - 1] = p[i * M + M - 2];
        }
        for row in 1..M - 1 {
            for i in row * M + 1..row * M + M - 1 {
                u[i] -= (p[i + 1] - p[i - 1]) * 0.5;
                v[i] -= (p[i + M] - p[i - M]) * 0.5;
            }
        }
    }

    /// Everything is carried by the flow: looks back to where it came from.
    fn carry(&mut self, drag: f32, fade: f32) {
        let back = TICK * M as f32 * 0.5;
        let edge = M as f32 - 1.001;
        for row in 0..M {
            for col in 0..M {
                let i = row * M + col;
                let x = (col as f32 - self.u[i] * back).clamp(0.0, edge);
                let y = (row as f32 - self.v[i] * back).clamp(0.0, edge);
                self.next_u[i] = sample(&self.u, M, x, y) * drag;
                self.next_v[i] = sample(&self.v, M, x, y) * drag;
            }
        }
        swap(&mut self.u, &mut self.next_u);
        swap(&mut self.v, &mut self.next_v);
        for i in 0..M {
            self.u[i * M] = 0.0;
            self.u[i * M + M - 1] = 0.0;
            self.v[i] = 0.0;
            self.v[(M - 1) * M + i] = 0.0;
        }
        let far = N as f32 - 1.001;
        for (row, line) in self.next_ink.chunks_exact_mut(N).enumerate() {
            let my = (row as f32 / 2.0).min(edge);
            for (col, out) in line.iter_mut().enumerate() {
                let mx = (col as f32 / 2.0).min(edge);
                let x = (col as f32 - sample(&self.u, M, mx, my) * back * 2.0).clamp(0.0, far);
                let y = (row as f32 - sample(&self.v, M, mx, my) * back * 2.0).clamp(0.0, far);
                let (x0, y0) = (x as usize, y as usize);
                let (fx, fy) = (x - x0 as f32, y - y0 as f32);
                let at = y0 * N + x0;
                let (upper, lower) = (&self.ink[at..at + 2], &self.ink[at + N..at + N + 2]);
                for c in 0..2 {
                    *out.get_mut(c).unwrap() = ((upper[0][c] * (1.0 - fx) + upper[1][c] * fx) * (1.0 - fy)
                        + (lower[0][c] * (1.0 - fx) + lower[1][c] * fx) * fy)
                        * fade;
                }
            }
        }
        swap(&mut self.ink, &mut self.next_ink);
    }
}

impl Material for Ink {
    fn size(&self) -> usize {
        N
    }
    fn warm(&self) -> u32 {
        150
    }

    fn step(&mut self, knobs: &[f32], drive: f32) {
        let dt = TICK;
        self.t += dt as f64;
        self.wait -= dt * (0.16 + knobs[0] * 1.1 + drive * 0.9);
        if self.wait <= 0.0 {
            let r = &mut self.random;
            self.wait = 0.55 + r.next() * 0.6;
            self.falling.push(Falling {
                x: 0.1 + r.next() * 0.8,
                y: 0.1 + r.next() * r.next() * 0.3,
                left: 0.2,
                second: r.next() < 0.3,
                r: lerp(0.018, 0.06, knobs[1]) * (0.7 + r.next() * 0.6),
                push: (r.next() - 0.5) * 1.6,
            });
        }
        let mut falling = std::mem::take(&mut self.falling);
        for drop in falling.iter_mut().rev() {
            drop.left -= dt;
            self.splat(drop);
        }
        falling.retain(|drop| drop.left >= 0.0);
        self.falling = falling;

        // Ink is heavier than water; near the bottom slow springs lift it again.
        let spring = 0.12 + drive * 0.9;
        let (drift, change) = (lap(self.t * 0.15), lap(self.t * 0.2));
        let lift: [f32; M] = std::array::from_fn(|col| noise(col as f32 * 6.0 / M as f32 + drift, change) * 2.0 - 0.85);
        for row in 1..M - 1 {
            let depth = spring * smooth(0.6, 1.0, row as f32 / M as f32);
            for col in 1..M - 1 {
                let [a, b] = self.ink[row * 2 * N + col * 2];
                self.v[row * M + col] += dt * (1.15 * (a + b).min(1.4) * 0.55 - depth * lift[col]);
            }
        }

        // Vorticity confinement: gives back the curls that the coarse grid smears.
        let (u, v, curl) = (&mut self.u, &mut self.v, &mut self.curl);
        for row in 1..M - 1 {
            for i in row * M + 1..row * M + M - 1 {
                curl[i] = (v[i + 1] - v[i - 1] - u[i + M] + u[i - M]) * 0.5;
            }
        }
        let swirl = lerp(0.42, 0.08, knobs[2]);
        for row in 2..M - 2 {
            for i in row * M + 2..row * M + M - 2 {
                let gx = curl[i + 1].abs() - curl[i - 1].abs();
                let gy = curl[i + M].abs() - curl[i - M].abs();
                let force = curl[i] * swirl * dt * 9.0 / ((gx * gx + gy * gy).sqrt() + 1e-4);
                u[i] += gy * force;
                v[i] -= gx * force;
            }
        }

        self.project();
        let drag = (-dt * lerp(0.12, 2.6, knobs[2])).exp();
        let fade = (-dt * lerp(0.035, 0.5, knobs[3])).exp();
        self.carry(drag, fade);
    }

    fn paint(&mut self, out: &mut [u8], _knobs: &[f32], _drive: f32, look: usize) {
        let Look { water, milk, a, b } = &LOOKS[look];
        let ink = &self.ink;
        let sum = |i: usize| ink[i][0] + ink[i][1];
        for (i, px) in out.chunks_exact_mut(4).enumerate() {
            let (row, col) = (i / N, i % N);
            let [one, two] = ink[i];
            let left = sum(if col > 0 { i - 1 } else { i });
            let above = sum(if row > 0 { i - N } else { i });
            let relief = (2.0 * (one + two) - left - above).clamp(-0.6, 0.6);
            let (x, y) = (col as f32 / N as f32 - 0.5, row as f32 / N as f32 - 0.5);
            let vignette = 1.0 - (x * x + y * y) * if *milk { 0.7 } else { 0.22 };
            if *milk {
                let cover = 1.0 - (-one * 1.5).exp();
                let under = 1.0 - (-two * 1.6).exp();
                let light = 1.0 + relief * 0.55;
                for c in 0..3 {
                    let behind = lerp(water[c] * vignette * (1.5 - y), b[c] * light, under);
                    px[c] = byte(lerp(behind, a[c] * light, cover * (1.0 - under * 0.4)));
                }
            } else {
                let light = vignette * (1.0 + relief * 0.16);
                for c in 0..3 {
                    px[c] = byte(water[c] * light * (-one * 1.25 * a[c] - two * 1.15 * b[c]).exp());
                }
            }
        }
    }
}
