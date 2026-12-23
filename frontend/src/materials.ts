/**
 * Material animations: per-pixel surfaces computed at 128 × 128 and scaled up
 * to the layer. The daemon draws the same picture in `render/material.rs`;
 * change both together.
 *
 * A material advances on a fixed 30 Hz tick of the layer clock, so frames drawn
 * twice for one instant do not advance it twice and changing the speed never
 * makes the picture jump.
 */
import { getLatestTelemetry, metricDefinition, metricValue, type MetricKey } from "./telemetry";

type Rgb = [number, number, number];

export interface MaterialKnob {
  label: string;
  /** What the two ends of the slider mean. */
  from: string;
  to: string;
  value: number;
}

export const MATERIAL_LOOKS: { name: string; stops: string[] }[] = [
  { name: "Ice", stops: ["#050b16", "#0f3357", "#2f82b8", "#a5e0f2", "#f6fdff"] },
  { name: "Sea", stops: ["#03110f", "#0a4545", "#18948a", "#86e2c4", "#f4fff0"] },
  { name: "Moss", stops: ["#090f07", "#2a4419", "#76942a", "#d2dc5e", "#fdffe2"] },
  { name: "Honey", stops: ["#120a04", "#5c2e08", "#c97a10", "#ffd152", "#fffbe2"] },
  { name: "Magma", stops: ["#10060a", "#5e1010", "#da3a14", "#ffa032", "#fff4cc"] },
  { name: "Raspberry", stops: ["#12060f", "#5a1034", "#c92a58", "#ff9186", "#fff1e4"] },
  { name: "Sunset", stops: ["#0a0f26", "#35244f", "#c14a5a", "#ffb562", "#fff4d4"] },
  { name: "Bone", stops: ["#0a0a0a", "#36332e", "#8f887b", "#dcd4c2", "#ffffff"] },
];

export const PLASMA_KNOBS: MaterialKnob[] = [
  { label: "Heat", from: "smoulders", to: "shines", value: 0.5 },
  { label: "Speed", from: "frozen", to: "flows", value: 0.4 },
  { label: "Fold size", from: "small", to: "large", value: 0.5 },
  { label: "Creases", from: "smooth", to: "crumpled", value: 0.5 },
  { label: "Veins", from: "none", to: "bright", value: 0.3 },
  { label: "Brightness", from: "faint", to: "bright", value: 0.6 },
];
const PLASMA_LOOK = 6;

export const MATERIAL_DRIVERS = ["none", "cpu_temp", "gpu_temp", "cpu_usage", "gpu_usage"] as const;
export type MaterialDriver = (typeof MATERIAL_DRIVERS)[number];

export interface MaterialConfig {
  /** 0–1 each, in the order of `PLASMA_KNOBS`. */
  knobs: number[];
  look: number;
  /** The sensor that heats the material up. */
  driver: MaterialDriver;
}

const clamp = (v: number, min: number, max: number) => (v < min ? min : v > max ? max : v);

export function readMaterialConfig(content: Record<string, unknown>): MaterialConfig {
  const knobs = Array.isArray(content.knobs) ? (content.knobs as unknown[]) : [];
  const look = typeof content.look === "number" && Number.isFinite(content.look) ? Math.round(content.look) : PLASMA_LOOK;
  return {
    knobs: PLASMA_KNOBS.map(({ value }, i) => {
      const held = knobs[i];
      return typeof held === "number" && Number.isFinite(held) ? clamp(held, 0, 1) : value;
    }),
    look: clamp(look, 0, MATERIAL_LOOKS.length - 1),
    driver: MATERIAL_DRIVERS.includes(content.driver as MaterialDriver) ? (content.driver as MaterialDriver) : "none",
  };
}

/** Whether an animation layer needs sensor readings to draw. */
export function materialUsesTelemetry(content: Record<string, unknown>): boolean {
  return content.preset === "plasma" && readMaterialConfig(content).driver !== "none";
}

/** The drive at which a material runs exactly as its Heat slider says. */
const REST = 0.35;

function sensorDrive(driver: MaterialDriver): number {
  if (driver === "none") return REST;
  const key: MetricKey = driver;
  const value = metricValue(getLatestTelemetry(), key);
  if (value === null) return REST;
  if (key.endsWith("_temp")) return clamp((value - 35) / 55, 0, 1);
  const { min, max } = metricDefinition(key);
  return clamp((value - min) / (max - min), 0, 1);
}

const N = 128;
const TICK = 1 / 30;
const STOPS = [0, 0.24, 0.52, 0.78, 1];

/** 256 RGB entries of a look, with the brightness knob applied. */
function lookTable(look: number, brightness: number): Float32Array {
  const stops = MATERIAL_LOOKS[look].stops.map(
    (hex): Rgb => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)]
  );
  const gain = 0.43 + brightness * 0.95;
  const lut = new Float32Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const at = i / 255;
    let s = 0;
    while (s < 3 && at > STOPS[s + 1]) s++;
    const f = (at - STOPS[s]) / (STOPS[s + 1] - STOPS[s]);
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = (stops[s][c] + (stops[s + 1][c] - stops[s][c]) * f) * gain;
  }
  return lut;
}

const heights = new Float32Array(N * N);
const columnA = new Float64Array(N);
const columnE = new Float64Array(N);

/** Folded cloth: a height field warped by itself three times, lit from the upper left. */
function paintPlasma(out: Uint8ClampedArray, y: number, heat: number, knobs: number[], lut: Float32Array) {
  const { sin, sqrt, abs, min } = Math;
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
      const field = h * (0.6 + heat * 0.32) * (0.42 + 0.85 * light) + vein * 0.42 + heat * 0.05;
      const shine = (min(1, light * 1.02) ** 26 * 0.38 * (0.4 + h) + vein * 0.12) * 215;
      const from = ((clamp(field, 0, 1) * 255) | 0) * 3;
      const o = i * 4;
      out[o] = lut[from] + shine;
      out[o + 1] = lut[from + 1] + shine;
      out[o + 2] = lut[from + 2] + shine * 0.92;
    }
  }
}

interface MaterialState {
  phase: number;
  last: number;
  due: number;
  drawn: string;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  image: ImageData;
}

const states = new Map<string, MaterialState>();

function createState(timestamp: number): MaterialState {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = N;
  const ctx = canvas.getContext("2d")!;
  const image = ctx.createImageData(N, N);
  for (let o = 3; o < image.data.length; o += 4) image.data[o] = 255;
  return { phase: 31, last: timestamp, due: 2, drawn: "", canvas, ctx, image };
}

/**
 * Draws the plasma over a `width × height` box.
 * `sound` is the audio drive, or null when the layer does not listen to sound.
 */
export function drawPlasma(
  ctx: CanvasRenderingContext2D,
  key: string,
  config: MaterialConfig,
  width: number,
  height: number,
  timestamp: number,
  speed: number,
  sound: number | null
) {
  const { knobs, look } = config;
  let state = states.get(key);
  if (!state) {
    state = createState(timestamp);
    if (states.size > 40) states.delete(states.keys().next().value!);
    states.set(key, state);
  }
  const elapsed = timestamp - state.last;
  state.last = timestamp;
  if (elapsed > 0 && elapsed < 500) state.due += (elapsed / 1000) * 30 * speed;
  const ticks = Math.min(4, Math.floor(state.due));
  state.due -= Math.floor(state.due);

  const heat = clamp(knobs[0] + ((sound ?? sensorDrive(config.driver)) - REST) * 0.9, 0, 1);
  state.phase += ticks * TICK * (0.05 + knobs[1] * 0.75) * (0.6 + heat * 0.8);
  const shown = `${look}|${knobs}`;
  if (ticks > 0 || state.drawn !== shown) {
    paintPlasma(state.image.data, state.phase, heat, knobs, lookTable(look, knobs[5]));
    state.ctx.putImageData(state.image, 0, 0);
    state.drawn = shown;
  }

  // Square, covering the layer: a stretched layer crops instead of distorting.
  const side = Math.max(width, height);
  const before = ctx.imageSmoothingEnabled;
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(state.canvas, (width - side) / 2, (height - side) / 2, side, side);
  ctx.imageSmoothingEnabled = before;
}
