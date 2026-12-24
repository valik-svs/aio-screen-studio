/** The five materials painted from the shared palettes: each fills a field of light, coloured by a look. */

import { LATTICE, TICK, clamp, lerp, noise, random, rgb, smooth, type Material } from "./shared";

export const GLOWING_LOOKS: { name: string; stops: string[] }[] = [
  { name: "Ice", stops: ["#050b16", "#0f3357", "#2f82b8", "#a5e0f2", "#f6fdff"] },
  { name: "Sea", stops: ["#03110f", "#0a4545", "#18948a", "#86e2c4", "#f4fff0"] },
  { name: "Moss", stops: ["#090f07", "#2a4419", "#76942a", "#d2dc5e", "#fdffe2"] },
  { name: "Honey", stops: ["#120a04", "#5c2e08", "#c97a10", "#ffd152", "#fffbe2"] },
  { name: "Magma", stops: ["#10060a", "#5e1010", "#da3a14", "#ffa032", "#fff4cc"] },
  { name: "Raspberry", stops: ["#12060f", "#5a1034", "#c92a58", "#ff9186", "#fff1e4"] },
  { name: "Sunset", stops: ["#0a0f26", "#35244f", "#c14a5a", "#ffb562", "#fff4d4"] },
  { name: "Bone", stops: ["#0a0a0a", "#36332e", "#8f887b", "#dcd4c2", "#ffffff"] },
];

/** The drive at which a material runs exactly as its Heat slider says. */
export const REST = 0.35;

const N = 128;
const TAU = Math.PI * 2;
const STOPS = [0, 0.24, 0.52, 0.78, 1];

/** 256 RGB entries of a look, with the brightness knob applied. */
function lookTable(look: number, brightness: number): Float32Array {
  const stops = GLOWING_LOOKS[look].stops.map(rgb);
  const gain = 0.43 + brightness * 0.95;
  const table = new Float32Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const at = i / 255;
    let s = 0;
    while (s < 3 && at > STOPS[s + 1]) s++;
    const f = (at - STOPS[s]) / (STOPS[s + 1] - STOPS[s]);
    for (let c = 0; c < 3; c++) table[i * 3 + c] = lerp(stops[s][c], stops[s + 1][c], f) * gain;
  }
  return table;
}

abstract class Glowing implements Material {
  readonly size = N;
  readonly warm: number = 0;
  /** 0–1: which colour of the look a point has. */
  protected field = new Float32Array(N * N);
  /** White light on top of it. */
  protected shine = new Float32Array(N * N);

  protected heat(knobs: number[], drive: number) {
    return clamp(knobs[0] + (drive - REST) * 0.9, 0, 1);
  }

  settle(knobs: number[], drive: number) {
    this.step(TICK, knobs, drive);
  }

  abstract step(dt: number, knobs: number[], drive: number): void;
  /** Fills `field` and `shine`. */
  protected abstract light(knobs: number[], heat: number): void;

  paint(out: Uint8ClampedArray, knobs: number[], drive: number, look: number) {
    this.light(knobs, this.heat(knobs, drive));
    const { field, shine } = this;
    const table = lookTable(look, knobs[5]);
    for (let i = 0, o = 0; i < N * N; i++, o += 4) {
      const from = ((clamp(field[i], 0, 1) * 255) | 0) * 3;
      const white = shine[i] * 215;
      out[o] = table[from] + white;
      out[o + 1] = table[from + 1] + white;
      out[o + 2] = table[from + 2] + white * 0.92;
    }
  }
}

/** Adds light to the four points around a position. */
function deposit(grid: Float32Array, x: number, y: number, amount: number) {
  const col = Math.floor(x);
  const row = Math.floor(y);
  if (col < 0 || row < 0 || col >= N - 1 || row >= N - 1) return;
  const fx = x - col;
  const fy = y - row;
  const i = row * N + col;
  grid[i] += amount * (1 - fx) * (1 - fy);
  grid[i + 1] += amount * fx * (1 - fy);
  grid[i + N] += amount * (1 - fx) * fy;
  grid[i + N + 1] += amount * fx * fy;
}

/** Folded cloth: a height field warped by itself three times, lit from the upper left. */
export class Plasma extends Glowing {
  readonly warm = 1;
  private phase = 31;
  private heights = new Float32Array(N * N);
  private columnA = new Float64Array(N);
  private columnE = new Float64Array(N);

  step(dt: number, knobs: number[], drive: number) {
    this.phase += dt * (0.05 + knobs[1] * 0.75) * (0.6 + this.heat(knobs, drive) * 0.8);
  }

  protected light(knobs: number[], heat: number) {
    const { sin, sqrt, abs, min } = Math;
    const { heights, columnA, columnE, field, shine, phase: y } = this;
    const [, , fold, crease, veins] = knobs;
    const span = 6.6 - fold * 4.9;
    const p = 0.25 + crease * 1.05;
    // The first warp depends on the row or the column alone.
    for (let col = 0; col < N; col++) {
      columnA[col] = (col / N - 0.5) * span + y * 0.13;
      columnE[col] = p * sin(columnA[col] * 1.1 - y * 0.5 + 2);
    }
    for (let row = 0, i = 0; row < N; row++) {
      const base = (row / N - 0.5) * span;
      const shift = p * sin(base * 1.3 + y * 0.7);
      for (let col = 0; col < N; col++, i++) {
        let a = columnA[col] + shift;
        let e = base + columnE[col];
        let held = a;
        a += p * 0.7 * sin(e * 1.9 - y * 0.6 + 1);
        e += p * 0.7 * sin(held * 1.7 + y * 0.8);
        held = a;
        a += p * 0.42 * sin(e * 3.1 + y * 0.9);
        e += p * 0.42 * sin(held * 2.9 - y * 0.7);
        heights[i] = 0.5 + 0.27 * sin(a * 1.2 + e * 0.5) + 0.23 * sin(e * 1.35 - a * 0.4 + y * 0.4);
      }
    }
    const slope = 7 + crease * 5;
    for (let row = 0, i = 0; row < N; row++) {
      for (let col = 0; col < N; col++, i++) {
        const h = heights[i];
        const dx = (heights[col < N - 1 ? i + 1 : i] - heights[col ? i - 1 : i]) * slope;
        const dy = (heights[row < N - 1 ? i + N : i] - heights[row ? i - N : i]) * slope;
        const light = clamp((-0.35 * dx - 0.6 * dy + 0.72) / sqrt(1 + dx * dx + dy * dy), 0, 1);
        const vein = (abs(((h * 5 + 100) % 1) - 0.5) * 2) ** 14 * veins;
        field[i] = h * (0.6 + heat * 0.32) * (0.42 + 0.85 * light) + vein * 0.42 + heat * 0.05;
        shine[i] = min(1, light * 1.02) ** 26 * 0.38 * (0.4 + h) + vein * 0.12;
      }
    }
  }
}

/** Two octaves of noise turned against each other, read along a row of points `dx` apart. */
class Turbulence {
  private u1 = 0;
  private v1 = 0;
  private u2 = 0;
  private v2 = 0;
  constructor(private dx: number) {}

  row(x: number, y: number) {
    this.u1 = x * 0.8 + y * 0.6;
    this.v1 = y * 0.8 - x * 0.6;
    this.u2 = x * 1.9 - y * 1.3 + 17;
    this.v2 = y * 1.9 + x * 1.3 + 5;
  }

  at(col: number): number {
    const x = col * this.dx;
    return noise(this.u1 + x * 0.8, this.v1 - x * 0.6) * 0.62 + noise(this.u2 + x * 1.9, this.v2 + x * 1.3) * 0.38;
  }
}

const SPARKS = 46;

/** Heat carried upwards by a turbulent wind and cooling on the way. */
export class Fire extends Glowing {
  readonly warm = 45;
  private t = 0;
  private flame = new Float32Array(N * N);
  private next = new Float32Array(N * N);
  private random = random(5);
  private sparks = Array.from({ length: SPARKS }, () => ({
    x: this.random(),
    y: this.random(),
    left: this.random(),
    s: this.random(),
  }));

  step(dt: number, knobs: number[], drive: number) {
    const heat = this.heat(knobs, drive);
    const pace = 0.45 + knobs[1] * 1.5;
    const wind = (knobs[3] - 0.5) * 1.1;
    const grain = (1.5 - knobs[2] * 0.95) / 4;
    const passes = dt * pace > 0.03 ? 2 : 1;
    const part = (dt * pace) / passes;
    const sway = new Turbulence(grain * 0.8);
    const lick = new Turbulence(grain * 1.7);
    const base = new Turbulence(grain * 0.9);

    for (let pass = 0; pass < passes; pass++) {
      const { flame, next } = this;
      const t = (this.t += part);
      const reach = part * N * 1.05;
      const cooling = part * (2.35 - heat * 1.15 - knobs[2] * 0.45);
      for (let row = 0, i = 0; row < N; row++) {
        const v = row / N;
        const lean = wind * (1.15 - v);
        const height = (1 - v) * 0.22;
        const bed = smooth(0.93, 1, v);
        sway.row(-t * wind * 15, row * grain * 0.5 + t * 17);
        lick.row(40, row * grain * 0.6 + t * 20);
        base.row(t * 4, t * 7 + 9);
        for (let col = 0; col < N; col++, i++) {
          const side = sway.at(col);
          const lift = lick.at(col);
          const x = clamp(col - (lean + (side - 0.5) * 2.1) * reach, 0, N - 1.01);
          const y = Math.min(N - 1.01, row + reach * (0.65 + lift * 0.7));
          const x0 = x | 0;
          const y0 = y | 0;
          const fx = x - x0;
          const fy = y - y0;
          const at = y0 * N + x0;
          const across = (col / N - 0.5) * 2;
          const edge = across * across;
          let hot =
            (flame[at] * (1 - fx) + flame[at + 1] * fx) * (1 - fy) +
            (flame[at + N] * (1 - fx) + flame[at + N + 1] * fx) * fy;
          hot -= cooling * (0.16 + lift * lift * 2 + height + edge * edge * 0.7);
          if (v > 0.93) {
            hot = Math.max(hot, bed * (0.62 + 0.75 * base.at(col)) * (1.05 - edge * 0.35) * (0.8 + heat * 0.4));
          }
          next[i] = clamp(hot, 0, 1.2);
        }
      }
      this.flame = next;
      this.next = flame;
    }

    const go = dt * pace;
    for (let i = 0; i < SPARKS * knobs[4]; i++) {
      const spark = this.sparks[i];
      spark.left -= go * (0.35 + spark.s * 0.35);
      spark.y -= go * (0.42 + spark.s * 0.4);
      spark.x += go * (wind * 0.9 + (noise(spark.x * 15 + i * 7, spark.y * 12 + this.t * 5) - 0.5) * 1.3);
      if (spark.left <= 0 || spark.y < 0) {
        spark.left = 0.7 + this.random() * 0.5;
        spark.x = 0.12 + this.random() * 0.76;
        spark.y = 0.96 - this.random() * 0.2;
        spark.s = this.random();
      }
    }
  }

  protected light(knobs: number[], heat: number) {
    const { flame, field, shine } = this;
    for (let i = 0; i < N * N; i++) {
      const hot = flame[i];
      field[i] = 0.02 + hot * (0.66 + heat * 0.2) + (i / (N * N)) * 0.06 * heat;
      shine[i] = hot > 0.95 ? (hot - 0.95) * 0.7 : 0;
    }
    for (let i = 0; i < SPARKS * knobs[4]; i++) {
      const spark = this.sparks[i];
      const x = spark.x * N;
      const y = spark.y * N;
      const r = 0.75 + spark.s * 0.6;
      const glow = clamp(spark.left * 1.6, 0, 1) * 0.75;
      const white = clamp(spark.left, 0, 1) * 0.5;
      const reach = Math.ceil(r * 2);
      const right = Math.min(N - 1, Math.floor(x) + reach + 1);
      const bottom = Math.min(N - 1, Math.floor(y) + reach + 1);
      for (let row = Math.max(0, Math.floor(y) - reach); row <= bottom; row++) {
        for (let col = Math.max(0, Math.floor(x) - reach); col <= right; col++) {
          const near = Math.exp((-((col - x) ** 2 + (row - y) ** 2) / (r * r)) * 0.9);
          const at = row * N + col;
          field[at] = Math.min(1, field[at] + near * glow);
          shine[at] = Math.min(1, shine[at] + near * white);
        }
      }
    }
  }
}

const BEAM_POINTS = 300;

/** A beam tracing a slowly turning figure on phosphor that fades behind it. */
export class Scope extends Glowing {
  readonly warm = 25;
  private t = 4;
  private phase = 1;
  private phosphor = new Float32Array(N * N);
  private halfBlurred = new Float32Array(N * N);
  private blurred = new Float32Array(N * N);

  step(dt: number, knobs: number[], drive: number) {
    const { sin, cos } = Math;
    const { phosphor } = this;
    const heat = this.heat(knobs, drive);
    const go = dt * (0.12 + knobs[1] * 1.3);
    const fade = Math.exp(-dt / (0.05 + knobs[3] * knobs[3] * 1.3));
    const t = (this.t += go);
    this.phase += go * 0.55;
    const order = 1 + knobs[4] * 4;
    const whole = Math.floor(order);
    const a = whole + smooth(0.3, 0.7, order - whole);
    const b = a + 1 + Math.floor(knobs[4] * 1.99);
    const radius = (0.2 + knobs[2] * 0.27) * N;
    for (let i = 0; i < N * N; i++) phosphor[i] = phosphor[i] < 1e-4 ? 0 : phosphor[i] * fade;

    const turnCos = cos(t * 0.31);
    const turnSin = sin(t * 0.31);
    const tilt = 0.45 * sin(t * 0.2);
    const tiltCos = cos(tilt);
    const tiltSin = sin(tilt);
    const beam = ((1 - fade) * 0.55 + 0.035) * (0.55 + heat * 0.9);
    const tremble = Math.max(0, heat - 0.55) * 0.09;
    for (let line = 0; line < 5; line++) {
      const lag = line * (0.09 + heat * 0.07);
      const power = (line === 0 ? 1.7 : 0.62) * beam;
      let fromX = 0;
      let fromY = 0;
      for (let i = 0; i <= BEAM_POINTS; i++) {
        const at = (i / BEAM_POINTS) * TAU;
        const shake = 1 + tremble * sin(at * 23 + t * 17);
        const fx = sin(a * at + this.phase + lag) * shake;
        const fy = sin(b * at + lag * 0.6) * shake;
        const fz = cos(at * a + lag * 2 + t * 0.4) * 0.8;
        const depth = fz * turnCos - fx * turnSin;
        const near = 1.5 / (1.55 - (depth * tiltCos + fy * tiltSin) * 0.32);
        const x = N / 2 + (fx * turnCos + fz * turnSin) * radius * near;
        const y = N / 2 + (fy * tiltCos - depth * tiltSin) * radius * near;
        if (i) {
          const length = Math.sqrt((x - fromX) ** 2 + (y - fromY) ** 2);
          const dots = Math.min(12, Math.ceil(length));
          // A fast beam leaves less light behind.
          const amount = (power * (0.6 + 0.4 * near) * 1.7) / (0.55 + (length * BEAM_POINTS) / (N * 6.5));
          for (let dot = 0; dot < dots; dot++) {
            deposit(phosphor, fromX + ((x - fromX) * dot) / dots, fromY + ((y - fromY) * dot) / dots, amount);
          }
        }
        fromX = x;
        fromY = y;
      }
    }
  }

  protected light() {
    const { phosphor, halfBlurred, blurred, field, shine } = this;
    for (let i = 0; i < N; i++) spread(phosphor, halfBlurred, i * N, 1);
    for (let i = 0; i < N; i++) spread(halfBlurred, blurred, i, N);
    for (let row = 0, i = 0; row < N; row++) {
      for (let col = 0; col < N; col++, i++) {
        const grid = (col & 15) === 0 || (row & 15) === 0 ? 0.045 : 0;
        const lit = phosphor[i];
        field[i] = 0.03 + grid + (1 - Math.exp(-lit * 1.5)) * 0.8 + (1 - Math.exp(-blurred[i] * 2.1)) * 0.42;
        shine[i] = clamp((lit - 1.1) * 0.35, 0, 0.6);
      }
    }
  }
}

/** Blurs one row or column with a decay running both ways. */
function spread(from: Float32Array, to: Float32Array, start: number, stride: number) {
  let held = 0;
  for (let i = 0, at = start; i < N; i++, at += stride) {
    held += (from[at] - held) * 0.22;
    to[at] = held;
  }
  held = 0;
  for (let i = N - 1, at = start + stride * (N - 1); i >= 0; i--, at -= stride) {
    held += (from[at] - held) * 0.22;
    to[at] = (to[at] + held) * 0.5;
  }
}

/** A tunnel of plates seen from inside, with a glow at its far end. */
export class Shaft extends Glowing {
  readonly warm = 1;
  private depth = 0;
  private t = 0;

  step(dt: number, knobs: number[]) {
    this.depth += dt * (0.5 + knobs[1] * 4.2);
    this.t += dt * (0.2 + knobs[1] * 0.45);
  }

  protected light(knobs: number[], heat: number) {
    const { sin, cos, sqrt, min, max, floor, exp } = Math;
    const { field, shine, depth, t } = this;
    const width = 0.13 + knobs[2] * 0.24;
    const twist = (knobs[3] - 0.5) * 0.5;
    const plates = 6 + Math.round(knobs[4] * 5) * 2;
    const pixel = 1.4 / N;
    const driftX = 0.15 * sin(t * 0.9) + 0.06 * sin(t * 2.1);
    const driftY = 0.13 * cos(t * 0.7) + 0.05 * sin(t * 1.7);
    const lamp = sin(t * 0.5) * 0.5;
    for (let row = 0, i = 0; row < N; row++) {
      for (let col = 0; col < N; col++, i++) {
        let x = col / N - 0.5;
        let y = row / N - 0.5;
        const pull = 1 / (1 + (x * x + y * y) * 9);
        x -= driftX * pull;
        y -= driftY * pull;
        const r = sqrt(x * x + y * y) + 0.004;
        const far = width / r;
        const along = far * 3.4 + depth;
        const ring = floor(along);
        const inRing = along - ring;
        const around = (Math.atan2(y, x) / TAU + 1 + t * 0.012 + far * twist + ((ring & 1) * 0.5) / plates) * plates;
        const plate = floor(around);
        const inPlate = around - plate;
        const ringScale = (r * r) / (width * 3.4);
        const gap = min(min(inRing, 1 - inRing) * ringScale, (min(inPlate, 1 - inPlate) * r * TAU) / plates);
        const detail = clamp(1 - (pixel * 0.7) / ringScale, 0, 1);
        const solid = smooth(0.004, 0.004 + pixel * 1.3, gap);
        const tone = LATTICE[((((plate % plates) + plates) % plates) * 37 + (ring & 63) * 101) & 1023];
        const near = exp(-far * 0.5);
        const lit = ring % 7 === 0;
        let pulse = 0.5 + 0.5 * cos(((along - 0.5) / 7) * TAU);
        pulse *= pulse;
        pulse *= pulse;
        pulse *= pulse;
        let facing = clamp(0.5 + 0.5 * ((y / r) * 0.8 + (x / r) * lamp), 0, 1);
        facing = facing * facing * facing;
        const bevel = (1 - smooth(0.004, 0.03, gap)) * solid;
        let light = 0.13 + 0.12 * tone + facing * 0.2 + bevel * 0.13 * (0.4 + facing) + pulse * (0.16 + 0.2 * heat);
        if (tone > 0.93 - heat * 0.36) light += (0.22 + 0.32 * heat) * (1 - 0.5 * Math.abs(inRing - 0.5));
        if (lit) light = 0.6 + 0.35 * heat;
        light = lerp(0.26, lerp(0.03 + pulse * 0.16, light, solid), detail);
        const glow = (1 - near) ** 1.6 * (0.55 + heat * 0.52);
        field[i] = light * (0.25 + 0.75 * near) + glow * 0.9;
        shine[i] = max(0, glow - 0.8) * 1.3 + (lit ? 0.12 * solid * near : 0) + bevel * facing * 0.22 * near;
      }
    }
  }
}

/** Pairs of wave numbers, simple figures first. */
const MODES = [[1, 2], [1, 3], [2, 3], [1, 4], [3, 4], [2, 5], [3, 5], [4, 5], [2, 7], [5, 6], [3, 7], [5, 7]];
const GRAINS = 7000;

/** Sand on a square plate, shaken away from where the plate moves. */
export class Chladni extends Glowing {
  readonly warm = 110;
  private t = 0;
  private random = random(23);
  private x = Float32Array.from({ length: GRAINS }, this.random);
  private y = Float32Array.from({ length: GRAINS }, this.random);
  private sand = new Float32Array(N * N);
  private wave = new Float32Array(N * N);

  private mode(turn: number, size: number): [Float32Array, Float32Array] {
    const [m, n] = MODES[clamp(Math.floor((1 - size) * 8 + ((turn * 5) % 4)), 0, 11)];
    const line = (k: number) => Float32Array.from({ length: N }, (_, i) => Math.cos(((k * (i + 0.5)) / N) * Math.PI));
    return [line(m), line(n)];
  }

  step(dt: number, knobs: number[], drive: number) {
    const { sand, wave, x: xs, y: ys, random: next } = this;
    const heat = this.heat(knobs, drive);
    this.t += dt * (0.03 + knobs[1] * 0.28) * (0.6 + heat);
    const turn = Math.floor(this.t);
    const change = smooth(0.62, 1, this.t - turn);
    const [am, an] = this.mode(turn, knobs[2]);
    const [bm, bn] = this.mode(turn + 1, knobs[2]);
    for (let row = 0, i = 0; row < N; row++) {
      for (let col = 0; col < N; col++, i++) {
        wave[i] =
          Math.abs(lerp(am[col] * an[row] - an[col] * am[row], bm[col] * bn[row] - bn[col] * bm[row], change)) * 0.5;
      }
    }
    const fade = Math.exp(-dt * 9);
    const shaking = 0.3 + heat * 1.3;
    const loose = 1 - knobs[3];
    const slide = dt * (0.3 + loose * 0.7) * shaking * 1.1;
    const jump = Math.sqrt(dt) * (0.1 + loose * 0.12) * shaking;
    for (let i = 0; i < N * N; i++) sand[i] = sand[i] < 1e-4 ? 0 : sand[i] * fade;
    const amount = (1 - fade) * 0.62;
    const grains = Math.trunc(GRAINS * (0.3 + knobs[4] * 0.7));
    for (let g = 0; g < grains; g++) {
      let x = xs[g];
      let y = ys[g];
      const at = clamp(Math.trunc(y * N), 2, N - 3) * N + clamp(Math.trunc(x * N), 2, N - 3);
      const hop = jump * (wave[at] * 1.6 + 0.3);
      x += -(wave[at + 2] - wave[at - 2]) * slide + (next() - 0.5) * hop;
      y += -(wave[at + N * 2] - wave[at - N * 2]) * slide + (next() - 0.5) * hop;
      if (x < 0.004 || x > 0.996 || y < 0.004 || y > 0.996) {
        x = next();
        y = next();
      }
      xs[g] = x;
      ys[g] = y;
      deposit(sand, x * N, y * N, amount);
    }
  }

  protected light(_knobs: number[], heat: number) {
    const { sand, wave, field, shine } = this;
    for (let i = 0; i < N * N; i++) {
      const here = sand[i];
      const moving = wave[i];
      const rise = here - sand[i >= N ? i - N : i];
      const cover = 1 - Math.exp(-here * 1.35);
      field[i] =
        0.035 +
        moving * moving * (0.2 + 0.3 * heat) * (1 - cover) +
        cover * (0.5 + heat * 0.18 + moving * 0.6) +
        rise * 0.1;
      shine[i] = clamp(rise * 0.22 * cover, 0, 0.5);
    }
  }
}
