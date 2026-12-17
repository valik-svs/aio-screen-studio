/**
 * Procedural animation presets: classic demoscene and generative-art effects,
 * written from scratch for a 320 × 320 panel.
 *
 * Two kinds live here:
 * - Stateless effects (plasma, lava, tunnel, Voronoi, harmonograph, rain,
 *   snow) are pure functions of the layer clock, like the older presets.
 * - Simulations (fire, flow field, Game of Life, boids) carry state between
 *   frames, kept per layer. They step on a fixed tick, so a frame drawn twice
 *   for the same instant does not advance them twice.
 *
 * Per-pixel effects compute into a small buffer (its size set by `detail`) and
 * are scaled up when drawn, which is what keeps them cheap.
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

/** Smooth 3D value noise in [0, 1]: what the flow field steers by. */
function valueNoise(x: number, y: number, z: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf), w = zf * zf * (3 - 2 * zf);
  const h = (i: number, j: number, k: number) => hash(i * 157.31 + j * 311.7 + k * 74.7);
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  return lerp(
    lerp(lerp(h(xi, yi, zi), h(xi + 1, yi, zi), u), lerp(h(xi, yi + 1, zi), h(xi + 1, yi + 1, zi), u), v),
    lerp(lerp(h(xi, yi, zi + 1), h(xi + 1, yi, zi + 1), u), lerp(h(xi, yi + 1, zi + 1), h(xi + 1, yi + 1, zi + 1), u), v),
    w
  );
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

/** A loop from colour to colour 2 and back, or the hue wheel. */
function cyclicPalette(config: AnimationConfig): Uint8ClampedArray {
  return palette(`cyc|${config.colorMode}|${config.color}|${config.color2}`, () => {
    if (config.colorMode === "rainbow") {
      return Array.from({ length: 13 }, (_, i) => ({ at: i / 12, rgb: hue(i / 12), a: 1 }));
    }
    const a = rgbOf(config.color), b = rgbOf(config.color2);
    return [
      { at: 0, rgb: b, a: 1 },
      { at: 0.5, rgb: a, a: 1 },
      { at: 0.75, rgb: mix(a, WHITE, 0.35), a: 1 },
      { at: 1, rgb: b, a: 1 },
    ];
  });
}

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
  /** Audio drive 0–1; 1 when the layer does not react to sound. */
  level: number;
  baseAlpha: number;
}

/** Fire from the PlayStation port of DOOM: heat rises, cools at random, drifts. */
function fire(f: EffectFrame) {
  const { config } = f;
  const { w, h } = bufferSize(f.width, f.height, config.detail, 0.6);
  const peak = Math.max(8, Math.round(((0.3 + config.density * 0.8) * h) / 2));
  const state = stateFor(f.key, `fire|${w}|${h}`, () => ({ heat: new Uint8Array(w * h), clock: { last: f.timestamp, acc: 0 } }));
  const spread = Math.max(1, Math.round(3 * config.scale));
  const fuel = Math.round(peak * (0.55 + 0.45 * f.level));
  const steps = ticksDue(state.clock, f.timestamp, 30 * config.speed);
  for (let s = 0; s < steps; s++) {
    const heat = state.heat;
    // Uneven fuel along the base and an occasional extra cooling step give
    // the flames ragged tongues instead of a flat top.
    for (let x = 0; x < w; x++) heat[(h - 1) * w + x] = Math.round(fuel * (0.8 + Math.random() * 0.2));
    for (let y = 1; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const src = y * w + x;
        const value = heat[src];
        if (value === 0) {
          heat[src - w] = 0;
          continue;
        }
        const r = Math.floor(Math.random() * (spread + 1));
        let drift = 1 - r;
        if (config.wind !== 0 && Math.random() < Math.abs(config.wind)) drift += config.wind > 0 ? 1 : -1;
        const dx = (((x + drift) % w) + w) % w;
        heat[(y - 1) * w + dx] = Math.max(0, value - (r & 1) - (Math.random() < 0.12 ? 1 : 0));
      }
    }
  }
  const lut = palette(`fire|${config.colorMode}|${config.color}|${config.color2}`, () => {
    if (config.colorMode === "rainbow") {
      return [
        { at: 0, rgb: hue(0.75), a: 0 },
        ...Array.from({ length: 6 }, (_, i) => ({ at: 0.1 + i * 0.15, rgb: hue(0.75 - i * 0.15), a: 1 })),
        { at: 1, rgb: WHITE, a: 1 },
      ];
    }
    const hot = rgbOf(config.color), edge = rgbOf(config.color2);
    return [
      { at: 0, rgb: edge, a: 0 },
      { at: 0.12, rgb: edge, a: 0.6 },
      { at: 0.35, rgb: edge, a: 1 },
      { at: 0.7, rgb: hot, a: 1 },
      { at: 0.94, rgb: mix(hot, WHITE, 0.35), a: 1 },
      { at: 1, rgb: mix(hot, WHITE, 0.75), a: 1 },
    ];
  });
  const surface = pixelSurface(`${f.key}|px`, w, h);
  const data = surface.image.data;
  const reverse = config.direction === "reverse";
  for (let y = 0; y < h; y++) {
    const row = reverse ? h - 1 - y : y;
    for (let x = 0; x < w; x++) {
      const i = Math.min(255, Math.round((state.heat[y * w + x] / peak) * 255)) * 4;
      const o = (row * w + x) * 4;
      data[o] = lut[i];
      data[o + 1] = lut[i + 1];
      data[o + 2] = lut[i + 2];
      data[o + 3] = lut[i + 3];
    }
  }
  present(f.ctx, surface, f.width, f.height, config.smooth);
}

/** Old-school plasma: four interfering sine fields through a looping palette. */
function plasma(f: EffectFrame) {
  const { config } = f;
  const { w, h } = bufferSize(f.width, f.height, config.detail);
  const surface = pixelSurface(`${f.key}|px`, w, h);
  const data = surface.image.data;
  const lut = cyclicPalette(config);
  const freq = (4 + config.density * 16) / config.scale;
  const t = f.seconds;
  const shift = t * 40 + f.level * 40;
  const cx = 0.5 + Math.sin(t * 0.37) * 0.4, cy = 0.5 + Math.cos(t * 0.29) * 0.4;
  for (let y = 0; y < h; y++) {
    const v = y / h;
    const rowA = Math.sin(v * freq * 1.1 + t * 1.3);
    for (let x = 0; x < w; x++) {
      const u = x / w;
      const value =
        Math.sin(u * freq + t) +
        rowA +
        Math.sin((u + v) * freq * 0.7 + t * 0.7) +
        Math.sin(Math.hypot(u - cx, v - cy) * freq * 1.6 - t * 1.1);
      const i = (((value + 4) * 32 + shift) & 255) * 4;
      const o = (y * w + x) * 4;
      data[o] = lut[i];
      data[o + 1] = lut[i + 1];
      data[o + 2] = lut[i + 2];
      data[o + 3] = 255;
    }
  }
  present(f.ctx, surface, f.width, f.height, config.smooth);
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

/** A flight down a striped tunnel, its mouth swaying. */
function tunnel(f: EffectFrame) {
  const { config } = f;
  const { w, h } = bufferSize(f.width, f.height, config.detail);
  const surface = pixelSurface(`${f.key}|px`, w, h);
  const data = surface.image.data;
  const lut = cyclicPalette(config);
  const t = f.seconds;
  const segments = Math.round(4 + config.density * 12);
  const depth = 0.35 * config.scale;
  const cx = w * (0.5 + Math.sin(t * 0.5) * 0.12), cy = h * (0.5 + Math.cos(t * 0.37) * 0.12);
  const reach = Math.hypot(w, h) / 2;
  const glow = 0.75 + f.level * 0.25;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx, dy = y - cy;
      const r = Math.hypot(dx, dy) + 0.5;
      const u = (depth * reach) / r + t * 0.8;
      const v = (Math.atan2(dy, dx) / (Math.PI * 2)) * segments + t * 0.15 * segments;
      const check = 0.5 + 0.5 * Math.sin(u * Math.PI * 2) * Math.sin(v * Math.PI * 2);
      const i = (Math.floor(check * 127 + u * 16) & 255) * 4;
      const light = Math.min(1, (r / reach) * 2.2) * glow;
      const o = (y * w + x) * 4;
      data[o] = lut[i] * light;
      data[o + 1] = lut[i + 1] * light;
      data[o + 2] = lut[i + 2] * light;
      data[o + 3] = 255;
    }
  }
  present(f.ctx, surface, f.width, f.height, config.smooth);
}

/** Voronoi cells around drifting seeds, outlined where two cells meet. */
function voronoi(f: EffectFrame) {
  const { config } = f;
  const { w, h } = bufferSize(f.width, f.height, config.detail, 0.6);
  const surface = pixelSurface(`${f.key}|px`, w, h);
  const data = surface.image.data;
  const count = Math.round(4 + config.density * 28);
  const t = f.seconds;
  const sx = new Float32Array(count), sy = new Float32Array(count);
  const colour: Rgb[] = [];
  for (let s = 0; s < count; s++) {
    sx[s] = w * (0.5 + 0.48 * Math.sin(t * (0.1 + hash(s * 1.7) * 0.25) + hash(s * 2.3) * 6.28));
    sy[s] = h * (0.5 + 0.48 * Math.cos(t * (0.08 + hash(s * 3.1) * 0.22) + hash(s * 4.3) * 6.28));
    colour.push(shade(config, config.colorMode === "rainbow" ? hash(s * 5.9) + t * 0.03 : hash(s * 5.9)));
  }
  const border = Math.max(0.3, 0.8 * config.scale * (w / 160));
  const edge = mix(rgbOf(config.color), WHITE, 0.25);
  const lift = 0.8 + f.level * 0.2;
  const reach = Math.max(w, h) / Math.sqrt(count);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let d1 = Infinity, d2 = Infinity, near = 0;
      for (let s = 0; s < count; s++) {
        const dx = x - sx[s], dy = y - sy[s];
        const d = dx * dx + dy * dy;
        if (d < d1) { d2 = d1; d1 = d; near = s; }
        else if (d < d2) d2 = d;
      }
      const a = Math.sqrt(d1), gap = Math.sqrt(d2) - a;
      const o = (y * w + x) * 4;
      if (gap < border) {
        data[o] = edge[0]; data[o + 1] = edge[1]; data[o + 2] = edge[2];
      } else {
        const light = Math.max(0.25, 1 - a / reach) * lift;
        const c = colour[near];
        data[o] = c[0] * light; data[o + 1] = c[1] * light; data[o + 2] = c[2] * light;
      }
      data[o + 3] = 255;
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
  const head = t * 1.6;
  const at = (s: number): [number, number] => [
    cx + size * (Math.sin(f1 * s) + Math.sin(f2 * s + 1.3)),
    cy + size * (Math.sin(f3 * s + 0.7) + Math.sin(f4 * s + 2.1)),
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
      const [x, y] = at(head - window + (p / points) * window);
      if (p === from) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  const [hx, hy] = at(head);
  ctx.globalAlpha = f.baseAlpha;
  ctx.fillStyle = css(mix(shade(config, 1), WHITE, 0.6));
  ctx.beginPath();
  ctx.arc(hx, hy, Math.max(1.5, 2.5 * config.scale), 0, Math.PI * 2);
  ctx.fill();
}

/** Rain streaks or snowflakes; reverse makes them rise like bubbles. */
function precipitation(f: EffectFrame, snow: boolean) {
  const { ctx, config } = f;
  const count = Math.round((snow ? 20 : 30) + config.density * (snow ? 220 : 370));
  const t = f.seconds * (0.75 + f.level * 0.5);
  const overscan = Math.abs(config.wind) * f.height * 0.8;
  const a = rgbOf(config.color), b = rgbOf(config.color2);
  ctx.lineCap = "round";
  for (let d = 0; d < count; d++) {
    const depth = hash(d * 7.1);
    const fall = snow ? 0.08 + depth * 0.12 : 0.6 + depth * 0.9;
    const length = (snow ? 0 : 6 + depth * 12) * config.scale;
    const span = f.height + length + 8;
    const progress = ((((hash(d * 3.3) + t * fall) % 1) + 1) % 1);
    const y = progress * span - length - 4;
    const sway = snow ? Math.sin(t * (1 + depth) + d) * 6 * config.scale : 0;
    const x = hash(d * 1.9) * (f.width + overscan * 2) - overscan + config.wind * y * 0.8 + sway;
    const colour = config.colorMode === "rainbow" ? hue(hash(d * 2.7)) : mix(b, a, depth);
    ctx.globalAlpha = f.baseAlpha * (0.35 + depth * 0.65);
    if (snow) {
      ctx.fillStyle = css(colour);
      ctx.beginPath();
      ctx.arc(x, y, (0.8 + depth * 2.2) * config.scale, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.strokeStyle = css(colour);
      ctx.lineWidth = Math.max(0.8, (0.6 + depth) * config.scale);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + config.wind * length * 0.8, y + length);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = f.baseAlpha;
}

/** Particles carried along a slowly changing noise field, leaving trails. */
function flow(f: EffectFrame) {
  const { config } = f;
  const count = Math.round(150 + config.density * 1850);
  const state = stateFor(f.key, `flow|${count}`, () => {
    const p = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      p[i * 3] = Math.random() * f.width;
      p[i * 3 + 1] = Math.random() * f.height;
      p[i * 3 + 2] = Math.random() * 200;
    }
    return { p, clock: { last: f.timestamp, acc: 0 }, z: 0 };
  });
  const surface = trailCanvas(f.key, f.width, f.height);
  const tctx = surface.ctx;
  const zoom = 0.006 / config.scale;
  const stride = (1.4 + f.level * 0.8) * (config.direction === "reverse" ? -1 : 1);
  const buckets = 8;
  const steps = ticksDue(state.clock, f.timestamp, 30 * config.speed, 2);
  for (let s = 0; s < steps; s++) {
    fade(tctx, surface.canvas.width, surface.canvas.height, config.trail);
    state.z += 0.004;
    const paths: Path2D[] = Array.from({ length: buckets }, () => new Path2D());
    const p = state.p;
    for (let i = 0; i < count; i++) {
      const x = p[i * 3], y = p[i * 3 + 1];
      const angle = valueNoise(x * zoom, y * zoom, state.z) * Math.PI * 4 + config.wind * 1.2;
      const nx = x + Math.cos(angle) * stride, ny = y + Math.sin(angle) * stride;
      const bucket = Math.min(buckets - 1, Math.floor((((angle / (Math.PI * 2)) % 1) + 1) % 1 * buckets));
      paths[bucket].moveTo(x, y);
      paths[bucket].lineTo(nx, ny);
      p[i * 3] = nx;
      p[i * 3 + 1] = ny;
      p[i * 3 + 2] -= 1;
      if (p[i * 3 + 2] <= 0 || nx < 0 || ny < 0 || nx > f.width || ny > f.height) {
        p[i * 3] = Math.random() * f.width;
        p[i * 3 + 1] = Math.random() * f.height;
        p[i * 3 + 2] = 60 + Math.random() * 200;
      }
    }
    tctx.lineWidth = Math.max(0.6, config.scale * 0.9);
    for (let b = 0; b < buckets; b++) {
      tctx.strokeStyle = css(shade(config, config.colorMode === "rainbow" ? b / buckets + state.z : Math.abs(b / (buckets - 1) * 2 - 1)), 0.9);
      tctx.stroke(paths[b]);
    }
  }
  f.ctx.drawImage(surface.canvas, 0, 0, f.width, f.height);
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
    case "fire": fire(frame); return true;
    case "plasma": plasma(frame); return true;
    case "lava": lava(frame); return true;
    case "tunnel": tunnel(frame); return true;
    case "voronoi": voronoi(frame); return true;
    case "harmonograph": harmonograph(frame); return true;
    case "rain": precipitation(frame, false); return true;
    case "snow": precipitation(frame, true); return true;
    case "flow": flow(frame); return true;
    case "life": life(frame); return true;
    case "boids": boids(frame); return true;
    default: return false;
  }
}
