//! A port of the frontend's `materials/curtain.ts`.

use super::shared::*;

const N: usize = 160;
/// The waterline.
const SHORE: usize = 115;
const RAYS: usize = 416;

struct Look {
    zenith: Rgb,
    horizon: Rgb,
    light: [Rgb; 4],
}

const LOOKS: [Look; 3] = [
    Look {
        zenith: rgb(0x030a12),
        horizon: rgb(0x0a2428),
        light: [rgb(0xb9ffc0), rgb(0x35d98a), rgb(0x1a8f86), rgb(0x8a2f4a)],
    },
    Look {
        zenith: rgb(0x0b0709),
        horizon: rgb(0x2a1216),
        light: [rgb(0xffe0a0), rgb(0xf0704a), rgb(0xb02a3c), rgb(0x5a1430)],
    },
    Look {
        zenith: rgb(0x040a14),
        horizon: rgb(0x0d2434),
        light: [rgb(0xe4fbff), rgb(0x6cc8e0), rgb(0x2a7fae), rgb(0x28507a)],
    },
];

struct Star {
    x: usize,
    y: usize,
    bright: f32,
    phase: f32,
}

/// Northern lights: three folded curtains of rays over a shore and its reflection.
pub struct Curtain {
    t: f64,
    light: Vec<Rgb>,
    stars: Vec<Star>,
}

impl Curtain {
    pub fn new() -> Self {
        let mut r = Random(21);
        let t = r.next() as f64 * 90.0;
        let stars = (0..44)
            .map(|_| Star {
                x: (r.next() * N as f32) as usize,
                y: (r.next() * N as f32 * 0.66) as usize,
                bright: 0.25 + r.next().powi(3) * 0.75,
                phase: r.next() * 9.0,
            })
            .collect();
        Self { t, light: vec![[0.0; 3]; N * SHORE], stars }
    }

    fn rays(&mut self, knobs: &[f32], drive: f32, colors: &[Rgb; 4]) {
        self.light.fill([0.0; 3]);
        let fold = lerp(0.02, 0.15, knobs[1]);
        let tall = lerp(0.2, 0.62, knobs[2]);
        let power = lerp(0.7, 2.5, knobs[3]) * (0.8 + drive * 0.9);
        let blush = (0.3 + drive * 1.3) * 1.4;
        for layer in 0..3 {
            let l = layer as f32;
            let s = self.t * (0.16 + layer as f64 * 0.03) + layer as f64 * 13.7;
            let at = |rate: f64| lap(s * rate);
            let (s1, s03, s16, s07, s24, s12, s06) = (at(1.0), at(0.3), at(1.6), at(0.7), at(2.4), at(1.2), at(0.6));
            for ray in 0..RAYS {
                let u = ray as f32 / RAYS as f32 * 1.7 - 0.35;
                let slow = noise(u * 3.1 + s1, l * 7.0 + s03) - 0.5;
                let quick = noise(u * 7.3 - s16, l * 5.0 + 40.0) - 0.5;
                let x = (u + fold * (slow * 3.1 + quick * 1.5 * (1.0 + drive * 0.5))) * N as f32;
                let col = floor(x);
                if col < 0 || col >= N as i32 - 1 {
                    continue;
                }
                let sag = (noise(u * 2.2 - s07, l * 3.0 + 9.0) - 0.5) * 0.3 * (0.5 + knobs[1]);
                let foot = (0.56 - l * 0.13 + sag) * N as f32;
                let fine = noise(u * 46.0 + s24, s12 + l * 9.0);
                let broad = noise(u * 13.0 - s1, l + 20.0);
                let bright = (0.16 + fine * fine * 0.9 + broad * 0.4)
                    * smooth(0.12, 0.55, noise(u * 1.7 + s06, l * 11.0 + 3.0))
                    * power
                    * (1.0 - l * 0.2)
                    * 0.3;
                if bright <= 0.0 {
                    continue;
                }
                let length = tall * (1.0 - l * 0.22) * (0.45 + fine * 0.55 + broad * 0.4) * N as f32;
                let step = 1.0 / length;
                let share = x - col as f32;
                let to = (foot as usize + 4).min(SHORE - 1);
                // Up the ray the light falls off by the same factor from pixel to pixel.
                let from = (foot - length).max(0.0) as usize;
                let gain = (2.1 * step).exp();
                let mut fade = (-(foot - from as f32) * step * 2.1).exp();
                for row in from..=to {
                    let up = (foot - row as f32) * step;
                    let glow = if up < 0.0 { smooth(-4.0 * step, 0.0, up) } else { (1.0 - up) * fade };
                    fade *= gain;
                    let (band, f) = if up < 0.12 {
                        (0, (up / 0.12).max(0.0))
                    } else if up < 0.45 {
                        (1, (up - 0.12) / 0.33)
                    } else {
                        (2, ((up - 0.45) / 0.5).min(1.0))
                    };
                    let amount = glow * bright;
                    let (low, high) = (&colors[band], &colors[band + 1]);
                    let mut add = [0, 1, 2].map(|c| lerp(low[c], high[c], f) * amount);
                    if band == 2 {
                        add[0] *= 1.0 + f * blush;
                    }
                    let o = row * N + col as usize;
                    let near = &mut self.light[o..o + 2];
                    for c in 0..3 {
                        near[0][c] += add[c] * (1.0 - share);
                        near[1][c] += add[c] * share;
                    }
                }
            }
        }
    }
}

impl Material for Curtain {
    fn size(&self) -> usize {
        N
    }
    fn warm(&self) -> u32 {
        1
    }

    fn step(&mut self, knobs: &[f32], drive: f32) {
        self.t += (TICK * (0.25 + knobs[0] * 1.1 + drive * 1.3)) as f64;
    }

    fn paint(&mut self, out: &mut [u8], knobs: &[f32], drive: f32, look: usize) {
        let Look { zenith, horizon, light } = &LOOKS[look];
        self.rays(knobs, drive, light);
        for (i, (px, light)) in out.chunks_exact_mut(4).zip(&self.light).enumerate() {
            let low = ((i / N) as f32 / SHORE as f32).powi(3);
            for c in 0..3 {
                let glow = if light[c] > 0.0 { 255.0 * (1.0 - (-light[c] / 170.0).exp()) } else { 0.0 };
                px[c] = byte(lerp(zenith[c], horizon[c], low) + glow);
            }
        }
        let twinkle = turn(self.t * 2.0);
        for star in &self.stars {
            let o = (star.y * N + star.x) * 4;
            let clear = (1.0 - out[o + 1] as f32 / 130.0).clamp(0.0, 1.0);
            let glow = star.bright * (150.0 + 60.0 * (twinkle + star.phase).sin()) * clear;
            for v in &mut out[o..o + 3] {
                *v = byte(*v as f32 + glow);
            }
        }
        // Hills on the far shore.
        for col in 0..N {
            let u = col as f32 / N as f32;
            let peak = 0.1 * (-(u - 0.86).powi(2) * 22.0).exp();
            let rise = (noise(u * 5.0 + 3.0, 1.0) * 0.055 + noise(u * 17.0, 5.0) * 0.018 + peak) * N as f32;
            let top = SHORE as f32 - rise;
            for row in top.max(0.0) as usize..SHORE {
                let cover = (row as f32 - top).clamp(0.0, 1.0);
                let o = (row * N + col) * 4;
                for c in 0..3 {
                    out[o + c] = byte(lerp(out[o + c] as f32, zenith[c] * 0.55, cover));
                }
            }
        }
        // The water repeats what is above it, broken by ripples.
        let (above, water) = out.split_at_mut(SHORE * N * 4);
        let (roll, drift) = (turn(self.t * 1.5), lap(self.t * 0.3));
        for (down, line) in water.chunks_exact_mut(N * 4).enumerate() {
            let d = down as f32;
            let depth = d / (N - SHORE) as f32;
            for (col, px) in line.chunks_exact_mut(4).enumerate() {
                let bend = noise(col as f32 * 0.07, d * 0.3 + drift) * 7.0;
                let wave = (d * 1.35 - roll + bend).sin() * (0.3 + depth * 1.6);
                let shore = SHORE as f32 - 1.0;
                let from_row = (shore - d * 1.9 + wave * 2.2).clamp(0.0, shore) as usize;
                let from_col = (col as f32 + wave).clamp(0.0, N as f32 - 1.0) as usize;
                let from = (from_row * N + from_col) * 4;
                for c in 0..3 {
                    px[c] = byte(above[from + c] as f32 * (0.62 - depth * 0.25) + zenith[c] * 0.5);
                }
            }
        }
    }
}
