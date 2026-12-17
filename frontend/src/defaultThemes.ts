import { LCD_CANVAS_SIZE, type ThemeDocument, type ThemeLayer } from "./themeDocument";

/**
 * The starter themes a fresh install begins with.
 *
 * Every one of them is built from layers the app can draw on its own. The two
 * starters in the product brief that need a user's own video or picture are not
 * here: shipping a theme that points at a file nobody has would only show an
 * empty layer. "Shape in motion" stands in for that pattern — swap its
 * animation for your own media and the mask keeps working.
 */
export interface DefaultTheme {
  name: string;
  description: string;
  layers: Omit<ThemeLayer, "id">[];
}

const full = { x: 0, y: 0, width: LCD_CANVAS_SIZE, height: LCD_CANVAS_SIZE, rotation: 0, opacity: 1, fit: "cover" as const };

export const DEFAULT_THEMES: DefaultTheme[] = [
  {
    name: "Shape in motion",
    description: "An animation showing through a soft circular mask.",
    layers: [
      {
        type: "animation",
        name: "Matrix",
        visible: true,
        locked: false,
        transform: { ...full },
        content: { preset: "matrix", color: "#57d98a", density: 0.7, speed: 1, audioSource: "none", reaction: "volume" },
      },
      {
        type: "mask",
        name: "Circle",
        visible: true,
        locked: false,
        transform: { x: 30, y: 30, width: 260, height: 260, rotation: 0, opacity: 1, fit: "contain" },
        content: { source: "shape", shape: "circle", radius: 0.5, softness: 0.25, scope: "below-all", invert: false },
      },
    ],
  },
  {
    name: "System pulse",
    description: "CPU and GPU load side by side, with the numbers spelled out.",
    layers: [
      {
        type: "metrics",
        name: "CPU ring",
        visible: true,
        locked: false,
        transform: { x: 40, y: 26, width: 240, height: 240, rotation: 0, opacity: 1, fit: "contain" },
        content: {
          metric: "cpu_usage",
          style: "circular",
          min: 0,
          max: 100,
          color: "#5b8cff",
          track: "#1d2430",
          thickness: 18,
          showValue: true,
        },
      },
      {
        type: "metrics",
        name: "GPU bar",
        visible: true,
        locked: false,
        transform: { x: 30, y: 272, width: 260, height: 26, rotation: 0, opacity: 1, fit: "contain" },
        content: {
          metric: "gpu_usage",
          style: "bar",
          min: 0,
          max: 100,
          color: "#46c08a",
          track: "#1d2430",
          thickness: 13,
          showValue: true,
        },
      },
      {
        type: "text",
        name: "Label",
        visible: true,
        locked: false,
        transform: { x: 0, y: 2, width: LCD_CANVAS_SIZE, height: 26, rotation: 0, opacity: 1, fit: "contain" },
        content: { text: "CPU {CPU} · GPU {GPU}", fontSize: 16, fontFamily: "Segoe UI, sans-serif", color: "#8a94a6", align: "center" },
      },
    ],
  },
  {
    name: "Live effects",
    description: "Matrix rain across the whole display, tinted green.",
    layers: [
      {
        type: "animation",
        name: "Matrix",
        visible: true,
        locked: false,
        transform: { ...full },
        content: { preset: "matrix", color: "#57d98a", density: 0.85, speed: 1.2, audioSource: "none", reaction: "volume" },
      },
    ],
  },
  {
    name: "Screen mirror",
    description: "The centre of the screen, 240 × 240, mirrored on the LCD.",
    layers: [
      {
        type: "capture",
        name: "Screen centre",
        visible: true,
        locked: false,
        transform: { x: 40, y: 40, width: 240, height: 240, rotation: 0, opacity: 1, fit: "cover" },
        content: { source: "monitor", windowId: "", windowTitle: "", x: 840, y: 420, width: 240, height: 240, fps: 5 },
      },
    ],
  },
  {
    name: "Clock and load",
    description: "The time in large type, with the current load underneath.",
    layers: [
      {
        type: "text",
        name: "Time",
        visible: true,
        locked: false,
        transform: { x: 0, y: 96, width: LCD_CANVAS_SIZE, height: 90, rotation: 0, opacity: 1, fit: "contain" },
        content: { text: "{HH:MM}", fontSize: 76, fontFamily: "Segoe UI, sans-serif", color: "#ffffff", align: "center", bold: true },
      },
      {
        type: "text",
        name: "Date",
        visible: true,
        locked: false,
        transform: { x: 0, y: 182, width: LCD_CANVAS_SIZE, height: 34, rotation: 0, opacity: 1, fit: "contain" },
        content: { text: "{DAY} · {DD.MM}", fontSize: 20, fontFamily: "Segoe UI, sans-serif", color: "#8a94a6", align: "center" },
      },
      {
        type: "text",
        name: "Load",
        visible: true,
        locked: false,
        transform: { x: 0, y: 232, width: LCD_CANVAS_SIZE, height: 30, rotation: 0, opacity: 1, fit: "contain" },
        content: { text: "CPU {CPU} · GPU {GPU_TEMP}", fontSize: 18, fontFamily: "Segoe UI, sans-serif", color: "#5b8cff", align: "center" },
      },
    ],
  },
];

/** Fills in the ids a saved document needs; every call makes fresh ones. */
export function materialise(theme: DefaultTheme, id: string): ThemeDocument {
  return {
    id,
    name: theme.name,
    version: 1,
    canvas: { width: LCD_CANVAS_SIZE, height: LCD_CANVAS_SIZE, background: "transparent" },
    layers: theme.layers.map((layer) => ({ ...layer, id: crypto.randomUUID() })),
    assets: [],
  };
}

/** Compares a saved theme with its starter, ignoring ids that are always fresh. */
export function matchesDefault(document: ThemeDocument, theme: DefaultTheme): boolean {
  if (document.layers.length !== theme.layers.length) return false;
  return document.layers.every((layer, index) => {
    const original = theme.layers[index];
    return (
      layer.type === original.type &&
      layer.name === original.name &&
      layer.visible === original.visible &&
      layer.locked === original.locked &&
      JSON.stringify(layer.transform) === JSON.stringify(original.transform) &&
      JSON.stringify(layer.content) === JSON.stringify(original.content)
    );
  });
}
