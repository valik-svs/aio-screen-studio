/**
 * Material animations: surfaces computed pixel by pixel at 128 or 160 points a
 * side and scaled up to the layer. The daemon draws the same pictures in
 * `render/material/`; change both together.
 *
 * A material advances on a fixed 30 Hz tick of the layer clock, so frames drawn
 * twice for one instant do not advance it twice and changing the speed never
 * makes the picture jump.
 */
import { getLatestTelemetry, metricDefinition, metricValue, type MetricKey } from "../telemetry";
import { Curtain } from "./curtain";
import { Dunes } from "./dunes";
import { Ferro } from "./ferro";
import { Chladni, Fire, GLOWING_LOOKS, Plasma, REST, Scope, Shaft } from "./glowing";
import { Ink } from "./ink";
import { TICK, clamp, type Material } from "./shared";
import { Wax } from "./wax";

export const MATERIAL_PRESETS = [
  "wax", "ink", "ferro", "curtain", "dunes", "plasma", "fire", "scope", "shaft", "chladni",
] as const;
export type MaterialPreset = (typeof MATERIAL_PRESETS)[number];

export const isMaterial = (preset: unknown): preset is MaterialPreset =>
  (MATERIAL_PRESETS as readonly unknown[]).includes(preset);

export interface MaterialKnob {
  label: string;
  /** What the two ends of the slider mean. */
  from: string;
  to: string;
  value: number;
}

interface MaterialLook {
  name: string;
  /** The three colours its button shows. */
  swatch: string[];
}

interface MaterialKind {
  hint: string;
  knobs: MaterialKnob[];
  looks: MaterialLook[];
  /** The look a new layer starts with. */
  look: number;
  create: () => Material;
}

const knob = (label: string, from: string, to: string, value: number): MaterialKnob => ({ label, from, to, value });
const look = (name: string, ...swatch: string[]): MaterialLook => ({ name, swatch });

const BRIGHTNESS = knob("Brightness", "faint", "bright", 0.6);
const PALETTES = GLOWING_LOOKS.map(({ name, stops }) => ({ name, swatch: stops.slice(1, 4) }));

export const MATERIALS: Record<MaterialPreset, MaterialKind> = {
  wax: {
    hint: "Wax warms at the bottom, rises, cools and sinks; drops merge and part.",
    knobs: [
      knob("Heat", "smoulders", "boils", 0.42),
      knob("Viscosity", "oil", "honey", 0.45),
      knob("Drop size", "beads", "boulders", 0.55),
      knob("Amount of wax", "little", "plenty", 0.5),
    ],
    looks: [
      look("Amber", "#2a0806", "#a3200c", "#ffc65a"),
      look("Malachite", "#04191a", "#0b5a45", "#b4dc86"),
      look("Ivory", "#17110d", "#7d5b41", "#f3e0bd"),
    ],
    look: 0,
    create: () => new Wax(),
  },
  ink: {
    hint: "Drops fall into water, sink and curl into smoke.",
    knobs: [
      knob("Drops", "rare", "frequent", 0.4),
      knob("Drop size", "needle", "brush", 0.5),
      knob("Water", "lively", "thick", 0.22),
      knob("Dissolves", "slowly", "at once", 0.3),
    ],
    looks: [
      look("Indigo", "#efeade", "#5a74a6", "#142247"),
      look("Black ink", "#ece6da", "#8d8578", "#1c1814"),
      look("Milk", "#0a1a24", "#5f7078", "#f3e9d8"),
    ],
    look: 0,
    create: () => new Ink(),
  },
  ferro: {
    hint: "A magnet wanders under a magnetic liquid and raises spikes.",
    knobs: [
      knob("Magnet", "weak", "strong", 0.55),
      knob("Spikes", "dense", "large", 0.5),
      knob("Viscosity", "water", "tar", 0.35),
      knob("Amount of fluid", "drop", "puddle", 0.62),
    ],
    looks: [
      look("Cinnabar", "#8d2516", "#120a0a", "#f7cdb4"),
      look("Steel", "#4a5c63", "#0a0d10", "#dfeef2"),
      look("Brass", "#735621", "#0f0c08", "#f7e2ae"),
    ],
    look: 0,
    create: () => new Ferro(),
  },
  curtain: {
    hint: "Folded curtains of light over a shore and its reflection.",
    knobs: [
      knob("Wind", "calm", "storm", 0.35),
      knob("Folds", "ribbon", "curtain", 0.5),
      knob("Ray height", "low", "to the zenith", 0.55),
      knob("Brightness", "faint", "bright", 0.55),
    ],
    looks: [
      look("Green", "#04101a", "#1a8f86", "#b9ffc0"),
      look("Crimson", "#14090c", "#b02a3c", "#ffd390"),
      look("Glacial", "#06111c", "#2a7fae", "#e4fbff"),
    ],
    look: 0,
    create: () => new Curtain(),
  },
  dunes: {
    hint: "Wind carries the grains and the ripples appear by themselves.",
    knobs: [
      knob("Wind", "quiet", "sweeping", 0.3),
      knob("Ripple spacing", "fine", "wide", 0.5),
      knob("Relief", "smooth", "ridges", 0.6),
      knob("Sun", "from above", "from below", 0.3),
    ],
    looks: [
      look("Sand", "#c98f56", "#7a4622", "#f8e0b4"),
      look("Salt", "#d3d8d8", "#8b969d", "#ffffff"),
      look("Volcanic", "#262326", "#0a0a0b", "#a08a7c"),
    ],
    look: 0,
    create: () => new Dunes(),
  },
  plasma: {
    hint: "Glowing cloth whose folds flow into one another.",
    knobs: [
      knob("Heat", "smoulders", "shines", 0.5),
      knob("Speed", "frozen", "flows", 0.4),
      knob("Fold size", "small", "large", 0.5),
      knob("Creases", "smooth", "crumpled", 0.5),
      knob("Veins", "none", "bright", 0.3),
      BRIGHTNESS,
    ],
    looks: PALETTES,
    look: 6,
    create: () => new Plasma(),
  },
  fire: {
    hint: "Flames that rise, tear off and throw sparks.",
    knobs: [
      knob("Heat", "embers", "blaze", 0.5),
      knob("Speed", "smooth", "furious", 0.4),
      knob("Tongues", "small", "large", 0.5),
      knob("Wind", "left", "right", 0.5),
      knob("Sparks", "none", "shower", 0.5),
      BRIGHTNESS,
    ],
    looks: PALETTES,
    look: 4,
    create: () => new Fire(),
  },
  scope: {
    hint: "A beam draws figures on an old oscilloscope tube.",
    knobs: [
      knob("Beam", "thin", "trembling", 0.45),
      knob("Speed", "slow", "fast", 0.4),
      knob("Figure size", "small", "full", 0.6),
      knob("Trail", "fades", "lingers", 0.45),
      knob("Pattern", "simple", "intricate", 0.35),
      BRIGHTNESS,
    ],
    looks: PALETTES,
    look: 1,
    create: () => new Scope(),
  },
  shaft: {
    hint: "Falling down a shaft of plates towards the glow.",
    knobs: [
      knob("Heat", "cold", "reactor", 0.45),
      knob("Speed", "creeping", "falling", 0.35),
      knob("Width", "narrow", "wide", 0.5),
      knob("Twist", "left", "right", 0.65),
      knob("Plates", "few", "many", 0.4),
      BRIGHTNESS,
    ],
    looks: PALETTES,
    look: 4,
    create: () => new Shaft(),
  },
  chladni: {
    hint: "Sand on a ringing plate gathers along the still lines.",
    knobs: [
      knob("Shaking", "quiet", "thunder", 0.45),
      knob("Changes", "rarely", "often", 0.35),
      knob("Figures", "small", "large", 0.55),
      knob("Stickiness", "loose", "sticky", 0.3),
      knob("Amount of sand", "little", "plenty", 0.7),
      BRIGHTNESS,
    ],
    looks: PALETTES,
    look: 3,
    create: () => new Chladni(),
  },
};

export const MATERIAL_DRIVERS = ["none", "cpu_temp", "gpu_temp", "cpu_usage", "gpu_usage"] as const;
export type MaterialDriver = (typeof MATERIAL_DRIVERS)[number];

export interface MaterialConfig {
  /** 0–1 each, in the order of the material's `knobs`. */
  knobs: number[];
  look: number;
  /** The sensor that heats the material up. */
  driver: MaterialDriver;
}

/** What a layer gets when it is switched to this material. */
export const materialDefaults = (preset: MaterialPreset) => ({
  knobs: MATERIALS[preset].knobs.map(({ value }) => value),
  look: MATERIALS[preset].look,
});

export function readMaterialConfig(preset: MaterialPreset, content: Record<string, unknown>): MaterialConfig {
  const kind = MATERIALS[preset];
  const knobs = Array.isArray(content.knobs) ? (content.knobs as unknown[]) : [];
  const held = typeof content.look === "number" && Number.isFinite(content.look) ? Math.round(content.look) : kind.look;
  return {
    knobs: kind.knobs.map(({ value }, i) => {
      const set = knobs[i];
      return typeof set === "number" && Number.isFinite(set) ? clamp(set, 0, 1) : value;
    }),
    look: clamp(held, 0, kind.looks.length - 1),
    driver: MATERIAL_DRIVERS.includes(content.driver as MaterialDriver) ? (content.driver as MaterialDriver) : "none",
  };
}

/** Whether an animation layer needs sensor readings to draw. */
export function materialUsesTelemetry(content: Record<string, unknown>): boolean {
  return isMaterial(content.preset) && readMaterialConfig(content.preset, content).driver !== "none";
}

/** Whether the sensor that drives it is on the graphics card. */
export function materialUsesGpu(content: Record<string, unknown>): boolean {
  return isMaterial(content.preset) && readMaterialConfig(content.preset, content).driver.startsWith("gpu");
}

function sensorDrive(driver: MaterialDriver): number {
  if (driver === "none") return REST;
  const key: MetricKey = driver;
  const value = metricValue(getLatestTelemetry(), key);
  if (value === null) return REST;
  if (key.endsWith("_temp")) return clamp((value - 35) / 55, 0, 1);
  const { min, max } = metricDefinition(key);
  return clamp((value - min) / (max - min), 0, 1);
}

interface MaterialState {
  preset: MaterialPreset;
  material: Material;
  /** Settling steps still to take. */
  warm: number;
  last: number;
  due: number;
  drawn: string;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  image: ImageData;
}

const states = new Map<string, MaterialState>();

/** Whether the material drawn under `key` has yet to settle: until then it is not worth a look. */
export function materialSettling(key: string): boolean {
  return (states.get(key)?.warm ?? 0) > 0;
}

export function forgetMaterial(key: string): void {
  states.delete(key);
}

/** Some materials need a few hundred ms of settling: it is spread over frames, this many ms in each. */
const SETTLING = 10;

function createState(preset: MaterialPreset, timestamp: number): MaterialState {
  const material = MATERIALS[preset].create();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = material.size;
  const ctx = canvas.getContext("2d")!;
  const image = ctx.createImageData(material.size, material.size);
  for (let o = 3; o < image.data.length; o += 4) image.data[o] = 255;
  // Half a tick past the first: on the boundary itself, 30 frames a second would get 0 or 2 ticks by rounding.
  return { preset, material, warm: material.warm, last: timestamp, due: 1.5, drawn: "", canvas, ctx, image };
}

/**
 * Draws a material over a `width × height` box.
 * `sound` is the audio drive, or null when the layer does not listen to sound.
 */
export function drawMaterial(
  ctx: CanvasRenderingContext2D,
  key: string,
  preset: MaterialPreset,
  config: MaterialConfig,
  width: number,
  height: number,
  timestamp: number,
  speed: number,
  sound: number | null,
) {
  const { knobs, look } = config;
  let state = states.get(key);
  if (state?.preset !== preset) {
    state = createState(preset, timestamp);
    states.delete(key);
    if (states.size > 40) states.delete(states.keys().next().value!);
    states.set(key, state);
  }
  const { material } = state;
  const drive = sound ?? sensorDrive(config.driver);
  let moved = false;
  if (state.warm > 0) {
    const until = performance.now() + SETTLING;
    do {
      material.settle(knobs, drive);
      state.warm -= 1;
    } while (state.warm > 0 && performance.now() < until);
    moved = true;
  }
  if (state.warm > 0) {
    state.last = timestamp;
  } else {
    const elapsed = timestamp - state.last;
    state.last = timestamp;
    if (elapsed > 0 && elapsed < 500) state.due += (elapsed / 1000) * 30 * speed;
    const ticks = Math.min(4, Math.floor(state.due));
    state.due -= Math.floor(state.due);
    for (let i = 0; i < ticks; i++) material.step(TICK, knobs, drive);
    moved ||= ticks > 0;
  }
  const shown = `${look}|${knobs}`;
  if (moved || state.drawn !== shown) {
    material.paint(state.image.data, knobs, drive, look);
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
