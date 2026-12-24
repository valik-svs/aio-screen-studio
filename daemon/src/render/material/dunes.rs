//! A port of the frontend's `materials/dunes.ts`.

use super::shared::*;

const N: usize = 160;
const AREA: usize = N * N;

const LOOKS: [[u32; 5]; 3] = [
    [0x5a2f17, 0x94592e, 0xc98f56, 0xe4b981, 0xf8e0b4], // Sand
    [0x66727c, 0xa3adb3, 0xd3d8d8, 0xeceeea, 0xffffff], // Salt
    [0x050506, 0x131214, 0x262326, 0x4b4446, 0xa08a7c], // Volcanic
];
const VOLCANIC: usize = 2;

struct Flying {
    x: f32,
    y: f32,
    s: f32,
    k: f32,
}

/// Wind picks sand up and drops it downwind; the ripples appear by themselves.
pub struct Dunes {
    random: Random,
    height: Vec<f32>,
    blown: Vec<f32>,
    grain: Vec<f32>,
    /// Broad unevenness of the ground, the same in every frame.
    ground: Vec<f32>,
    /// Sideways part of the wind over a coarse grid.
    sway: [f32; 256],
    flying: Vec<Flying>,
    due: f32,
    hops: u32,
    t: f64,
}

impl Dunes {
    pub fn new() -> Self {
        let mut r = Random(33);
        let (height, grain) = (0..AREA).map(|_| ((r.next() - 0.5) * 0.5, r.next() - 0.5)).unzip();
        let flying =
            (0..46).map(|_| Flying { x: r.next(), y: r.next(), s: 0.5 + r.next(), k: r.next() * 9.0 }).collect();
        let part = |i: usize| i as f32 / N as f32 * 2.2;
        let ground = (0..AREA).map(|i| (noise(part(i % N) + 5.0, part(i / N)) - 0.5) * 0.2).collect();
        Self {
            random: r,
            height,
            blown: vec![0.0; AREA],
            grain,
            ground,
            sway: [0.0; 256],
            flying,
            due: 0.0,
            hops: 0,
            t: 0.0,
        }
    }

    /// One hop of every grain, then slopes too steep to stand settle.
    fn hop(&mut self, knobs: &[f32]) {
        let length = lerp(3.5, 11.0, knobs[1]);
        let lift = 2.4 * (1.0 + knobs[1]);
        if self.hops % 8 == 0 {
            let drift = lap(self.hops as f64 * 0.0012);
            for (i, sway) in self.sway.iter_mut().enumerate() {
                *sway = (noise((i & 15) as f32 * 0.45, (i >> 4) as f32 * 0.45 + drift) - 0.5) * 0.7;
            }
        }
        self.hops = self.hops.wrapping_add(1);
        let (height, blown) = (&mut self.height, &mut self.blown);
        blown.copy_from_slice(height);
        for (row, line) in height.chunks_exact(N).enumerate() {
            for (col, &h) in line.iter().enumerate() {
                let far = (length + lift * h.clamp(-2.0, 2.0)).max(0.3);
                let x = col as f32 + far;
                let y = row as f32 + far * self.sway[(row >> 4) * 16 + (col >> 4)] + N as f32;
                let (x0, y0) = (x as usize, y as usize);
                let (fx, fy) = (x - x0 as f32, y - y0 as f32);
                let (top, bottom) = (y0 % N * N, (y0 + 1) % N * N);
                let (left, right) = (x0 % N, (x0 + 1) % N);
                blown[row * N + col] -= 0.32;
                blown[top + left] += 0.32 * (1.0 - fx) * (1.0 - fy);
                blown[top + right] += 0.32 * fx * (1.0 - fy);
                blown[bottom + left] += 0.32 * (1.0 - fx) * fy;
                blown[bottom + right] += 0.32 * fx * fy;
            }
        }
        for (row, line) in height.chunks_exact_mut(N).enumerate() {
            let near = |row: usize| &blown[row % N * N..row % N * N + N];
            let (above, here, below) = (near(row + N - 1), near(row), near(row + 1));
            let mean = |left: usize, col: usize, right: usize| {
                here[col] * 0.1965
                    + 0.15 * (above[col] + below[col] + here[left] + here[right])
                    + 0.05 * (above[left] + above[right] + below[left] + below[right])
            };
            line[0] = mean(N - 1, 0, 1);
            line[N - 1] = mean(N - 2, N - 1, 0);
            for col in 1..N - 1 {
                line[col] = mean(col - 1, col, col + 1);
            }
        }
    }
}

impl Material for Dunes {
    fn size(&self) -> usize {
        N
    }
    fn warm(&self) -> u32 {
        160
    }

    fn settle(&mut self, knobs: &[f32], _drive: f32) {
        self.hop(knobs);
    }

    fn step(&mut self, knobs: &[f32], drive: f32) {
        self.t += TICK as f64;
        let wind = 0.04 + knobs[0] * 0.8 + drive * 0.9;
        self.due = (self.due + TICK * wind * 26.0).min(4.0);
        while self.due > 1.0 {
            self.hop(knobs);
            self.due -= 1.0;
        }
        let bob = turn(self.t * 2.0);
        for grain in &mut self.flying {
            grain.x += TICK * (0.25 + wind * 0.75) * grain.s;
            grain.y += TICK * (bob + grain.k).sin() * 0.03;
            if grain.x > 1.05 {
                grain.x = -0.05;
                grain.y = self.random.next();
            }
        }
    }

    fn paint(&mut self, out: &mut [u8], knobs: &[f32], drive: f32, look: usize) {
        let sand = ramp(&LOOKS[look]);
        let (rough, sparkle) = if look == VOLCANIC { (9.0, 34.0 * 1.6) } else { (15.0, 34.0) };
        let relief = lerp(0.35, 1.5, knobs[2]) * lerp(1.15, 0.7, knobs[1]);
        let (sun_y, sun_x) = lerp(-0.55, 0.75, knobs[3]).sin_cos();
        let middle = lerp(0.5, 0.56, knobs[3]) + 0.08;
        let h = &self.height;
        for (i, px) in out.chunks_exact_mut(4).enumerate() {
            let (row, col) = (i / N, i % N);
            let here = h[i];
            let right = h[if col < N - 1 { i + 1 } else { row * N }];
            let second = h[if col < N - 2 { i + 2 } else { i }];
            let below = h[if row < N - 1 { i + N } else { col }];
            let along = right - here + (second - right) * 0.5;
            let slope = (along * 0.67 * sun_x + (below - here) * sun_y) * relief;
            let slope = slope / (1.0 + slope.abs() * 0.75);
            let (x, y) = (col as f32 / N as f32 - 0.5, row as f32 / N as f32 - 0.5);
            let light = middle + slope * 0.62 + self.ground[i] - (x * sun_x + y * sun_y) * 0.14 + here * 0.02;
            let light = light.clamp(0.0, 0.999);
            let glitter = self.grain[(i * 7 + 13) % AREA] > 0.494;
            let speck = self.grain[i] * rough + if glitter { sparkle * light } else { 0.0 };
            let c = shade(&sand, light);
            for i in 0..3 {
                px[i] = byte(c[i] + speck);
            }
        }
        let count = ((knobs[0] * 0.6 + drive * 0.7) * 46.0) as usize;
        for grain in self.flying.iter().take(count) {
            let (row, head) = (floor(grain.y * N as f32), floor(grain.x * N as f32));
            if row < 0 || row >= N as i32 {
                continue;
            }
            let length = (3.0 + grain.s * 6.0) as i32;
            for back in 0..length {
                let col = head - back;
                if col < 0 || col >= N as i32 {
                    continue;
                }
                let o = (row as usize * N + col as usize) * 4;
                let glow = 30.0 * (1.0 - back as f32 / length as f32) * grain.s;
                for (v, share) in out[o..o + 3].iter_mut().zip([1.0, 0.9, 0.75]) {
                    *v = byte(*v as f32 + glow * share);
                }
            }
        }
    }
}
