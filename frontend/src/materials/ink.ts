import { TICK, clamp, lerp, noise, random, rgb, smooth, type Material } from "./shared";

/** Ink is carried on a grid of `N`, the water moves on one of half that. */
const N = 128;
const M = 64;

/** `a` and `b` are the two inks: what they absorb, or in milk mode their own colours. */
const LOOKS = [
  { water: rgb("#efeade"), milk: false, a: [2.5, 1.75, 0.72], b: [0.35, 1.5, 1.75] },
  { water: rgb("#ece6da"), milk: false, a: [1.9, 1.95, 2.05], b: [0.7, 1.5, 2.1] },
  { water: rgb("#08161f"), milk: true, a: rgb("#f3e9d8"), b: rgb("#c98f5f") },
];

function sample(grid: Float32Array, side: number, x: number, y: number): number {
  const col = x | 0;
  const row = y | 0;
  const fx = x - col;
  const fy = y - row;
  const at = row * side + col;
  return (
    (grid[at] * (1 - fx) + grid[at + 1] * fx) * (1 - fy) + (grid[at + side] * (1 - fx) + grid[at + side + 1] * fx) * fy
  );
}

/** Drops of ink in water: a small fluid simulation that keeps its curls. */
export class Ink implements Material {
  readonly size = N;
  readonly warm = 150;
  private random = random(5);
  private t = 0;
  private wait = 0;
  private falling: { x: number; y: number; left: number; second: boolean; r: number; push: number }[] = [];
  private u = new Float32Array(M * M);
  private v = new Float32Array(M * M);
  private nextU = new Float32Array(M * M);
  private nextV = new Float32Array(M * M);
  private pressure = new Float32Array(M * M);
  private divergence = new Float32Array(M * M);
  private curl = new Float32Array(M * M);
  private first = new Float32Array(N * N);
  private second = new Float32Array(N * N);
  private nextFirst = new Float32Array(N * N);
  private nextSecond = new Float32Array(N * N);

  settle(knobs: number[], drive: number) {
    this.step(TICK, knobs, drive);
  }

  private splat(x: number, y: number, r: number, amount: number, second: boolean, pushX: number, pushY: number) {
    const { trunc, max, min, ceil, exp } = Math;
    const ink = second ? this.second : this.first;
    let reach = ceil(r * N * 2.4);
    let cx = x * N;
    let cy = y * N;
    let scale = 1 / (r * r * N * N);
    for (let row = max(0, trunc(cy - reach)); row < min(N, cy + reach); row++) {
      for (let col = max(0, trunc(cx - reach)); col < min(N, cx + reach); col++) {
        const far = ((col - cx) ** 2 + (row - cy) ** 2) * scale;
        if (far < 5) ink[row * N + col] = min(2.6, ink[row * N + col] + amount * exp(-far));
      }
    }
    cx = x * M;
    cy = y * M;
    const wide = r * 1.3;
    reach = ceil(wide * M * 2.4);
    scale = 1 / (wide * wide * M * M);
    for (let row = max(1, trunc(cy - reach)); row < min(M - 1, cy + reach); row++) {
      for (let col = max(1, trunc(cx - reach)); col < min(M - 1, cx + reach); col++) {
        const near = exp(-((col - cx) ** 2 + (row - cy) ** 2) * scale);
        this.u[row * M + col] += pushX * near;
        this.v[row * M + col] += pushY * near;
      }
    }
  }

  step(dt: number, knobs: number[], drive: number) {
    const { random: next, u, v, pressure, divergence, curl } = this;
    this.t += dt;
    this.wait -= dt * (0.16 + knobs[0] * 1.1 + drive * 0.9);
    if (this.wait <= 0) {
      this.wait = 0.55 + next() * 0.6;
      this.falling.push({
        x: 0.1 + next() * 0.8,
        y: 0.1 + next() * next() * 0.3,
        left: 0.2,
        second: next() < 0.3,
        r: lerp(0.018, 0.06, knobs[1]) * (0.7 + next() * 0.6),
        push: (next() - 0.5) * 1.6,
      });
    }
    for (let i = this.falling.length - 1; i >= 0; i--) {
      const drop = this.falling[i];
      drop.left -= dt;
      this.splat(drop.x, drop.y, drop.r, dt * 14, drop.second, drop.push * dt * 5, dt * 5);
      if (drop.left < 0) this.falling.splice(i, 1);
    }

    // Ink is heavier than water; near the bottom slow springs lift it again.
    const spring = 0.12 + drive * 0.9;
    const lift = new Float64Array(M);
    for (let col = 1; col < M - 1; col++) lift[col] = noise((col * 6) / M + this.t * 0.15, this.t * 0.2) * 2 - 0.85;
    for (let row = 1; row < M - 1; row++) {
      const depth = spring * smooth(0.6, 1, row / M);
      for (let col = 1; col < M - 1; col++) {
        const at = row * 2 * N + col * 2;
        const ink = this.first[at] + this.second[at];
        v[row * M + col] += dt * (1.15 * Math.min(1.4, ink) * 0.55 - depth * lift[col]);
      }
    }

    // Vorticity confinement: gives back the curls that the coarse grid smears.
    for (let row = 1; row < M - 1; row++) {
      for (let col = 1; col < M - 1; col++) {
        const i = row * M + col;
        curl[i] = (v[i + 1] - v[i - 1] - u[i + M] + u[i - M]) * 0.5;
      }
    }
    const swirl = lerp(0.42, 0.08, knobs[2]);
    for (let row = 2; row < M - 2; row++) {
      for (let col = 2; col < M - 2; col++) {
        const i = row * M + col;
        const gx = Math.abs(curl[i + 1]) - Math.abs(curl[i - 1]);
        const gy = Math.abs(curl[i + M]) - Math.abs(curl[i - M]);
        const force = (curl[i] * swirl * dt * 9) / (Math.sqrt(gx * gx + gy * gy) + 1e-4);
        u[i] += gy * force;
        v[i] -= gx * force;
      }
    }

    // Water does not compress: solve for the pressure and take its slope away.
    for (let row = 1; row < M - 1; row++) {
      for (let col = 1; col < M - 1; col++) {
        const i = row * M + col;
        divergence[i] = (u[i + 1] - u[i - 1] + v[i + M] - v[i - M]) * 0.5;
        pressure[i] *= 0.85;
      }
    }
    for (let pass = 0; pass < 12; pass++) {
      for (let row = 1; row < M - 1; row++) {
        for (let col = 1, i = row * M + 1; col < M - 1; col++, i++) {
          pressure[i] = (pressure[i - 1] + pressure[i + 1] + pressure[i - M] + pressure[i + M] - divergence[i]) * 0.25;
        }
      }
    }
    for (let i = 0; i < M; i++) {
      pressure[i] = pressure[i + M];
      pressure[(M - 1) * M + i] = pressure[(M - 2) * M + i];
      pressure[i * M] = pressure[i * M + 1];
      pressure[i * M + M - 1] = pressure[i * M + M - 2];
    }
    for (let row = 1; row < M - 1; row++) {
      for (let col = 1; col < M - 1; col++) {
        const i = row * M + col;
        u[i] -= (pressure[i + 1] - pressure[i - 1]) * 0.5;
        v[i] -= (pressure[i + M] - pressure[i - M]) * 0.5;
      }
    }

    // Everything is carried by the flow: look back to where it came from.
    const drag = Math.exp(-dt * lerp(0.12, 2.6, knobs[2]));
    const back = dt * M * 0.5;
    const edge = M - 1.001;
    for (let row = 0, i = 0; row < M; row++) {
      for (let col = 0; col < M; col++, i++) {
        const x = clamp(col - u[i] * back, 0, edge);
        const y = clamp(row - v[i] * back, 0, edge);
        this.nextU[i] = sample(u, M, x, y) * drag;
        this.nextV[i] = sample(v, M, x, y) * drag;
      }
    }
    [this.u, this.nextU] = [this.nextU, this.u];
    [this.v, this.nextV] = [this.nextV, this.v];
    for (let i = 0; i < M; i++) {
      this.u[i * M] = this.u[i * M + M - 1] = 0;
      this.v[i] = this.v[(M - 1) * M + i] = 0;
    }
    const fade = Math.exp(-dt * lerp(0.035, 0.5, knobs[3]));
    for (let row = 0, i = 0; row < N; row++) {
      for (let col = 0; col < N; col++, i++) {
        const mx = Math.min(edge, col / 2);
        const my = Math.min(edge, row / 2);
        const x = clamp(col - sample(this.u, M, mx, my) * back * 2, 0, N - 1.001);
        const y = clamp(row - sample(this.v, M, mx, my) * back * 2, 0, N - 1.001);
        this.nextFirst[i] = sample(this.first, N, x, y) * fade;
        this.nextSecond[i] = sample(this.second, N, x, y) * fade;
      }
    }
    [this.first, this.nextFirst] = [this.nextFirst, this.first];
    [this.second, this.nextSecond] = [this.nextSecond, this.second];
  }

  paint(out: Uint8ClampedArray, _knobs: number[], _drive: number, look: number) {
    const { exp } = Math;
    const { water, milk, a, b } = LOOKS[look];
    const { first, second } = this;
    for (let row = 0, i = 0; row < N; row++) {
      for (let col = 0; col < N; col++, i++) {
        const left = col > 0 ? i - 1 : i;
        const above = row > 0 ? i - N : i;
        const o = i * 4;
        const one = first[i];
        const two = second[i];
        const relief = clamp(2 * (one + two) - first[left] - second[left] - first[above] - second[above], -0.6, 0.6);
        const x = col / N - 0.5;
        const y = row / N - 0.5;
        const vignette = 1 - (x * x + y * y) * (milk ? 0.7 : 0.22);
        if (milk) {
          const cover = 1 - exp(-one * 1.5);
          const under = 1 - exp(-two * 1.6);
          const light = 1 + relief * 0.55;
          for (let c = 0; c < 3; c++) {
            out[o + c] = lerp(
              lerp(water[c] * vignette * (1.5 - y), b[c] * light, under),
              a[c] * light,
              cover * (1 - under * 0.4),
            );
          }
        } else {
          const light = vignette * (1 + relief * 0.16);
          for (let c = 0; c < 3; c++) out[o + c] = water[c] * light * exp(-one * 1.25 * a[c] - two * 1.15 * b[c]);
        }
      }
    }
  }
}
