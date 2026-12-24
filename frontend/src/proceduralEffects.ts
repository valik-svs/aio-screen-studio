/**
 * Procedural animation presets: classic demoscene and generative-art effects,
 * written from scratch for a 320 × 320 panel.
 *
 * Chosen for how little they cost: each draws in well under a millisecond and
 * changes few pixels from frame to frame, which is what the video encoder pays
 * for. Two kinds live here:
 * - Stateless effects (lava, harmonograph, snow) are pure functions of the
 *   layer clock, like the older presets.
 * - Simulations (Game of Life, boids) carry state between
 *   frames, kept per layer. They step on a fixed tick, so a frame drawn twice
 *   for the same instant does not advance them twice.
 *
 * The lava lamp computes into a small buffer (its size set by `detail`) and is
 * scaled up when drawn, which is what keeps it cheap.
 */
import type { AnimationConfig } from "./themeDocument";

type Rgb = [number, number, number];

/** #rgb, #rrggbb or #rrggbbaa. The alpha is ignored: layer opacity covers it. */
function rgbOf(value: string): Rgb {
  const hex = value.trim().replace(/^#/, "");
  const full = hex.length === 3 || hex.length === 4 ? [...hex].map((c) => c + c).join("") : hex;
  if (!/^[0-9a-f]{6}/i.test(full)) return [255, 255, 255];
  return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
}

function mix(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function hue(h: number, s = 0.85, l = 0.58): Rgb {
  const k = (n: number) => (n + h * 12) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

const css = ([r, g, b]: Rgb, a = 1) => `rgba(${r | 0},${g | 0},${b | 0},${a})`;

function hash(n: number): number {
  const v = Math.sin(n * 12.9898) * 43758.5453;
  return v - Math.floor(v);
}

/* ---------- palettes ---------- */

type Stop = { at: number; rgb: Rgb; a: number };
const paletteCache = new Map<string, Uint8ClampedArray>();

/** 256 RGBA entries interpolated between the stops. */
function palette(key: string, build: () => Stop[]): Uint8ClampedArray {
  const cached = paletteCache.get(key);
  if (cached) return cached;
  const stops = build();
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let s = 0;
    while (s < stops.length - 2 && t > stops[s + 1].at) s++;
    const a = stops[s], b = stops[s + 1];
    const f = b.at === a.at ? 0 : Math.max(0, Math.min(1, (t - a.at) / (b.at - a.at)));
    const rgb = mix(a.rgb, b.rgb, f);
    lut[i * 4] = rgb[0];
    lut[i * 4 + 1] = rgb[1];
    lut[i * 4 + 2] = rgb[2];
    lut[i * 4 + 3] = (a.a + (b.a - a.a) * f) * 255;
  }
  if (paletteCache.size > 64) paletteCache.clear();
  paletteCache.set(key, lut);
  return lut;
}

const WHITE: Rgb = [255, 255, 255];

/** Colour at a point of the gradient, for effects that draw with paths. */
function shade(config: AnimationConfig, t: number): Rgb {
  if (config.colorMode === "rainbow") return hue(((t % 1) + 1) % 1);
  return mix(rgbOf(config.color2), rgbOf(config.color), Math.max(0, Math.min(1, t)));
}

/* ---------- per-layer surfaces and state ---------- */

interface PixelSurface {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  image: ImageData;
}

const surfaces = new Map<string, PixelSurface>();
const states = new Map<string, { kind: string; data: unknown }>();

function pixelSurface(key: string, w: number, h: number): PixelSurface {
  let surface = surfaces.get(key);
  if (!surface || surface.canvas.width !== w || surface.canvas.height !== h) {
    const canvas = surface?.canvas ?? document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d")!;
    surface = { canvas, ctx, image: ctx.createImageData(w, h) };
    if (surfaces.size > 48) surfaces.clear();
    surfaces.set(key, surface);
  }
  return surface;
}

function present(ctx: CanvasRenderingContext2D, surface: PixelSurface, width: number, height: number, smooth: boolean) {
  surface.ctx.putImageData(surface.image, 0, 0);
  const before = ctx.imageSmoothingEnabled;
  ctx.imageSmoothingEnabled = smooth;
  ctx.drawImage(surface.canvas, 0, 0, width, height);
  ctx.imageSmoothingEnabled = before;
}

/** The buffer size a per-pixel effect computes at. */
function bufferSize(width: number, height: number, detail: number, cap = 1) {
  const f = Math.min(detail, cap);
  return { w: Math.max(8, Math.round(width * f)), h: Math.max(8, Math.round(height * f)) };
}

function stateFor<T>(key: string, kind: string, create: () => T): T {
  const held = states.get(key);
  if (held && held.kind === kind) return held.data as T;
  const data = create();
  if (states.size > 48) states.clear();
  states.set(key, { kind, data });
  return data;
}

/** Drops what the effect drawn under `key` keeps between frames. */
export function forgetEffect(key: string): void {
  states.delete(key);
  for (const name of surfaces.keys()) if (name.startsWith(`${key}|`)) surfaces.delete(name);
}

/**
 * How many fixed ticks to run now. Keyed by the layer clock, not by calls, so
 * an editor preview and a frame for the panel drawn at the same instant step
 * the simulation once. A clock that jumps (seek, restart) resynchronises
 * instead of fast-forwarding.
 */
function ticksDue(clock: { last: number; acc: number }, timestamp: number, rate: number, max = 4): number {
  const dt = timestamp - clock.last;
  clock.last = timestamp;
  if (dt <= 0 || dt > 500) return 0;
  clock.acc += (dt / 1000) * rate;
  const steps = Math.min(max, Math.floor(clock.acc));
  clock.acc -= Math.floor(clock.acc);
  return steps;
}

/** A transparent canvas that fades by `trail` each tick. */
function trailCanvas(key: string, width: number, height: number) {
  return pixelSurface(`${key}|trail`, Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));
}

function fade(ctx: CanvasRenderingContext2D, w: number, h: number, trail: number) {
  ctx.globalCompositeOperation = "destination-out";
  ctx.fillStyle = `rgba(0,0,0,${Math.max(0.03, 1 - trail)})`;
  ctx.fillRect(0, 0, w, h);
  ctx.globalCompositeOperation = "source-over";
}

/* ---------- effects ---------- */

export interface EffectFrame {
  ctx: CanvasRenderingContext2D;
  key: string;
  config: AnimationConfig;
  width: number;
  height: number;
  /** Layer clock in ms, before speed is applied. */
  timestamp: number;
  /** Seconds scaled by speed and direction: the clock stateless effects run on. */
  seconds: number;
  /** `seconds` counted at the pace of the sound: see `loudSeconds`. */
  loud: number;
  /** Audio drive 0–1; 1 when the layer does not react to sound. */
  level: number;
  baseAlpha: number;
}

/** Lava lamp: metaballs whose fields merge when they meet. */
function lava(f: EffectFrame) {
  const { config } = f;
  const { w, h } = bufferSize(f.width, f.height, config.detail);
  const surface = pixelSurface(`${f.key}|px`, w, h);
  const data = surface.image.data;
  const count = Math.round(3 + config.density * 9);
  const t = f.seconds;
  const bx = new Float32Array(count), by = new Float32Array(count), br = new Float32Array(count);
  const side = Math.min(w, h);
  for (let b = 0; b < count; b++) {
    bx[b] = w * (0.5 + Math.sin(t * (0.21 + hash(b * 1.3) * 0.3) + hash(b * 2.1) * 6.28) * 0.38);
    by[b] = h * (0.5 + Math.sin(t * (0.17 + hash(b * 3.7) * 0.25) + hash(b * 4.9) * 6.28) * 0.4);
    const r = side * (0.07 + hash(b * 5.3) * 0.07) * config.scale * (0.85 + f.level * 0.3);
    br[b] = r * r;
  }
  const lut = palette(`lava|${config.colorMode}|${config.color}|${config.color2}`, () => {
    const core = config.colorMode === "rainbow" ? hue(0.15) : rgbOf(config.color);
    const edge = config.colorMode === "rainbow" ? hue(0.85) : rgbOf(config.color2);
    return [
      { at: 0, rgb: edge, a: 0 },
      { at: 0.22, rgb: edge, a: 0.3 },
      { at: 0.25, rgb: edge, a: 1 },
      { at: 0.7, rgb: core, a: 1 },
      { at: 1, rgb: mix(core, WHITE, 0.45), a: 1 },
    ];
  });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let field = 0;
      for (let b = 0; b < count; b++) {
        const dx = x - bx[b], dy = y - by[b];
        field += br[b] / (dx * dx + dy * dy + 1);
      }
      // 0.55 is the faint glow, 0.97 the surface, 2.5 the brightest core.
      const i = Math.max(0, Math.min(255, Math.round(((field - 0.55) / 1.95) * 255))) * 4;
      const o = (y * w + x) * 4;
      data[o] = lut[i];
      data[o + 1] = lut[i + 1];
      data[o + 2] = lut[i + 2];
      data[o + 3] = lut[i + 3];
    }
  }
  present(f.ctx, surface, f.width, f.height, config.smooth);
}

/** A harmonograph pen: two slowly detuning pendulums drawing a looping figure. */
function harmonograph(f: EffectFrame) {
  const { ctx, config } = f;
  const t = f.seconds;
  const cx = f.width / 2, cy = f.height / 2;
  const size = Math.min(f.width, f.height) * 0.22 * config.scale * (0.85 + f.level * 0.15);
  const f1 = 2 + Math.sin(t * 0.013) * 0.02, f2 = 3 + Math.sin(t * 0.011) * 0.02;
  const f3 = 3 + Math.cos(t * 0.017) * 0.02, f4 = 2 + Math.cos(t * 0.019) * 0.02;
  const window = 6 + config.density * 50;
  const points = Math.round(window * 40);
  // How far each pendulum has swung: its frequency summed over time. The
  // frequency times all the time so far would whirl faster every hour.
  const rising = (f0: number, w: number) => 1.6 * (f0 * t + (0.02 * (1 - Math.cos(t * w))) / w);
  const falling = (f0: number, w: number) => 1.6 * (f0 * t + (0.02 * Math.sin(t * w)) / w);
  const s1 = rising(2, 0.013), s2 = rising(3, 0.011), s3 = falling(3, 0.017), s4 = falling(2, 0.019);
  // `s` is counted back from the pen, which is at 0.
  const at = (s: number): [number, number] => [
    cx + size * (Math.sin(s1 + f1 * s) + Math.sin(s2 + f2 * s + 1.3)),
    cy + size * (Math.sin(s3 + f3 * s + 0.7) + Math.sin(s4 + f4 * s + 2.1)),
  ];
  const chunks = 24;
  ctx.lineWidth = Math.max(1, 1.4 * config.scale);
  ctx.lineCap = "round";
  for (let c = 0; c < chunks; c++) {
    const from = Math.floor((c / chunks) * points), to = Math.floor(((c + 1) / chunks) * points);
    const progress = (c + 1) / chunks;
    ctx.strokeStyle = css(shade(config, config.colorMode === "rainbow" ? progress * 0.8 + t * 0.02 : progress));
    ctx.globalAlpha = f.baseAlpha * Math.pow(progress, 1.6 - config.trail);
    ctx.beginPath();
    for (let p = from; p <= to; p++) {
      const [x, y] = at((p / points) * window - window);
      if (p === from) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  const [hx, hy] = at(0);
  ctx.globalAlpha = f.baseAlpha;
  ctx.fillStyle = css(mix(shade(config, 1), WHITE, 0.6));
  ctx.beginPath();
  ctx.arc(hx, hy, Math.max(1.5, 2.5 * config.scale), 0, Math.PI * 2);
  ctx.fill();
}

/** Snowflakes drifting down and swaying; reverse makes them rise like bubbles. */
function snow(f: EffectFrame) {
  const { ctx, config } = f;
  const count = Math.round(20 + config.density * 220);
  const t = f.seconds * 0.75 + f.loud * 0.5;
  const overscan = Math.abs(config.wind) * f.height * 0.8;
  const a = rgbOf(config.color), b = rgbOf(config.color2);
  for (let d = 0; d < count; d++) {
    const depth = hash(d * 7.1);
    const span = f.height + 8;
    const progress = ((((hash(d * 3.3) + t * (0.08 + depth * 0.12)) % 1) + 1) % 1);
    const y = progress * span - 4;
    const sway = Math.sin(t * (1 + depth) + d) * 6 * config.scale;
    const x = hash(d * 1.9) * (f.width + overscan * 2) - overscan + config.wind * y * 0.8 + sway;
    ctx.globalAlpha = f.baseAlpha * (0.35 + depth * 0.65);
    ctx.fillStyle = css(config.colorMode === "rainbow" ? hue(hash(d * 2.7)) : mix(b, a, depth));
    ctx.beginPath();
    ctx.arc(x, y, (0.8 + depth * 2.2) * config.scale, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = f.baseAlpha;
}

/** Conway's Game of Life, reseeding itself when it settles. */
function life(f: EffectFrame) {
  const { config } = f;
  const cell = Math.max(2, Math.round(5 * config.scale));
  const cols = Math.max(8, Math.floor(f.width / cell)), rows = Math.max(8, Math.floor(f.height / cell));
  const seed = (grid: Uint8Array, amount: number) => {
    for (let i = 0; i < grid.length; i++) if (Math.random() < amount) grid[i] = 1;
  };
  const state = stateFor(f.key, `life|${cols}|${rows}`, () => {
    const grid = new Uint8Array(cols * rows);
    seed(grid, 0.15 + config.density * 0.3);
    return { grid, next: new Uint8Array(cols * rows), age: new Float32Array(cols * rows), clock: { last: f.timestamp, acc: 0 }, history: [] as number[], still: 0 };
  });
  const steps = ticksDue(state.clock, f.timestamp, 10 * config.speed, 3);
  for (let s = 0; s < steps; s++) {
    const { grid, next } = state;
    let population = 0, signature = 0;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = (y + dy + rows) % rows;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx || dy) n += grid[yy * cols + ((x + dx + cols) % cols)];
          }
        }
        const i = y * cols + x;
        const alive = grid[i] ? n === 2 || n === 3 : n === 3;
        next[i] = alive ? 1 : 0;
        if (alive) {
          population++;
          signature = (signature * 31 + i) | 0;
        }
      }
    }
    state.grid = next;
    state.next = grid;
    for (let i = 0; i < state.age.length; i++) state.age[i] = state.grid[i] ? 1 : state.age[i] * config.trail;
    // A board that repeats (still life, blinkers) or empties gets fresh cells.
    state.still = state.history.includes(signature) ? state.still + 1 : 0;
    state.history.push(signature);
    if (state.history.length > 6) state.history.shift();
    if (population < cols * rows * 0.02 || state.still > 20) {
      seed(state.grid, 0.08 + config.density * 0.2);
      state.still = 0;
    }
    if (config.audioSource === "system" && f.level > 0.6) seed(state.grid, (f.level - 0.6) * 0.05);
  }
  const surface = pixelSurface(`${f.key}|px`, cols, rows);
  const data = surface.image.data;
  const alive = config.colorMode === "rainbow" ? null : rgbOf(config.color);
  const dying = rgbOf(config.color2);
  for (let i = 0; i < state.age.length; i++) {
    const age = state.age[i];
    const c = alive ? (age >= 1 ? alive : dying) : hue(((i % cols) / cols + (i / cols / rows) * 0.5) % 1);
    const o = i * 4;
    data[o] = c[0];
    data[o + 1] = c[1];
    data[o + 2] = c[2];
    data[o + 3] = age >= 1 ? 255 : age * 200;
  }
  present(f.ctx, surface, cols * cell, rows * cell, false);
}

/** A flock: separation, alignment and cohesion, wrapping around the edges. */
function boids(f: EffectFrame) {
  const { config } = f;
  const count = Math.round(15 + config.density * 185);
  const state = stateFor(f.key, `boids|${count}`, () => {
    const b = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      b[i * 4] = Math.random() * f.width;
      b[i * 4 + 1] = Math.random() * f.height;
      b[i * 4 + 2] = Math.cos(a) * 1.5;
      b[i * 4 + 3] = Math.sin(a) * 1.5;
    }
    return { b, clock: { last: f.timestamp, acc: 0 } };
  });
  const surface = trailCanvas(f.key, f.width, f.height);
  const tctx = surface.ctx;
  const maxSpeed = 1.6 * (0.7 + f.level * 0.6);
  const view = 28, personal = 9;
  const steps = ticksDue(state.clock, f.timestamp, 30 * config.speed, 2);
  const b = state.b;
  for (let s = 0; s < steps; s++) {
    for (let i = 0; i < count; i++) {
      const x = b[i * 4], y = b[i * 4 + 1];
      let ax = 0, ay = 0, cx = 0, cy = 0, sx = 0, sy = 0, n = 0;
      for (let j = 0; j < count; j++) {
        if (j === i) continue;
        let dx = b[j * 4] - x, dy = b[j * 4 + 1] - y;
        if (dx > f.width / 2) dx -= f.width; else if (dx < -f.width / 2) dx += f.width;
        if (dy > f.height / 2) dy -= f.height; else if (dy < -f.height / 2) dy += f.height;
        const d2 = dx * dx + dy * dy;
        if (d2 > view * view) continue;
        n++;
        ax += b[j * 4 + 2];
        ay += b[j * 4 + 3];
        cx += dx;
        cy += dy;
        if (d2 < personal * personal) {
          sx -= dx / (d2 + 0.1);
          sy -= dy / (d2 + 0.1);
        }
      }
      let vx = b[i * 4 + 2], vy = b[i * 4 + 3];
      if (n) {
        vx += (ax / n - vx) * 0.05 + (cx / n) * 0.003 + sx * 1.5;
        vy += (ay / n - vy) * 0.05 + (cy / n) * 0.003 + sy * 1.5;
      }
      vx += config.wind * 0.02;
      const speed = Math.hypot(vx, vy) || 1;
      const limit = Math.min(maxSpeed, Math.max(maxSpeed * 0.5, speed));
      b[i * 4 + 2] = (vx / speed) * limit;
      b[i * 4 + 3] = (vy / speed) * limit;
    }
    for (let i = 0; i < count; i++) {
      b[i * 4] = (b[i * 4] + b[i * 4 + 2] + f.width) % f.width;
      b[i * 4 + 1] = (b[i * 4 + 1] + b[i * 4 + 3] + f.height) % f.height;
    }
  }
  if (steps > 0) fade(tctx, surface.canvas.width, surface.canvas.height, config.trail);
  const size = 2 + 3 * config.scale;
  for (let i = 0; i < count; i++) {
    const x = b[i * 4], y = b[i * 4 + 1];
    const angle = Math.atan2(b[i * 4 + 3], b[i * 4 + 2]);
    tctx.fillStyle = css(shade(config, config.colorMode === "rainbow" ? angle / (Math.PI * 2) + 0.5 : hash(i * 3.3)));
    tctx.beginPath();
    tctx.moveTo(x + Math.cos(angle) * size, y + Math.sin(angle) * size);
    tctx.lineTo(x + Math.cos(angle + 2.5) * size * 0.6, y + Math.sin(angle + 2.5) * size * 0.6);
    tctx.lineTo(x + Math.cos(angle - 2.5) * size * 0.6, y + Math.sin(angle - 2.5) * size * 0.6);
    tctx.closePath();
    tctx.fill();
  }
  f.ctx.drawImage(surface.canvas, 0, 0, f.width, f.height);
}

/** Draws one of the procedural presets. False when the preset is not one of them. */
export function drawProceduralEffect(frame: EffectFrame): boolean {
  switch (frame.config.preset) {
    case "lava": lava(frame); return true;
    case "harmonograph": harmonograph(frame); return true;
    case "snow": snow(frame); return true;
    case "life": life(frame); return true;
    case "boids": boids(frame); return true;
    default: return false;
  }}
