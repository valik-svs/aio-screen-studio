import { TICK, clamp, lerp, noise, random, rgb, smooth, type Material } from "./shared";

const N = 160;
/** The waterline. */
const SHORE = 115;
const RAYS = 416;

const LOOKS = [
  { sky: ["#030a12", "#0a2428"].map(rgb), light: ["#b9ffc0", "#35d98a", "#1a8f86", "#8a2f4a"].map(rgb) },
  { sky: ["#0b0709", "#2a1216"].map(rgb), light: ["#ffe0a0", "#f0704a", "#b02a3c", "#5a1430"].map(rgb) },
  { sky: ["#040a14", "#0d2434"].map(rgb), light: ["#e4fbff", "#6cc8e0", "#2a7fae", "#28507a"].map(rgb) },
];

/** Northern lights: three folded curtains of rays over a shore and its reflection. */
export class Curtain implements Material {
  readonly size = N;
  readonly warm = 1;
  private random = random(21);
  private t = this.random() * 90;
  private light = new Float32Array(N * N * 3);
  private stars = Array.from({ length: 44 }, () => ({
    x: (this.random() * N) | 0,
    y: (this.random() * N * 0.66) | 0,
    bright: 0.25 + this.random() ** 3 * 0.75,
    phase: this.random() * 9,
  }));

  settle(knobs: number[], drive: number) {
    this.step(TICK, knobs, drive);
  }

  step(dt: number, knobs: number[], drive: number) {
    this.t += dt * (0.25 + knobs[0] * 1.1 + drive * 1.3);
  }

  private rays(knobs: number[], drive: number, colors: number[][]) {
    const { light, t } = this;
    const { max, min, trunc, exp } = Math;
    light.fill(0);
    const fold = lerp(0.02, 0.15, knobs[1]);
    const tall = lerp(0.2, 0.62, knobs[2]);
    const power = lerp(0.7, 2.5, knobs[3]) * (0.8 + drive * 0.9);
    const blush = (0.3 + drive * 1.3) * 1.4;
    for (let layer = 0; layer < 3; layer++) {
      const size = 1 - layer * 0.22;
      const s = t * (0.16 + layer * 0.03) + layer * 13.7;
      for (let ray = 0; ray < RAYS; ray++) {
        const u = (ray / RAYS) * 1.7 - 0.35;
        const slow = noise(u * 3.1 + s, layer * 7 + s * 0.3) - 0.5;
        const quick = noise(u * 7.3 - s * 1.6, layer * 5 + 40) - 0.5;
        const x = (u + fold * (slow * 3.1 + quick * 1.5 * (1 + drive * 0.5))) * N;
        const col = Math.floor(x);
        if (col < 0 || col >= N - 1) continue;
        const foot =
          (0.56 - layer * 0.13 + (noise(u * 2.2 - s * 0.7, layer * 3 + 9) - 0.5) * 0.3 * (0.5 + knobs[1])) * N;
        const fine = noise(u * 46 + s * 2.4, s * 1.2 + layer * 9);
        const broad = noise(u * 13 - s, layer + 20);
        const bright =
          (0.16 + fine * fine * 0.9 + broad * 0.4) *
          smooth(0.12, 0.55, noise(u * 1.7 + s * 0.6, layer * 11 + 3)) *
          power *
          (1 - layer * 0.2) *
          0.3;
        const length = tall * size * (0.45 + fine * 0.55 + broad * 0.4) * N;
        const step = 1 / length;
        const share = x - col;
        const to = min(SHORE - 1, trunc(foot + 4));
        // Up the ray the light falls off by the same factor from pixel to pixel.
        const from = max(0, trunc(foot - length));
        const gain = exp(2.1 * step);
        let fade = exp(-(foot - from) * step * 2.1);
        for (let row = from; row <= to; row++, fade *= gain) {
          const up = (foot - row) * step;
          const amount = (up < 0 ? smooth(-4 * step, 0, up) : (1 - up) * fade) * bright;
          const band = up < 0.12 ? 0 : up < 0.45 ? 1 : 2;
          const f = band === 0 ? clamp(up / 0.12, 0, 1) : band === 1 ? (up - 0.12) / 0.33 : clamp((up - 0.45) / 0.5, 0, 1);
          const low = colors[band];
          const high = colors[band + 1];
          const at = (row * N + col) * 3;
          for (let c = 0; c < 3; c++) {
            const add = lerp(low[c], high[c], f) * amount * (c === 0 && band === 2 ? 1 + f * blush : 1);
            light[at + c] += add * (1 - share);
            light[at + 3 + c] += add * share;
          }
        }
      }
    }
  }

  paint(out: Uint8ClampedArray, knobs: number[], drive: number, look: number) {
    const { light, t } = this;
    const { max, trunc, exp, sin } = Math;
    const { sky, light: colors } = LOOKS[look];
    const [zenith, horizon] = sky;
    this.rays(knobs, drive, colors);
    for (let row = 0; row < SHORE; row++) {
      const low = (row / SHORE) ** 3;
      for (let col = 0; col < N; col++) {
        const i = row * N + col;
        for (let c = 0; c < 3; c++) {
          out[i * 4 + c] = lerp(zenith[c], horizon[c], low) + 255 * (1 - exp(-light[i * 3 + c] / 170));
        }
      }
    }
    for (const star of this.stars) {
      const o = (star.y * N + star.x) * 4;
      const glow = star.bright * (150 + 60 * sin(t * 2 + star.phase)) * clamp(1 - out[o + 1] / 130, 0, 1);
      for (let c = 0; c < 3; c++) out[o + c] += glow;
    }
    // Hills on the far shore.
    for (let col = 0; col < N; col++) {
      const u = col / N;
      const rise = (noise(u * 5 + 3, 1) * 0.055 + noise(u * 17, 5) * 0.018 + 0.1 * exp(-((u - 0.86) ** 2) * 22)) * N;
      for (let row = max(0, trunc(SHORE - rise)); row < SHORE; row++) {
        const cover = clamp(row - (SHORE - rise), 0, 1);
        const o = (row * N + col) * 4;
        for (let c = 0; c < 3; c++) out[o + c] = lerp(out[o + c], zenith[c] * 0.55, cover);
      }
    }
    // The water repeats what is above it, broken by ripples.
    for (let row = SHORE; row < N; row++) {
      const down = row - SHORE;
      const depth = down / (N - SHORE);
      for (let col = 0; col < N; col++) {
        const wave = sin(down * 1.35 - t * 1.5 + noise(col * 0.07, down * 0.3 + t * 0.3) * 7) * (0.3 + depth * 1.6);
        const fromRow = trunc(clamp(SHORE - 1 - down * 1.9 + wave * 2.2, 0, SHORE - 1));
        const fromCol = trunc(clamp(col + wave, 0, N - 1));
        const to = (row * N + col) * 4;
        const from = (fromRow * N + fromCol) * 4;
        for (let c = 0; c < 3; c++) out[to + c] = out[from + c] * (0.62 - depth * 0.25) + zenith[c] * 0.5;
      }
    }
  }
}
