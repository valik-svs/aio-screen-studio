import { clamp, lerp, noise, ramp, random, type Material } from "./shared";

const N = 160;

const LOOKS = [
  { sand: ramp("#5a2f17", "#94592e", "#c98f56", "#e4b981", "#f8e0b4"), dark: false },
  { sand: ramp("#66727c", "#a3adb3", "#d3d8d8", "#eceeea", "#ffffff"), dark: false },
  { sand: ramp("#050506", "#131214", "#262326", "#4b4446", "#a08a7c"), dark: true },
];

/** Broad unevenness of the ground, the same in every frame. */
const GROUND = Float32Array.from(
  { length: N * N },
  (_, i) => (noise(((i % N) / N) * 2.2 + 5, (Math.floor(i / N) / N) * 2.2) - 0.5) * 0.2,
);

/** Wind picks sand up and drops it downwind; the ripples appear by themselves. */
export class Dunes implements Material {
  readonly size = N;
  readonly warm = 160;
  private random = random(33);
  private height = new Float32Array(N * N);
  private blown = new Float32Array(N * N);
  private grain = new Float32Array(N * N);
  /** Sideways part of the wind over a coarse grid. */
  private sway = new Float32Array(256);
  private flying: { x: number; y: number; s: number; k: number }[];
  private due = 0;
  private hops = 0;
  private t = 0;

  constructor() {
    for (let i = 0; i < N * N; i++) {
      this.height[i] = (this.random() - 0.5) * 0.5;
      this.grain[i] = this.random() - 0.5;
    }
    this.flying = Array.from({ length: 46 }, () => ({
      x: this.random(),
      y: this.random(),
      s: 0.5 + this.random(),
      k: this.random() * 9,
    }));
  }

  settle(knobs: number[]) {
    this.hop(knobs);
  }

  /** One hop of every grain, then slopes too steep to stand settle. */
  private hop(knobs: number[]) {
    const { height, blown, sway } = this;
    const length = lerp(3.5, 11, knobs[1]);
    const lift = 2.4 * (1 + knobs[1]);
    const hop = this.hops++;
    if (hop % 8 === 0) {
      for (let i = 0; i < 256; i++) sway[i] = (noise((i & 15) * 0.45, (i >> 4) * 0.45 + hop * 0.0012) - 0.5) * 0.7;
    }
    blown.set(height);
    for (let row = 0, i = 0; row < N; row++) {
      for (let col = 0; col < N; col++, i++) {
        const far = Math.max(0.3, length + lift * clamp(height[i], -2, 2));
        const x = col + far;
        const x0 = x | 0;
        const fx = x - x0;
        const y = row + far * sway[(row >> 4) * 16 + (col >> 4)] + N;
        const y0 = y | 0;
        const fy = y - y0;
        const top = (y0 % N) * N;
        const bottom = ((y0 + 1) % N) * N;
        const left = x0 % N;
        const right = (x0 + 1) % N;
        blown[i] -= 0.32;
        blown[top + left] += 0.32 * (1 - fx) * (1 - fy);
        blown[top + right] += 0.32 * fx * (1 - fy);
        blown[bottom + left] += 0.32 * (1 - fx) * fy;
        blown[bottom + right] += 0.32 * fx * fy;
      }
    }
    for (let row = 0; row < N; row++) {
      const above = ((row + N - 1) % N) * N;
      const below = ((row + 1) % N) * N;
      const here = row * N;
      for (let col = 0; col < N; col++) {
        const left = col ? col - 1 : N - 1;
        const right = col < N - 1 ? col + 1 : 0;
        height[here + col] =
          blown[here + col] * 0.1965 +
          0.15 * (blown[above + col] + blown[below + col] + blown[here + left] + blown[here + right]) +
          0.05 * (blown[above + left] + blown[above + right] + blown[below + left] + blown[below + right]);
      }
    }
  }

  step(dt: number, knobs: number[], drive: number) {
    this.t += dt;
    const wind = 0.04 + knobs[0] * 0.8 + drive * 0.9;
    for (this.due = Math.min(4, this.due + dt * wind * 26); this.due > 1; this.due -= 1) this.hop(knobs);
    for (const grain of this.flying) {
      grain.x += dt * (0.25 + wind * 0.75) * grain.s;
      grain.y += dt * Math.sin(this.t * 2 + grain.k) * 0.03;
      if (grain.x > 1.05) {
        grain.x = -0.05;
        grain.y = this.random();
      }
    }
  }

  paint(out: Uint8ClampedArray, knobs: number[], drive: number, look: number) {
    const { height, grain } = this;
    const { sand, dark } = LOOKS[look];
    const relief = lerp(0.35, 1.5, knobs[2]) * lerp(1.15, 0.7, knobs[1]);
    const angle = lerp(-0.55, 0.75, knobs[3]);
    const sunX = Math.cos(angle);
    const sunY = Math.sin(angle);
    const middle = lerp(0.5, 0.56, knobs[3]) + 0.08;
    const rough = dark ? 9 : 15;
    const sparkle = 34 * (dark ? 1.6 : 1);
    for (let row = 0, i = 0; row < N; row++) {
      const above = row * N;
      for (let col = 0; col < N; col++, i++) {
        const right = above + ((col + 1) % N);
        const second = col < N - 2 ? i + 2 : i;
        const below = row < N - 1 ? i + N : col;
        const here = height[i];
        let slope =
          ((height[right] - here + (height[second] - height[right]) * 0.5) * 0.67 * sunX + (height[below] - here) * sunY) *
          relief;
        slope /= 1 + Math.abs(slope) * 0.75;
        const light = clamp(
          middle + slope * 0.62 + GROUND[i] - ((col / N - 0.5) * sunX + (row / N - 0.5) * sunY) * 0.14 + here * 0.02,
          0,
          0.999,
        );
        const speck = grain[i] * rough + (grain[(i * 7 + 13) % (N * N)] > 0.494 ? sparkle * light : 0);
        const tone = ((light * 255) | 0) * 3;
        const o = i * 4;
        out[o] = sand[tone] + speck;
        out[o + 1] = sand[tone + 1] + speck;
        out[o + 2] = sand[tone + 2] + speck;
      }
    }
    const count = clamp((knobs[0] * 0.6 + drive * 0.7) * 46, 0, 46) | 0;
    for (let i = 0; i < count; i++) {
      const { x, y, s } = this.flying[i];
      const row = Math.floor(y * N);
      const head = Math.floor(x * N);
      const length = Math.trunc(3 + s * 6);
      if (row < 0 || row >= N) continue;
      for (let back = 0; back < length; back++) {
        const col = head - back;
        if (col < 0 || col >= N) continue;
        const o = (row * N + col) * 4;
        const glow = 30 * (1 - back / length) * s;
        out[o] += glow;
        out[o + 1] += glow * 0.9;
        out[o + 2] += glow * 0.75;
      }
    }
  }
}
