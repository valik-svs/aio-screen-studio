import { LATTICE, TICK, clamp, lerp, random, rgb, smooth, type Material } from "./shared";

const N = 160;

const LOOKS = [
  { ground: [rgb("#a5301c"), rgb("#6a170e")], key: rgb("#ffe9d2"), rim: rgb("#ff8a5a") },
  { ground: [rgb("#5d7178"), rgb("#2c3a40")], key: rgb("#f2fbff"), rim: rgb("#8fc0cc") },
  { ground: [rgb("#8a6a2c"), rgb("#4a3410")], key: rgb("#fff3d0"), rim: rgb("#e8b860") },
];

interface Spike {
  /** Where it sits in the puddle around the magnet. */
  ox: number;
  oy: number;
  /** 0 in the middle, 1 at the rim. */
  d: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  h: number;
  vh: number;
  k: number;
}

const spacing = (knobs: number[]) => lerp(0.05, 0.098, knobs[1]);

/** A magnetic liquid raised into spikes by a magnet wandering under it. */
export class Ferro implements Material {
  readonly size = N;
  readonly warm = 90;
  private random = random(9);
  private t = this.random() * 40;
  /** Phase of the trembling; kept apart from `t` because sound changes its rate. */
  private flutter = this.t * 3.715;
  private magnet = { x: 0.5, y: 0.42, vx: 0, vy: 0 };
  private spikes: Spike[] = [];
  private beads = Array.from({ length: 9 }, (_, i) => ({
    a: i * 0.7 + this.random(),
    x: this.random(),
    y: this.random(),
    vx: 0,
    vy: 0,
    r: 0.012 + this.random() * 0.016,
  }));
  private power = 0.5;
  private shape = [-1, -1];
  private height = new Float32Array(N * N);
  private shadow = new Float32Array(N * N);
  private fluid = new Float32Array(N * N);
  private sharp = new Uint8ClampedArray(N * N * 4);

  settle(knobs: number[], drive: number) {
    this.step(TICK, knobs, drive);
  }

  /** Rings of spikes; those already standing keep their place and height. */
  private arrange(knobs: number[], gap: number, puddle: number) {
    const { magnet, spikes: old } = this;
    const rings = Math.max(1, Math.round(puddle / gap));
    this.spikes = [];
    for (let ring = 0; ring <= rings; ring++) {
      const count = Math.max(1, ring * 6);
      for (let i = 0; i < count; i++) {
        const angle = (i / count) * 6.2832 + ring * 0.37;
        const ox = Math.cos(angle) * ring * gap;
        const oy = Math.sin(angle) * ring * gap;
        const held = old[this.spikes.length];
        this.spikes.push({
          ox,
          oy,
          d: ring / rings,
          x: held ? held.x : magnet.x + ox,
          y: held ? held.y : magnet.y + oy,
          vx: 0,
          vy: 0,
          h: held ? held.h : 0,
          vh: 0,
          k: this.random() * 6.3,
        });
      }
    }
    this.shape = [knobs[1], knobs[3]];
  }

  step(dt: number, knobs: number[], drive: number) {
    const { magnet } = this;
    const { sin, cos, sqrt } = Math;
    const t = (this.t += dt);
    const puddle = lerp(0.11, 0.27, knobs[3]);
    if (this.shape[0] !== knobs[1] || this.shape[1] !== knobs[3]) this.arrange(knobs, spacing(knobs), puddle);

    const goalX = 0.5 + sin(t * 0.31) * 0.2 + sin(t * 0.83) * 0.05;
    const goalY = 0.42 + sin(t * 0.43 + 1) * 0.14;
    magnet.vx += ((goalX - magnet.x) * 2.7 - magnet.vx * 3.4) * dt;
    magnet.vy += ((goalY - magnet.y) * 2.7 - magnet.vy * 3.4) * dt;
    magnet.x += magnet.vx * dt;
    magnet.y += magnet.vy * dt;
    const pull = clamp(0.18 + knobs[0] * 0.62 + drive * 0.5 + sin(t * 0.9) * 0.05, 0, 1.45);
    this.power += (pull - this.power) * Math.min(1, dt * 3.5);
    const { power } = this;
    const stiff = lerp(70, 13, knobs[2]);
    const drag = lerp(7, 5.5, knobs[2]);
    const jitter = drive * drive;
    this.flutter += dt * (2 + jitter * 14);
    for (const spike of this.spikes) {
      const x = magnet.x + spike.ox * (1 + power * 0.16);
      const y = magnet.y + spike.oy * (1 + power * 0.16);
      const hold = stiff * (1.25 - spike.d * 0.7);
      spike.vx += ((x - spike.x) * hold - spike.vx * drag) * dt;
      spike.vy += ((y - spike.y) * hold - spike.vy * drag) * dt;
      spike.x += spike.vx * dt;
      spike.y += spike.vy * dt;
      const lag = sqrt((spike.vx - magnet.vx) ** 2 + (spike.vy - magnet.vy) ** 2);
      const goal =
        power * (1 - 0.3 * spike.d * spike.d) * (1 + 0.1 * sin(this.flutter + spike.k) * (0.4 + jitter)) -
        lag * 0.25;
      spike.vh += ((Math.max(0.02, goal) - spike.h) * 60 - spike.vh * 7) * dt;
      spike.h += spike.vh * dt;
    }
    for (const bead of this.beads) {
      const dx = magnet.x - bead.x;
      const dy = magnet.y - bead.y;
      const far = sqrt(dx * dx + dy * dy) + 0.02;
      const tug = far > puddle * 0.8 ? (power * 0.016) / (far * far) : 0;
      bead.a += dt * 0.15;
      const x = 0.5 + cos(bead.a * 1.3 + bead.r * 900) * 0.42;
      const y = 0.5 + sin(bead.a) * 0.42;
      bead.vx += (dx * tug + (x - bead.x) * 0.7 - bead.vx * 2.4) * dt;
      bead.vy += (dy * tug + (y - bead.y) * 0.7 - bead.vy * 2.4) * dt;
      bead.x += bead.vx * dt;
      bead.y += bead.vy * dt;
    }
  }

  paint(out: Uint8ClampedArray, knobs: number[], _drive: number, look: number) {
    const { height, shadow, fluid, magnet, sharp } = this;
    const { sqrt, max, min, exp, abs } = Math;
    const { ground, key, rim } = LOOKS[look];
    const [lit, dim] = ground;
    const gap = spacing(knobs);
    fluid.fill(0);
    shadow.fill(0);
    height.fill(0);
    for (const spike of this.spikes) {
      const h = clamp(spike.h, 0, 1.5);
      const dx = spike.x - magnet.x;
      const dy = spike.y - magnet.y;
      const far = sqrt(dx * dx + dy * dy) + 1e-4;
      const ux = dx / far;
      const uy = dy / far;
      bump(fluid, spike.x, spike.y, gap * 1.35, 0.5, false);
      bump(
        shadow,
        spike.x + 0.02 + h * 0.03 + ux * h * 0.03,
        spike.y + 0.034 + h * 0.045 + uy * h * 0.03,
        gap * 2.2,
        0.2,
        true,
      );
      // Seen from above, a leaning spike is a cone: circles shrinking from its foot to its tip.
      const foot = gap * 0.66 * N;
      const lean = gap * (0.7 + 1.9 * h) * N * Math.sin(min(1.35, spike.d * (0.55 + h * 0.75)));
      cone(height, fluid, spike.x * N, spike.y * N, ux, uy, foot, lean, 0.16 + h * 0.95 * (1 - spike.d * 0.35));
    }
    for (const bead of this.beads) {
      bump(fluid, bead.x, bead.y, bead.r * 2.2, 1, false);
      bump(shadow, bead.x + 0.012, bead.y + 0.018, bead.r * 3, 0.5, true);
    }
    for (let i = 0; i < N * N; i++) {
      if (fluid[i] > 0.4) height[i] = max((1 - exp(-(fluid[i] - 0.4) * 2.6)) * 0.2, height[i]);
    }

    const steep = N * 0.055 * (gap / 0.074);
    for (let row = 0, i = 0; row < N; row++) {
      for (let col = 0; col < N; col++, i++) {
        const cover = smooth(0.37, 0.49, fluid[i]);
        let r = 0;
        let g = 0;
        let b = 0;
        if (cover < 1) {
          const x = col / N - 0.3;
          const y = row / N - 0.16;
          const light = clamp(1.12 - sqrt(x * x + y * y) * 1.02, 0, 1);
          const shade =
            (1 - 0.72 * min(1, shadow[i])) * (1 + (LATTICE[(row & 63) * 64 + ((col >> 3) & 63)] - 0.5) * 0.035);
          r = lerp(dim[0], lit[0], light) * shade;
          g = lerp(dim[1], lit[1], light) * shade;
          b = lerp(dim[2], lit[2], light) * shade;
        }
        if (cover > 0) {
          const sx = (height[col ? i - 1 : i] - height[col < N - 1 ? i + 1 : i]) * steep;
          const sy = (height[row ? i - N : i] - height[row < N - 1 ? i + N : i]) * steep;
          const nz = 1 / sqrt(1 + sx * sx + sy * sy);
          // Where the eye ray goes after bouncing off the surface.
          const rx = 2 * sx * nz * nz;
          const ry = 2 * sy * nz * nz;
          const rz = 2 * nz * nz - 1;
          const window = smooth(0.72, 0.93, -rx * 0.56 - ry * 0.66 + rz * 0.5);
          const lamp = smooth(0.8, 0.97, rx * 0.8 - ry * 0.1 + rz * 0.55) * 0.5;
          const back = smooth(0.45, 1, rx * 0.55 + ry * 0.8 - rz * 0.1) * 0.5;
          const mirror = (1 - nz) ** 2 * 0.3;
          const white = window * 0.92 + lamp * 0.5 + 0.05 + 0.1 * clamp(-ry, 0, 1);
          r = lerp(r, 9 + key[0] * white + rim[0] * back + lit[0] * mirror, cover);
          g = lerp(g, 8 + key[1] * white + rim[1] * back + lit[1] * mirror, cover);
          b = lerp(b, 9 + key[2] * white + rim[2] * back + lit[2] * mirror, cover);
        }
        const o = i * 4;
        out[o] = r;
        out[o + 1] = g;
        out[o + 2] = b;
      }
    }

    // Softens the hard edges of the highlights and nothing else.
    sharp.set(out);
    const line = N * 4;
    for (let row = 1; row < N - 1; row++) {
      for (let col = 1; col < N - 1; col++) {
        const o = row * line + col * 4;
        const here = sharp[o + 1];
        const step = max(
          abs(here - sharp[o - 3]),
          abs(here - sharp[o + 5]),
          abs(here - sharp[o + 1 - line]),
          abs(here - sharp[o + 1 + line]),
        );
        if (step <= 26) continue;
        const share = min(1, (step - 26) / 50) * 0.15;
        for (let c = o; c < o + 3; c++) {
          out[c] = sharp[c] * (1 - share * 4) + (sharp[c - 4] + sharp[c + 4] + sharp[c - line] + sharp[c + line]) * share;
        }
      }
    }
  }
}

/** Adds a round hump: a soft one, or a shadow with a gentle foot. */
function bump(grid: Float32Array, x: number, y: number, radius: number, amount: number, shade: boolean) {
  const cx = x * N;
  const cy = y * N;
  const r = radius * N;
  for (let row = Math.max(0, Math.ceil(cy - r)); row <= Math.min(N - 1, cy + r); row++) {
    for (let col = Math.max(0, Math.ceil(cx - r)); col <= Math.min(N - 1, cx + r); col++) {
      const far = ((col - cx) ** 2 + (row - cy) ** 2) / (r * r);
      if (far >= 1) continue;
      const near = 1 - Math.sqrt(far);
      grid[row * N + col] += amount * (shade ? near * near * (3 - 2 * near) : (1 - far) ** 2);
    }
  }
}

/** Raises a cone standing at (cx, cy) whose tip is `lean` pixels away along (ux, uy). */
function cone(
  height: Float32Array,
  fluid: Float32Array,
  cx: number,
  cy: number,
  ux: number,
  uy: number,
  foot: number,
  lean: number,
  tall: number,
) {
  const { max, min, trunc, ceil, sqrt } = Math;
  const tipX = cx + ux * lean;
  const tipY = cy + uy * lean;
  const spread = lean * lean - foot * foot;
  const right = min(N - 1, ceil(max(cx + foot, tipX)));
  const bottom = min(N - 1, ceil(max(cy + foot, tipY)));
  for (let row = max(0, trunc(min(cy - foot, tipY))); row <= bottom; row++) {
    for (let col = max(0, trunc(min(cx - foot, tipX))); col <= right; col++) {
      const x = col - cx;
      const y = row - cy;
      // The highest of the shrinking circles that reaches this point.
      const half = foot * foot - (x * ux + y * uy) * lean;
      const rest = x * x + y * y - foot * foot;
      let up = -1;
      if (Math.abs(spread) < 0.5) {
        if (Math.abs(half) > 1e-6) up = -rest / (2 * half);
      } else {
        const inside = half * half - spread * rest;
        if (inside >= 0) {
          const root = sqrt(inside);
          const one = (-half + root) / spread;
          const two = (-half - root) / spread;
          if (one <= 1 && one >= 0) up = one;
          if (two <= 1 && two > up) up = two;
        }
      }
      if (up > 0) {
        const at = row * N + col;
        height[at] = max(height[at], 0.1 + tall * up * sqrt(up));
        fluid[at] = max(fluid[at], 0.36 + up * 1.6);
      }
    }
  }
}
