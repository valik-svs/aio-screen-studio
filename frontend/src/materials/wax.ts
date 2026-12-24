import { TICK, clamp, lerp, ramp, random, smooth, type Material } from "./shared";

const N = 160;

const LOOKS = [
  {
    wax: ramp("#5a0f0a", "#a3200c", "#dd4a10", "#f78a22", "#ffc65a", "#fff0b8"),
    back: ramp("#160504", "#2a0806", "#4b0f08", "#8a230c"),
  },
  {
    wax: ramp("#06302a", "#0b5a45", "#1d8a5a", "#5fb56a", "#b4dc86", "#f3f9c8"),
    back: ramp("#020f10", "#04191a", "#062a28", "#0c4a3e"),
  },
  {
    wax: ramp("#4a3527", "#7d5b41", "#b28a63", "#dcbb90", "#f3e0bd", "#fffaf0"),
    back: ramp("#0e0a08", "#17110d", "#271c14", "#4b3523"),
  },
];

interface Drop {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  /** The radius it grows to. */
  full: number;
  heat: number;
  phase: number;
  pace: number;
  dying: boolean;
}

/** Wax that warms at the bottom, rises, cools and sinks. */
export class Wax implements Material {
  readonly size = N;
  readonly warm = 100;
  private random = random(3);
  private t = this.random() * 50;
  private drops: Drop[] = [];
  private sized = -1;
  private field = new Float64Array(N);
  private warmth = new Float64Array(N);
  private slopeX = new Float64Array(N);
  private slopeY = new Float64Array(N);

  private radius(knobs: number[]) {
    return lerp(0.05, 0.118, knobs[2]) * (0.72 + this.random() * 0.6);
  }

  private add(knobs: number[], y?: number) {
    const next = this.random;
    this.drops.push({
      x: 0.15 + next() * 0.7,
      y: y ?? 0.1 + next() * 0.85,
      vx: 0,
      vy: 0,
      r: 0.02,
      full: this.radius(knobs),
      heat: next(),
      phase: next() * 9,
      pace: 0.55 + next() * 0.95,
      dying: false,
    });
  }

  settle(knobs: number[], drive: number) {
    this.step(TICK, knobs, drive);
  }

  step(dt: number, knobs: number[], drive: number) {
    const { drops } = this;
    this.t += dt;
    const boil = 0.22 + knobs[0] * 0.75 + drive * drive * 1.25;
    const drag = lerp(1.1, 7.5, knobs[1]);
    if (this.sized !== knobs[2]) {
      this.sized = knobs[2];
      for (const drop of drops) drop.full = this.radius(knobs);
    }
    const wanted = Math.round(lerp(13, 4.5, knobs[2]) * lerp(0.55, 1.4, knobs[3]));
    const alive = drops.reduce((count, drop) => count + (drop.dying ? 0 : 1), 0);
    if (alive < wanted) this.add(knobs, drops.length < 3 ? undefined : 0.97);
    if (alive > wanted + 1) {
      const drop = drops.find((d) => !d.dying);
      if (drop) drop.dying = true;
    }
    for (let i = drops.length - 1; i >= 0; i--) {
      const drop = drops[i];
      const heating = smooth(0.74, 0.94, drop.y);
      const cooling = 1 - smooth(0.1, 0.3, drop.y);
      const exchange = (0.14 + boil * 0.34) * drop.pace;
      drop.heat +=
        ((1.05 - drop.heat) * heating + (-0.02 - drop.heat) * cooling * 1.1 + (0.42 - drop.heat) * 0.015) * dt * exchange;
      let ax = Math.sin(this.t * 0.23 + drop.phase * 3) * 0.035 * boil + (0.5 - drop.x) * 0.03;
      let ay = -(drop.heat - 0.5) * 1.5 * boil * drop.pace;
      for (let j = 0; j < i; j++) {
        const other = drops[j];
        const dx = drop.x - other.x;
        const dy = drop.y - other.y;
        const reach = (drop.r + other.r) * 1.3;
        const square = dx * dx + dy * dy;
        if (square >= reach * reach) continue;
        const distance = Math.sqrt(square) + 1e-4;
        const push = ((1 - distance / reach) * 0.8) / distance;
        const shared = (other.heat - drop.heat) * dt * 0.1;
        ax += dx * push;
        ay += dy * push;
        other.vx -= dx * push * dt;
        other.vy -= dy * push * dt;
        drop.heat += shared;
        other.heat -= shared;
      }
      const slow = Math.exp(-drag * dt);
      drop.vx = (drop.vx + ax * dt) * slow;
      drop.vy = (drop.vy + ay * dt * (drag * 0.28 + 0.7)) * slow;
      drop.x += drop.vx * dt;
      drop.y += drop.vy * dt;
      const wall = drop.r * 0.7;
      if (drop.x < wall) {
        drop.x = wall;
        drop.vx = Math.abs(drop.vx) * 0.3;
      }
      if (drop.x > 1 - wall) {
        drop.x = 1 - wall;
        drop.vx = -Math.abs(drop.vx) * 0.3;
      }
      if (drop.y < 0.02) {
        drop.y = 0.02;
        drop.vy = 0;
      }
      if (drop.y > 1) {
        drop.y = 1;
        drop.vy = 0;
      }
      drop.r += ((drop.dying ? 0 : drop.full) - drop.r) * Math.min(1, dt * 1.6);
      if (drop.dying && drop.r < 0.008) drops.splice(i, 1);
    }
  }

  paint(out: Uint8ClampedArray, knobs: number[], drive: number, look: number) {
    const { drops, t, field, warmth, slopeX, slopeY } = this;
    const { wax, back } = LOOKS[look];
    const pool = lerp(0, 0.13, knobs[3]);
    const lamp = 0.55 + drive * 0.5 + knobs[0] * 0.2;
    for (let row = 0, o = 0; row < N; row++) {
      const v = (row + 0.5) / N;
      field.fill(0);
      warmth.fill(0);
      slopeX.fill(0);
      slopeY.fill(0);
      for (const drop of drops) {
        const reach = drop.r * 2.15;
        const dy = v - drop.y;
        const half = reach * reach - dy * dy;
        if (half <= 0) continue;
        const wide = Math.sqrt(half);
        const scale = 1 / (reach * reach);
        const to = Math.min(N - 1, Math.ceil((drop.x + wide) * N));
        for (let col = Math.max(0, Math.floor((drop.x - wide) * N) - 1); col <= to; col++) {
          const dx = (col + 0.5) / N - drop.x;
          const near = 1 - (dx * dx + dy * dy) * scale;
          if (near <= 0) continue;
          const square = near * near;
          field[col] += square * near;
          warmth[col] += square * near * drop.heat;
          slopeX[col] += dx * square * scale;
          slopeY[col] += dy * square * scale;
        }
      }
      for (let col = 0; col < N; col++, o += 4) {
        const u = col / N;
        // The pool the drops rise from, and the thinner one under the lid.
        if (v > 0.7) {
          const deep = (v - (1 - pool - 0.018 * Math.sin(u * 7 + t * 0.5) - 0.014 * Math.sin(u * 13 - t * 0.37))) * 9 + 0.3;
          if (deep > 0) {
            field[col] += deep * deep;
            warmth[col] += deep * deep * 0.95;
            slopeY[col] -= deep * 3;
          }
        } else if (v < 0.2 && pool > 0.02) {
          const deep = (pool * 0.45 + 0.012 * Math.sin(u * 9 - t * 0.3) - v) * 9 + 0.3;
          if (deep > 0) {
            field[col] += deep * deep;
            warmth[col] += deep * deep * 0.12;
            slopeY[col] += deep * 3;
          }
        }
        const thick = field[col];
        const heat = thick > 1e-4 ? warmth[col] / thick : 0;
        const gx = slopeX[col];
        const gy = slopeY[col];
        const edge = Math.max(0.012, ((6 * Math.sqrt(gx * gx + gy * gy)) / N) * 0.75);
        const cover = smooth(-edge, edge, thick - 0.285);
        const halo = smooth(-0.1, 0.3, thick) * (1 - cover);
        const behind =
          ((clamp(v * v * (0.55 + 0.4 * lamp) + halo * (0.1 + heat * 0.3) * lamp + 0.04, 0, 1) * 255) | 0) * 3;
        let r = back[behind];
        let g = back[behind + 1];
        let b = back[behind + 2];
        if (cover > 0) {
          const flat = 0.85 - clamp((thick - 0.28) * 1.5, 0, 1) * 0.5;
          const nx = gx * flat;
          const ny = gy * flat;
          const nz = 1 / Math.sqrt(1 + nx * nx + ny * ny);
          const below = ny * nz * 0.5 + 0.5;
          const facing = clamp((-nx * 0.5 - ny * 0.62) * nz + nz * 0.52, 0, 1);
          const tone =
            ((clamp(heat * 0.62 + (v - 0.5) * 0.22 + below * 0.5 + (drive - 0.4) * 0.22 - 0.13, 0, 1) * 255) | 0) * 3;
          const glint = facing ** 9 * 120;
          const rim = 1 - 0.42 * (1 - nz) ** 1.3;
          r = lerp(r, wax[tone] * rim + glint, cover);
          g = lerp(g, wax[tone + 1] * rim + glint * 0.8, cover);
          b = lerp(b, wax[tone + 2] * rim + glint * 0.6, cover);
        }
        out[o] = r;
        out[o + 1] = g;
        out[o + 2] = b;
      }
    }
  }
}
