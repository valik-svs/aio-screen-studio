import { MATERIAL_PRESETS } from "./materials";

export const THEME_DOCUMENT_VERSION = 1 as const;
export const LCD_CANVAS_SIZE = 320 as const;

export type LayerType =
  | "media"
  | "metrics"
  | "text"
  | "mask"
  | "correction"
  | "animation"
  | "capture";

export type AssetKind = "image" | "video" | "animation" | "font" | "mask";
export type FitMode = "contain" | "cover" | "stretch";

export interface Canvas {
  width: typeof LCD_CANVAS_SIZE;
  height: typeof LCD_CANVAS_SIZE;
  background: "transparent";
}

export interface LayerTransform {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  opacity: number;
  fit: FitMode;
}

/** Reserved for the editor stages; an empty v1 document has no layers. */
export interface ThemeLayer {
  id: string;
  type: LayerType;
  name: string;
  visible: boolean;
  locked: boolean;
  transform: LayerTransform;
  content: Record<string, unknown>;
}

export interface ThemeAsset {
  id: string;
  kind: AssetKind;
  /** Relative to the theme directory; never an absolute machine path. */
  path: string;
}

export interface ThemeDocument {
  id: string;
  name: string;
  version: typeof THEME_DOCUMENT_VERSION;
  canvas: Canvas;
  layers: ThemeLayer[];
  assets: ThemeAsset[];
}

export function createEmptyTheme(id: string, name = "Untitled theme"): ThemeDocument {
  const trimmedName = name.trim();
  if (trimmedName.length === 0 || trimmedName.length > 120) {
    throw new Error("Theme name must contain 1–120 characters.");
  }

  return {
    id,
    name: trimmedName,
    version: THEME_DOCUMENT_VERSION,
    canvas: {
      width: LCD_CANVAS_SIZE,
      height: LCD_CANVAS_SIZE,
      background: "transparent",
    },
    layers: [],
    assets: [],
  };
}

/** The first editable content type: a plain text layer with a safe default. */
export function createTextLayer(id: string, index: number): ThemeLayer {
  return {
    id,
    type: "text",
    name: `Text #${index}`,
    visible: true,
    locked: false,
    transform: {
      x: 0,
      y: 0,
      width: LCD_CANVAS_SIZE,
      height: 64,
      rotation: 0,
      opacity: 1,
      fit: "contain",
    },
    content: { text: "Text" },
  };
}

export function nextTextLayerNumber(layers: ThemeLayer[]): number {
  const names = new Set(layers.filter((layer) => layer.type === "text").map((layer) => layer.name));
  let number = 1;
  while (names.has(`Text #${number}`)) number += 1;
  return number;
}

export function createMediaLayer(
  id: string,
  index: number,
  assetId: string,
  assetPath: string,
  kind: AssetKind = "image"
): ThemeLayer {
  return {
    id,
    type: "media",
    name: `Media #${index}`,
    visible: true,
    locked: false,
    transform: {
      x: 0,
      y: 0,
      width: LCD_CANVAS_SIZE,
      height: LCD_CANVAS_SIZE,
      rotation: 0,
      opacity: 1,
      fit: "contain",
    },
    content: {
      assetId,
      assetPath,
      kind,
      loop: true,
      speed: 1,
    },
  };
}

export function nextMediaLayerNumber(layers: ThemeLayer[]): number {
  const names = new Set(layers.filter((layer) => layer.type === "media").map((layer) => layer.name));
  let number = 1;
  while (names.has(`Media #${number}`)) number += 1;
  return number;
}

export type MetricsStyle = "bar" | "circular";

/** A metrics widget bound to one daemon-reported value. */
export function createMetricsLayer(id: string, index: number, metric = "cpu_usage"): ThemeLayer {
  return {
    id,
    type: "metrics",
    name: `Metric #${index}`,
    visible: true,
    locked: false,
    transform: {
      x: 80,
      y: 80,
      width: 160,
      height: 160,
      rotation: 0,
      opacity: 1,
      fit: "contain",
    },
    content: {
      metric,
      style: "circular" as MetricsStyle,
      min: 0,
      max: 100,
      color: "#4da3ff",
      track: "#1d2430",
      thickness: 14,
      showValue: true,
    },
  };
}

export function nextMetricsLayerNumber(layers: ThemeLayer[]): number {
  const names = new Set(layers.filter((layer) => layer.type === "metrics").map((layer) => layer.name));
  let number = 1;
  while (names.has(`Metric #${number}`)) number += 1;
  return number;
}

export interface LayerColorFilter {
  enabled: boolean;
  /** Hex colour the layer is tinted with. */
  color: string;
  /** 0–1 tint strength. */
  amount: number;
}

/**
 * One entry per effect id, so a new effect only adds a renderer and a control.
 * `glitch` is the first one; ids stay in the document even while switched off.
 */
export type LayerEffects = Record<string, { enabled: boolean; amount: number }>;

export const DEFAULT_COLOR_FILTER: LayerColorFilter = { enabled: false, color: "#5b8cff", amount: 0.35 };

export function readColorFilter(content: Record<string, unknown>): LayerColorFilter {
  const raw = content.colorFilter;
  if (!raw || typeof raw !== "object") return DEFAULT_COLOR_FILTER;
  const filter = raw as Record<string, unknown>;
  return {
    enabled: filter.enabled === true,
    color: typeof filter.color === "string" ? filter.color : DEFAULT_COLOR_FILTER.color,
    amount: typeof filter.amount === "number" && Number.isFinite(filter.amount)
      ? Math.max(0, Math.min(1, filter.amount))
      : DEFAULT_COLOR_FILTER.amount,
  };
}

export function readEffect(content: Record<string, unknown>, id: string): { enabled: boolean; amount: number } {
  const effects = content.effects;
  if (!effects || typeof effects !== "object") return { enabled: false, amount: 0.4 };
  const entry = (effects as Record<string, unknown>)[id];
  if (!entry || typeof entry !== "object") return { enabled: false, amount: 0.4 };
  const value = entry as Record<string, unknown>;
  return {
    enabled: value.enabled === true,
    amount: typeof value.amount === "number" && Number.isFinite(value.amount)
      ? Math.max(0, Math.min(1, value.amount))
      : 0.4,
  };
}

export type MaskShape = "circle" | "rectangle" | "triangle" | "polygon" | "star";

/**
 * How a mask image decides what is kept.
 *
 * `alpha` uses the file's transparency. `luminance` treats white as kept and
 * black as hidden, which is what a mask drawn in any image editor looks like —
 * those files are usually fully opaque, so reading their alpha kept everything
 * and the mask appeared to do nothing at all.
 */
export type MaskChannel = "luminance" | "alpha";

/** Which layers a mask or a correction acts on, counted from its own position. */
export type LayerScope = "below-all" | "below-one" | "above-all" | "above-one";

export interface MaskConfig {
  /** No source chosen yet: the editor shows only the first question. */
  source: "shape" | "file" | null;
  shape: MaskShape;
  /** 0–1 corner rounding for the rectangle shape. */
  radius: number;
  /** 0–1 edge softness, drawn as a blur. */
  softness: number;
  /** Corners for the polygon shape, points for the star. */
  points: number;
  /** 0–1 depth of a star's notches. */
  innerRadius: number;
  /** What a mask image is read from. */
  channel: MaskChannel;
  /** Set when the source is a file; relative to the theme directory. */
  assetPath: string;
  assetKind: string;
  scope: LayerScope;
  targetId: string;
  invert: boolean;
}

export interface CorrectionConfig {
  /** 0–2, where 1 leaves the image alone. */
  brightness: number;
  contrast: number;
  saturation: number;
  /** Degrees, -180…180. */
  hue: number;
  scope: LayerScope;
  targetId: string;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function readScope(value: unknown): LayerScope {
  return value === "below-one" || value === "above-all" || value === "above-one" ? value : "below-all";
}

export function readMaskConfig(content: Record<string, unknown>): MaskConfig {
  return {
    source: content.source === "shape" || content.source === "file" ? content.source : null,
    shape:
      content.shape === "rectangle" ||
      content.shape === "triangle" ||
      content.shape === "polygon" ||
      content.shape === "star"
        ? content.shape
        : "circle",
    radius: clamp(content.radius, 0, 1, 0.5),
    softness: clamp(content.softness, 0, 1, 0.15),
    points: Math.round(clamp(content.points, 3, 12, 6)),
    innerRadius: clamp(content.innerRadius, 0.1, 0.9, 0.5),
    channel: content.channel === "alpha" ? "alpha" : "luminance",
    assetPath: typeof content.assetPath === "string" ? content.assetPath : "",
    assetKind: typeof content.assetKind === "string" ? content.assetKind : "mask",
    scope: readScope(content.scope),
    targetId: typeof content.targetId === "string" ? content.targetId : "",
    invert: content.invert === true,
  };
}

export function readCorrectionConfig(content: Record<string, unknown>): CorrectionConfig {
  return {
    brightness: clamp(content.brightness, 0, 2, 1),
    contrast: clamp(content.contrast, 0, 2, 1),
    saturation: clamp(content.saturation, 0, 2, 1),
    hue: clamp(content.hue, -180, 180, 0),
    scope: readScope(content.scope),
    targetId: typeof content.targetId === "string" ? content.targetId : "",
  };
}

export function createMaskLayer(id: string, index: number): ThemeLayer {
  return {
    id,
    type: "mask",
    name: `Mask #${index}`,
    visible: true,
    locked: false,
    transform: {
      x: 40,
      y: 40,
      width: 240,
      height: 240,
      rotation: 0,
      opacity: 1,
      fit: "contain",
    },
    // No source yet: the properties panel asks that first and reveals the rest after.
    content: { source: null, shape: "circle", radius: 0.5, softness: 0.15, scope: "below-all", invert: false },
  };
}

export function createCorrectionLayer(id: string, index: number): ThemeLayer {
  return {
    id,
    type: "correction",
    name: `Correction #${index}`,
    visible: true,
    locked: false,
    transform: {
      x: 0,
      y: 0,
      width: LCD_CANVAS_SIZE,
      height: LCD_CANVAS_SIZE,
      rotation: 0,
      opacity: 1,
      fit: "contain",
    },
    content: { brightness: 1, contrast: 1, saturation: 1, hue: 0, scope: "below-all" },
  };
}

export function nextLayerNumber(layers: ThemeLayer[], type: LayerType, prefix: string): number {
  const names = new Set(layers.filter((layer) => layer.type === type).map((layer) => layer.name));
  let number = 1;
  while (names.has(`${prefix} #${number}`)) number += 1;
  return number;
}

/** Lightweight procedural effects rendered at the LCD's native resolution. */
export const ANIMATION_PRESETS = [
  "matrix", "starfield", "waves", "bars", "orbit", "ripples", "aurora",
  "lava", "harmonograph", "life", "boids", "snow",
  ...MATERIAL_PRESETS,
] as const;
export type AnimationPreset = (typeof ANIMATION_PRESETS)[number];

/**
 * The colours each preset starts with. Switching preset applies them: snow in
 * Matrix green is never what anyone wanted.
 */
export const ANIMATION_PRESET_COLORS: Record<AnimationPreset, { color: string; color2: string }> = {
  matrix: { color: "#57d98a", color2: "#0b3d22" },
  starfield: { color: "#ffffff", color2: "#7aa2ff" },
  waves: { color: "#5ec8ff", color2: "#7b5cff" },
  bars: { color: "#8b7bff", color2: "#ff5ca8" },
  orbit: { color: "#ffd166", color2: "#ef476f" },
  ripples: { color: "#5ec8ff", color2: "#1b3b6f" },
  aurora: { color: "#57d9a3", color2: "#7b5cff" },
  lava: { color: "#ffb03a", color2: "#d6204e" },
  harmonograph: { color: "#ffe08a", color2: "#ff5c7a" },
  life: { color: "#8dff9a", color2: "#1f6b8f" },
  boids: { color: "#ffffff", color2: "#5ec8ff" },
  snow: { color: "#ffffff", color2: "#a9c8ff" },
  // Painted from their own palettes: see `materials/`.
  wax: { color: "#ffc65a", color2: "#a3200c" },
  ink: { color: "#142247", color2: "#efeade" },
  ferro: { color: "#f7cdb4", color2: "#8d2516" },
  curtain: { color: "#b9ffc0", color2: "#1a8f86" },
  dunes: { color: "#f8e0b4", color2: "#c98f56" },
  plasma: { color: "#c14a5a", color2: "#35244f" },
  fire: { color: "#ffa032", color2: "#da3a14" },
  scope: { color: "#86e2c4", color2: "#0a4545" },
  shaft: { color: "#ffa032", color2: "#5e1010" },
  chladni: { color: "#ffd152", color2: "#5c2e08" },
};

export interface AnimationConfig {
  preset: AnimationPreset;
  color: string;
  /** 0–1: how many columns are filled. */
  density: number;
  /** 0.25–4 playback rate. */
  speed: number;
  /** 0.5–2 visual scale, interpreted for each preset. */
  scale: number;
  direction: "forward" | "reverse";
  /** Audio source the effect reacts to, or "none" for a steady animation. */
  audioSource: "none" | "system";
  reaction: "volume" | "spectrum" | "pulse";
  audioSensitivity: number;
  /** Second colour: the far end of the gradient each preset paints with. */
  color2: string;
  /** Two-colour gradient, or every hue in turn. */
  colorMode: "gradient" | "rainbow";
  /** 0–0.97: how long moving things leave a trace behind them. */
  trail: number;
  /** -1–1: sideways push for snow and the flock. */
  wind: number;
  /** 0.25–1: the share of the layer's pixels the lava lamp computes. */
  detail: number;
  /** Smooth the enlarged pixels, or keep them square for a retro look. */
  smooth: boolean;
}

export function readAnimationConfig(content: Record<string, unknown>): AnimationConfig {
  const number = (value: unknown, min: number, max: number, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
  const preset: AnimationPreset = (ANIMATION_PRESETS as readonly unknown[]).includes(content.preset)
    ? (content.preset as AnimationPreset)
    : "matrix";
  return {
    preset,
    color: typeof content.color === "string" ? content.color : "#57d98a",
    density: number(content.density, 0.1, 1, 0.6),
    speed: number(content.speed, 0.25, 4, 1),
    scale: number(content.scale, 0.5, 2, 1),
    direction: content.direction === "reverse" ? "reverse" : "forward",
    audioSource: content.audioSource === "system" ? "system" : "none",
    reaction: content.reaction === "spectrum" || content.reaction === "pulse" ? content.reaction : "volume",
    audioSensitivity: number(content.audioSensitivity, 0.5, 2, 1),
    color2: typeof content.color2 === "string" ? content.color2 : ANIMATION_PRESET_COLORS[preset].color2,
    colorMode: content.colorMode === "rainbow" ? "rainbow" : "gradient",
    trail: number(content.trail, 0, 0.97, 0.8),
    wind: number(content.wind, -1, 1, 0),
    detail: number(content.detail, 0.25, 1, 0.5),
    smooth: content.smooth !== false,
  };
}

export function createAnimationLayer(id: string, index: number): ThemeLayer {
  return {
    id,
    type: "animation",
    name: `Animation #${index}`,
    visible: true,
    locked: false,
    transform: {
      x: 0,
      y: 0,
      width: LCD_CANVAS_SIZE,
      height: LCD_CANVAS_SIZE,
      rotation: 0,
      opacity: 1,
      fit: "contain",
    },
    content: { preset: "matrix", color: "#57d98a", density: 0.6, speed: 1, scale: 1, direction: "forward", audioSource: "none", reaction: "volume", audioSensitivity: 1 },
  };
}

export interface CaptureConfig {
  /** Nothing chosen yet: the panel asks for a source first. */
  source: "monitor" | "window" | null;
  windowId: string;
  windowTitle: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Frames per second pulled from the source. Capture starts slow on purpose. */
  fps: number;
}

export function readCaptureConfig(content: Record<string, unknown>): CaptureConfig {
  const number = (value: unknown, min: number, max: number, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback;
  return {
    source: content.source === "monitor" || content.source === "window" ? content.source : null,
    windowId: typeof content.windowId === "string" ? content.windowId : "",
    windowTitle: typeof content.windowTitle === "string" ? content.windowTitle : "",
    x: number(content.x, -32000, 32000, 0),
    y: number(content.y, -32000, 32000, 0),
    width: number(content.width, 16, 8000, 240),
    height: number(content.height, 16, 8000, 240),
    fps: number(content.fps, 1, 30, 5),
  };
}

export function createCaptureLayer(id: string, index: number): ThemeLayer {
  return {
    id,
    type: "capture",
    name: `Capture #${index}`,
    visible: true,
    locked: false,
    transform: {
      x: 40,
      y: 40,
      width: 240,
      height: 240,
      rotation: 0,
      opacity: 1,
      fit: "cover",
    },
    content: { source: null, windowId: "", windowTitle: "", x: 0, y: 0, width: 240, height: 240, fps: 5 },
  };
}
