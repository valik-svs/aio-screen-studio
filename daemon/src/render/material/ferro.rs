//! A port of the frontend's `materials/ferro.ts`.

use std::f64::consts::TAU;

use super::shared::*;

const N: usize = 160;
const LAST: f32 = N as f32 - 1.0;

struct Look {
    lit: Rgb,
    dim: Rgb,
    key: Rgb,
    rim: Rgb,
}

const LOOKS: [Look; 3] = [
    Look { lit: rgb(0xa5301c), dim: rgb(0x6a170e), key: rgb(0xffe9d2), rim: rgb(0xff8a5a) },
    Look { lit: rgb(0x5d7178), dim: rgb(0x2c3a40), key: rgb(0xf2fbff), rim: rgb(0x8fc0cc) },
    Look { lit: rgb(0x8a6a2c), dim: rgb(0x4a3410), key: rgb(0xfff3d0), rim: rgb(0xe8b860) },
];

#[derive(Default)]
struct Body {
    x: f32,
    y: f32,
    vx: f32,
    vy: f32,
}

impl Body {
    fn pull(&mut self, ax: f32, ay: f32, drag: f32) {
        self.vx += (ax - self.vx * drag) * TICK;
        self.vy += (ay - self.vy * drag) * TICK;
        self.x += self.vx * TICK;
        self.y += self.vy * TICK;
    }
}

struct Spike {
    body: Body,
    /// Where it sits in the puddle around the magnet.
    ox: f32,
    oy: f32,
    /// 0 in the middle, 1 at the rim.
    d: f32,
    h: f32,
    vh: f32,
    k: f32,
}

struct Bead {
    body: Body,
    a: f64,
    r: f32,
}

/// A magnetic liquid raised into spikes by a magnet wandering under it.
pub struct Ferro {
    random: Random,
    t: f64,
    /// Phase of the trembling; kept apart from `t` because sound changes its rate.
    flutter: f64,
    magnet: Body,
    spikes: Vec<Spike>,
    beads: Vec<Bead>,
    power: f32,
    shape: [f32; 2],
    height: Vec<f32>,
    shadow: Vec<f32>,
    fluid: Vec<f32>,
    sharp: Vec<u8>,
}

fn spacing(knobs: &[f32]) -> f32 {
    lerp(0.05, 0.098, knobs[1])
}

impl Ferro {
    pub fn new() -> Self {
        let mut random = Random(9);
        let t = random.next() as f64 * 40.0;
        let beads = (0..9)
            .map(|i| {
                let a = i as f64 * 0.7 + random.next() as f64;
                let body = Body { x: random.next(), y: random.next(), ..Body::default() };
                Bead { a, body, r: 0.012 + random.next() * 0.016 }
            })
            .collect();
        let blank = || vec![0.0; N * N];
        Self {
            random,
            t,
            flutter: t * 3.715,
            magnet: Body { x: 0.5, y: 0.42, ..Body::default() },
            spikes: Vec::new(),
            beads,
            power: 0.5,
            shape: [-1.0; 2],
            height: blank(),
            shadow: blank(),
            fluid: blank(),
            sharp: vec![0; N * N * 4],
        }
    }

    /// Rings of spikes; those already standing keep their place and height.
    fn arrange(&mut self, gap: f32, puddle: f32) {
        let rings = (puddle / gap).round().max(1.0) as usize;
        let mut spikes: Vec<Spike> = Vec::new();
        for ring in 0..=rings {
            let count = (ring * 6).max(1);
            for i in 0..count {
                let angle = i as f32 / count as f32 * 6.2832 + ring as f32 * 0.37;
                let (ox, oy) = (angle.cos() * ring as f32 * gap, angle.sin() * ring as f32 * gap);
                let held = self.spikes.get(spikes.len());
                let (x, y) = held.map_or((self.magnet.x + ox, self.magnet.y + oy), |s| (s.body.x, s.body.y));
                spikes.push(Spike {
                    body: Body { x, y, ..Body::default() },
                    ox,
                    oy,
                    d: ring as f32 / rings as f32,
                    h: held.map_or(0.0, |s| s.h),
                    vh: 0.0,
                    k: self.random.next() * 6.3,
                });
            }
        }
        self.spikes = spikes;
    }
}

impl Material for Ferro {
    fn size(&self) -> usize {
        N
    }
    fn warm(&self) -> u32 {
        90
    }

    fn step(&mut self, knobs: &[f32], drive: f32) {
        let dt = TICK;
        self.t += dt as f64;
        let puddle = lerp(0.11, 0.27, knobs[3]);
        if self.shape != [knobs[1], knobs[3]] {
            self.shape = [knobs[1], knobs[3]];
            self.arrange(spacing(knobs), puddle);
        }

        let t = self.t;
        let wave = |rate: f64, start: f64| turn(t * rate + start).sin();
        let goal_x = 0.5 + wave(0.31, 0.0) * 0.2 + wave(0.83, 0.0) * 0.05;
        let goal_y = 0.42 + wave(0.43, 1.0) * 0.14;
        let magnet = &mut self.magnet;
        magnet.pull((goal_x - magnet.x) * 2.7, (goal_y - magnet.y) * 2.7, 3.4);
        let pull = (0.18 + knobs[0] * 0.62 + drive * 0.5 + wave(0.9, 0.0) * 0.05).clamp(0.0, 1.45);
        self.power += (pull - self.power) * (dt * 3.5).min(1.0);
        let power = self.power;
        let stiff = lerp(70.0, 13.0, knobs[2]);
        let drag = lerp(7.0, 5.5, knobs[2]);
        let jitter = drive * drive;
        self.flutter = (self.flutter + (dt * (2.0 + jitter * 14.0)) as f64).rem_euclid(TAU);
        let flutter = self.flutter as f32;
        for spike in &mut self.spikes {
            let x = magnet.x + spike.ox * (1.0 + power * 0.16);
            let y = magnet.y + spike.oy * (1.0 + power * 0.16);
            let hold = stiff * (1.25 - spike.d * 0.7);
            let body = &mut spike.body;
            body.pull((x - body.x) * hold, (y - body.y) * hold, drag);
            let lag = ((body.vx - magnet.vx).powi(2) + (body.vy - magnet.vy).powi(2)).sqrt();
            let tremble = 1.0 + 0.1 * (flutter + spike.k).sin() * (0.4 + jitter);
            let goal = power * (1.0 - 0.3 * spike.d * spike.d) * tremble - lag * 0.25;
            spike.vh += ((goal.max(0.02) - spike.h) * 60.0 - spike.vh * 7.0) * dt;
            spike.h += spike.vh * dt;
        }
        for bead in &mut self.beads {
            let body = &mut bead.body;
            let (dx, dy) = (magnet.x - body.x, magnet.y - body.y);
            let far = (dx * dx + dy * dy).sqrt() + 0.02;
            let tug = if far > puddle * 0.8 { power * 0.016 / (far * far) } else { 0.0 };
            bead.a += dt as f64 * 0.15;
            let x = 0.5 + (turn(bead.a * 1.3) + bead.r * 900.0).cos() * 0.42;
            let y = 0.5 + turn(bead.a).sin() * 0.42;
            body.pull(dx * tug + (x - body.x) * 0.7, dy * tug + (y - body.y) * 0.7, 2.4);
        }
    }

    fn paint(&mut self, out: &mut [u8], knobs: &[f32], _drive: f32, look: usize) {
        let Look { lit, dim, key, rim } = &LOOKS[look];
        let gap = spacing(knobs);
        let n = N as f32;
        let (height, shadow, fluid) = (&mut self.height, &mut self.shadow, &mut self.fluid);
        height.fill(0.0);
        shadow.fill(0.0);
        fluid.fill(0.0);
        for spike in &self.spikes {
            let (x, y) = (spike.body.x, spike.body.y);
            let h = spike.h.clamp(0.0, 1.5);
            let (dx, dy) = (x - self.magnet.x, y - self.magnet.y);
            let far = (dx * dx + dy * dy).sqrt() + 1e-4;
            let (ux, uy) = (dx / far, dy / far);
            bump(fluid, x, y, gap * 1.35, |far| 0.5 * (1.0 - far) * (1.0 - far));
            let (sx, sy) = (x + 0.02 + h * 0.03 + ux * h * 0.03, y + 0.034 + h * 0.045 + uy * h * 0.03);
            bump(shadow, sx, sy, gap * 2.2, |far| 0.2 * gentle(far));
            let cone = Cone {
                x: x * n,
                y: y * n,
                ux,
                uy,
                foot: gap * 0.66 * n,
                lean: gap * (0.7 + 1.9 * h) * n * (spike.d * (0.55 + h * 0.75)).min(1.35).sin(),
                tall: 0.16 + h * 0.95 * (1.0 - spike.d * 0.35),
            };
            cone.raise(height, fluid);
        }
        for bead in &self.beads {
            let (x, y) = (bead.body.x, bead.body.y);
            bump(fluid, x, y, bead.r * 2.2, |far| (1.0 - far) * (1.0 - far));
            bump(shadow, x + 0.012, y + 0.018, bead.r * 3.0, |far| 0.5 * gentle(far));
        }
        for (height, &fluid) in height.iter_mut().zip(fluid.iter()) {
            if fluid > 0.4 {
                *height = height.max((1.0 - (-(fluid - 0.4) * 2.6).exp()) * 0.2);
            }
        }

        let steep = n * 0.055 * (gap / 0.074);
        for (i, px) in out.chunks_exact_mut(4).enumerate() {
            let (row, col) = (i / N, i % N);
            let cover = smooth(0.37, 0.49, fluid[i]);
            let mut c = [0.0; 3];
            if cover < 1.0 {
                let (x, y) = (col as f32 / n - 0.3, row as f32 / n - 0.16);
                let light = (1.12 - (x * x + y * y).sqrt() * 1.02).clamp(0.0, 1.0);
                let grain = LATTICE[(row & 63) * 64 + (col >> 3 & 63)] - 0.5;
                let shade = (1.0 - 0.72 * shadow[i].min(1.0)) * (1.0 + grain * 0.035);
                c = [0, 1, 2].map(|c| lerp(dim[c], lit[c], light) * shade);
            }
            if cover > 0.0 {
                let sx =
                    (height[if col > 0 { i - 1 } else { i }] - height[if col < N - 1 { i + 1 } else { i }]) * steep;
                let sy =
                    (height[if row > 0 { i - N } else { i }] - height[if row < N - 1 { i + N } else { i }]) * steep;
                let nz = 1.0 / (1.0 + sx * sx + sy * sy).sqrt();
                // Where the eye ray goes after bouncing off the surface.
                let (rx, ry, rz) = (2.0 * sx * nz * nz, 2.0 * sy * nz * nz, 2.0 * nz * nz - 1.0);
                let window = smooth(0.72, 0.93, -rx * 0.56 - ry * 0.66 + rz * 0.5);
                let lamp = smooth(0.8, 0.97, rx * 0.8 - ry * 0.1 + rz * 0.55) * 0.5;
                let back = smooth(0.45, 1.0, rx * 0.55 + ry * 0.8 - rz * 0.1) * 0.5;
                let mirror = (1.0 - nz) * (1.0 - nz) * 0.3;
                let white = window * 0.92 + lamp * 0.5 + 0.05 + 0.1 * (-ry).clamp(0.0, 1.0);
                for (i, black) in [9.0, 8.0, 9.0].into_iter().enumerate() {
                    c[i] = lerp(c[i], black + key[i] * white + rim[i] * back + lit[i] * mirror, cover);
                }
            }
            for i in 0..3 {
                px[i] = byte(c[i]);
            }
        }
        soften(out, &mut self.sharp);
    }
}

/// Softens the hard edges of the highlights and nothing else.
fn soften(out: &mut [u8], sharp: &mut [u8]) {
    const LINE: usize = N * 4;
    sharp.copy_from_slice(out);
    for row in 1..N - 1 {
        let rows = &sharp[(row - 1) * LINE..(row + 2) * LINE];
        for col in 1..N - 1 {
            let o = LINE + col * 4;
            let here = rows[o + 1];
            let step = [rows[o - 3], rows[o + 5], rows[o + 1 - LINE], rows[o + 1 + LINE]].map(|v| here.abs_diff(v));
            let step = step.into_iter().max().unwrap();
            if step <= 26 {
                continue;
            }
            let share = ((step - 26) as f32 / 50.0).min(1.0) * 0.15;
            for c in o..o + 3 {
                let beside = rows[c - 4] as f32 + rows[c + 4] as f32 + rows[c - LINE] as f32 + rows[c + LINE] as f32;
                out[(row - 1) * LINE + c] = byte(rows[c] as f32 * (1.0 - share * 4.0) + beside * share);
            }
        }
    }
}

/// A profile with a gentle foot, for shadows. `far` is the squared distance, 0–1.
fn gentle(far: f32) -> f32 {
    let near = 1.0 - far.sqrt();
    near * near * (3.0 - 2.0 * near)
}

/// Adds a round hump with the given profile over the squared distance from its middle.
fn bump(grid: &mut [f32], x: f32, y: f32, radius: f32, profile: impl Fn(f32) -> f32) {
    let (cx, cy, r) = (x * N as f32, y * N as f32, radius * N as f32);
    if cx + r < 0.0 || cy + r < 0.0 {
        return;
    }
    let from = |centre: f32| (centre - r).max(0.0).ceil() as usize;
    let to = |centre: f32| (centre + r).min(LAST) as usize;
    for row in from(cy)..=to(cy) {
        for col in from(cx)..=to(cx) {
            let far = ((col as f32 - cx).powi(2) + (row as f32 - cy).powi(2)) / (r * r);
            if far < 1.0 {
                grid[row * N + col] += profile(far);
            }
        }
    }
}

/// A leaning spike seen from above: circles shrinking from its foot at (x, y)
/// to its tip, `lean` pixels away along (ux, uy).
struct Cone {
    x: f32,
    y: f32,
    ux: f32,
    uy: f32,
    foot: f32,
    lean: f32,
    tall: f32,
}

impl Cone {
    fn raise(&self, height: &mut [f32], fluid: &mut [f32]) {
        let Self { x: cx, y: cy, ux, uy, foot, lean, tall } = *self;
        let (tip_x, tip_y) = (cx + ux * lean, cy + uy * lean);
        let spread = lean * lean - foot * foot;
        let from = |centre: f32, tip: f32| (centre - foot).min(tip).max(0.0) as usize;
        let to = |centre: f32, tip: f32| (centre + foot).max(tip).ceil().min(LAST);
        let (right, bottom) = (to(cx, tip_x), to(cy, tip_y));
        if right < 0.0 || bottom < 0.0 {
            return;
        }
        for row in from(cy, tip_y)..=bottom as usize {
            for col in from(cx, tip_x)..=right as usize {
                let (x, y) = (col as f32 - cx, row as f32 - cy);
                // The highest of the shrinking circles that reaches this point.
                let half = foot * foot - (x * ux + y * uy) * lean;
                let rest = x * x + y * y - foot * foot;
                let mut up = -1.0f32;
                if spread.abs() < 0.5 {
                    if half.abs() > 1e-6 {
                        up = -rest / (2.0 * half);
                    }
                } else {
                    let inside = half * half - spread * rest;
                    if inside >= 0.0 {
                        let root = inside.sqrt();
                        let (one, two) = ((-half + root) / spread, (-half - root) / spread);
                        if (0.0..=1.0).contains(&one) {
                            up = one;
                        }
                        if two <= 1.0 && two > up {
                            up = two;
                        }
                    }
                }
                if up > 0.0 {
                    let at = row * N + col;
                    height[at] = height[at].max(0.1 + tall * up * up.sqrt());
                    fluid[at] = fluid[at].max(0.36 + up * 1.6);
                }
            }
        }
    }
}
