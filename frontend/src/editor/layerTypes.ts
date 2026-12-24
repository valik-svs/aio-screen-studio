/**
 * What the editor knows about layer types: their icon and wording, what a mask
 * or a correction reaches, and which layers keep the app window busy.
 */

import { CircleDashed, Gauge, Image as ImageIcon, Monitor, Sparkles, SunDim, Type, type LucideIcon } from "lucide-react";
import {
  readAnimationConfig,
  readCaptureConfig,
  readCorrectionConfig,
  readMaskConfig,
  type AnimationPreset,
  type LayerType,
  type MaskShape,
  type ThemeDocument,
  type ThemeLayer,
} from "../themeDocument";
import { fileExtension } from "../mediaManager";
import { metricDefinition } from "../telemetry";
import { t } from "../i18n";

export const LAYER_TYPES: { type: LayerType; label: string; hint: string; Icon: LucideIcon }[] = [
  { type: "text", label: "Text", hint: "Words, a clock, or a sensor reading", Icon: Type },
  { type: "media", label: "Media", hint: "A picture, a GIF or a video", Icon: ImageIcon },
  { type: "metrics", label: "Metrics", hint: "One reading as a dial, bar or graph", Icon: Gauge },
  { type: "animation", label: "Animation", hint: "A moving pattern, optionally reacting to sound", Icon: Sparkles },
  { type: "capture", label: "Capture", hint: "A window or a region of the screen", Icon: Monitor },
  { type: "mask", label: "Mask", hint: "Cuts layers below into a shape or an image", Icon: CircleDashed },
  { type: "correction", label: "Correction", hint: "Shifts brightness, contrast and colour", Icon: SunDim },
];

export const PRESET_LABELS: Record<AnimationPreset, string> = {
  matrix: "Matrix",
  starfield: "Starfield",
  waves: "Waves",
  bars: "Bars",
  orbit: "Orbit",
  ripples: "Ripples",
  aurora: "Aurora",
  lava: "Flat lava",
  harmonograph: "Harmonograph",
  life: "Game of Life",
  boids: "Flock",
  snow: "Snow",
  wax: "Lava",
  ink: "Ink",
  ferro: "Ferrofluid",
  curtain: "Northern lights",
  dunes: "Dunes",
  plasma: "Silk",
  fire: "Fire",
  scope: "Phosphor",
  shaft: "Shaft",
  chladni: "Sound figures",
};

export type MetricStyle = "circular" | "bar" | "graph" | "oscilloscope";

export const METRIC_STYLES: { style: MetricStyle; label: string }[] = [
  { style: "circular", label: "Circular" },
  { style: "bar", label: "Bar" },
  { style: "graph", label: "Graph" },
  { style: "oscilloscope", label: "Oscilloscope" },
];

export const SHAPE_LABELS: Record<MaskShape, string> = {
  circle: "Circle",
  rectangle: "Rectangle",
  triangle: "Triangle",
  polygon: "Polygon",
  star: "Star",
};

export function layerTypeIcon(type: LayerType): LucideIcon {
  return LAYER_TYPES.find((entry) => entry.type === type)?.Icon ?? Type;
}

export function layerTypeLabel(type: LayerType): string {
  return LAYER_TYPES.find((entry) => entry.type === type)?.label ?? "Text";
}

/** False while a layer still waits for a file, a shape or a part of the screen. */
export function hasSource(layer: ThemeLayer): boolean {
  if (layer.type === "media") return Boolean(layer.content.assetPath);
  if (layer.type === "mask") return Boolean(readMaskConfig(layer.content).source);
  if (layer.type === "capture") return Boolean(readCaptureConfig(layer.content).source);
  return true;
}

/** The layers a mask or a correction changes, bottom to top; empty for anything else. */
export function layerTargets(theme: ThemeDocument, layer: ThemeLayer): ThemeLayer[] {
  if (layer.type !== "mask" && layer.type !== "correction") return [];
  if (!hasSource(layer)) return [];
  const { scope, targetId } = layer.type === "mask" ? readMaskConfig(layer.content) : readCorrectionConfig(layer.content);
  const reachable = scopeCandidates(theme, layer, scope.startsWith("below") ? "below" : "above");
  return scope.endsWith("-all") ? reachable : reachable.filter((item) => item.id === targetId);
}

/** Layers on one side of a mask or correction that it could act on, bottom to top. */
export function scopeCandidates(theme: ThemeDocument, layer: ThemeLayer, side: "below" | "above"): ThemeLayer[] {
  const index = theme.layers.findIndex((item) => item.id === layer.id);
  if (index < 0) return [];
  return (side === "below" ? theme.layers.slice(0, index) : theme.layers.slice(index + 1)).filter(
    (item) => item.type !== "mask" && item.type !== "correction",
  );
}

/**
 * Layers the background process can never draw, so the window has to stay loaded.
 * The same rule as `unsupported_reason` in daemon/src/render/theme.rs. A video
 * is not here: the background process plays it unless Windows cannot read the
 * file, which shows only when the theme is applied.
 */
export function layersNeedingWindow(theme: ThemeDocument): ThemeLayer[] {
  return theme.layers.filter((layer) => layer.visible && layer.type === "capture");
}

/**
 * Visible layers that play a video, as a picture or as a mask.
 * The same rule as `video_asset` in daemon/src/render/theme.rs.
 */
export function videoLayers(theme: ThemeDocument): ThemeLayer[] {
  return theme.layers.filter((layer) => {
    if (!layer.visible) return false;
    const { content } = layer;
    if (layer.type !== "media" && !(layer.type === "mask" && content.source === "file")) return false;
    const path = String(content.assetPath ?? "");
    const kind = layer.type === "media" ? content.kind : content.assetKind;
    return path !== "" && (kind === "video" || /\.(mp4|webm|mov|m4v|mkv|avi|ogv)$/i.test(path));
  });
}

function targetsSummary(theme: ThemeDocument, layer: ThemeLayer): string {
  const targets = layerTargets(theme, layer);
  if (targets.length === 0) return t("acts on nothing");
  return targets.length === 1 ? `→ ${targets[0].name}` : `→ ${t("layers")}: ${targets.length}`;
}

/** The second line of a row in the layer list: what is inside the layer. */
export function layerSummary(theme: ThemeDocument, layer: ThemeLayer): string {
  const content = layer.content;
  switch (layer.type) {
    case "text":
      return String(content.text ?? "").replace(/\s+/g, " ") || "—";
    case "media":
      return content.assetPath ? fileExtension(String(content.assetPath)).toUpperCase() : t("No file chosen");
    case "metrics": {
      const style = METRIC_STYLES.find((entry) => entry.style === (content.style ?? "circular"));
      return `${t(metricDefinition(String(content.metric)).label)} · ${t(style?.label ?? "Circular")}`;
    }
    case "animation": {
      const config = readAnimationConfig(content);
      return t(PRESET_LABELS[config.preset]) + (config.audioSource === "system" ? ` · ${t("follows the sound")}` : "");
    }
    case "capture": {
      const capture = readCaptureConfig(content);
      if (!capture.source) return t("Nothing selected yet");
      if (capture.source === "monitor") return `${t("Screen region")} ${capture.width}×${capture.height}`;
      return capture.windowTitle || t("Choose a window…");
    }
    case "mask": {
      const mask = readMaskConfig(content);
      if (!mask.source) return t("Nothing chosen yet");
      const what = mask.source === "file" ? fileExtension(mask.assetPath).toUpperCase() : t(SHAPE_LABELS[mask.shape]);
      return `${what} ${targetsSummary(theme, layer)}`;
    }
    case "correction": {
      const c = readCorrectionConfig(content);
      const neutral = c.brightness === 1 && c.contrast === 1 && c.saturation === 1 && c.hue === 0;
      return neutral ? t("nothing changed yet") : targetsSummary(theme, layer);
    }
  }
}

/** What a layer still needs before it does anything, or null when it is ready. */
export function unfinishedReason(theme: ThemeDocument, layer: ThemeLayer): string | null {
  if (layer.type === "media" && !hasSource(layer)) return t("No file chosen");
  if (layer.type === "capture") {
    const capture = readCaptureConfig(layer.content);
    if (!capture.source) return t("Nothing selected yet");
    if (capture.source === "window" && !capture.windowId) return t("Choose a window…");
  }
  if (layer.type === "mask" && !hasSource(layer)) return t("Nothing chosen yet");
  if ((layer.type === "mask" || layer.type === "correction") && layerTargets(theme, layer).length === 0) {
    return t("acts on nothing");
  }
  return null;
}

/**
 * Which piece of a bracket a row draws, for the line that joins a mask or a
 * correction to its targets. The list runs top-down, the document bottom-up.
 * `joint` marks the rows the bracket is about, not the ones it passes by.
 */
export function bracketPart(layers: ThemeLayer[], sourceId: string, rowId: string, targetIds: string[]): string | undefined {
  const indexOf = (id: string) => layers.findIndex((layer) => layer.id === id);
  const joined = [...targetIds, sourceId];
  const indexes = joined.map(indexOf);
  const row = indexOf(rowId);
  const top = Math.max(...indexes);
  const bottom = Math.min(...indexes);
  if (row > top || row < bottom) return undefined;
  if (!joined.includes(rowId)) return "middle";
  return `${row === top ? "top" : row === bottom ? "bottom" : "middle"} joint`;
}
