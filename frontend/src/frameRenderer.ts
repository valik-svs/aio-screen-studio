import {
  readAnimationConfig,
  readColorFilter,
  readCorrectionConfig,
  readEffect,
  readMaskConfig,
  type CorrectionConfig,
  type FitMode,
  type LayerScope,
  type MaskConfig,
  type ThemeDocument,
  type ThemeLayer,
} from "./themeDocument";
import { resolveDynamicText } from "./textVariables";
import { hasTextEffects, readTextEffects } from "./textEffects";
import { userFontsReady } from "./fonts";
import { isPlayable, isVideo, peekMediaDrawable, preloadMedia } from "./mediaManager";
import { luminanceMask } from "./maskConversions";
import { audioBands, audioLevel, audioSourceActive } from "./audioLevel";
import { bakeLayer, endBakingFrame, primeBakedLayers, takeBakedLayer } from "./layerBaking";
import { captureFrame } from "./captureManager";
import { layerTime } from "./playbackClock";
import { drawMaterial, forgetMaterial, isMaterial, readMaterialConfig } from "./materials";
import { drawProceduralEffect, forgetEffect } from "./proceduralEffects";
import {
  getLatestTelemetry,
  metricDefinition,
  metricHistory,
  metricValue,
  type MetricKey,
  type TelemetrySnapshot,
} from "./telemetry";

const CANVAS_SIZE = 320;

let offscreenCanvas: HTMLCanvasElement | null = null;
let offscreenCtx: CanvasRenderingContext2D | null = null;

function getContext(): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  if (!offscreenCanvas || !offscreenCtx) {
    offscreenCanvas = document.createElement("canvas");
    offscreenCanvas.width = CANVAS_SIZE;
    offscreenCanvas.height = CANVAS_SIZE;
    offscreenCtx = offscreenCanvas.getContext("2d", { willReadFrequently: true })!;
  }
  return { canvas: offscreenCanvas, ctx: offscreenCtx };
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  const rawLines = text.split("\n");

  for (const rawLine of rawLines) {
    if (rawLine === "") {
      lines.push("");
      continue;
    }
    const words = rawLine.split(" ");
    let currentLine = "";

    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      const testLine = currentLine ? `${currentLine} ${word}` : word;
      const metrics = ctx.measureText(testLine);
      if (metrics.width > maxWidth && currentLine) {
        lines.push(currentLine);
        currentLine = word;
      } else {
        currentLine = testLine;
      }
    }
    if (currentLine) {
      lines.push(currentLine);
    }
  }

  return lines.length > 0 ? lines : [""];
}

function drawTextLayer(
  ctx: CanvasRenderingContext2D,
  layer: ThemeLayer,
  snapshot: TelemetrySnapshot | null
) {
  const rawText = typeof layer.content.text === "string" ? layer.content.text : "";
  if (!rawText) return;
  const text = resolveDynamicText(rawText, new Date(), snapshot);
  const width = layer.transform.width;
  const height = layer.transform.height;
  const effects = readTextEffects(layer.content);

  if (!hasTextEffects(effects)) {
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.clip();
    const block = layoutText(ctx, layer, text);
    paintText(ctx, block, null);
    return;
  }

  // With effects the layer is drawn on a canvas of its own, in its own
  // coordinates, and placed once. The shadow then turns with the layer, as it
  // does in the daemon, and a half-transparent layer fades as one picture.
  const m = ctx.getTransform();
  const scale = Math.max(0.01, Math.hypot(m.a, m.b));
  const pw = Math.max(1, Math.ceil(width * scale));
  const ph = Math.max(1, Math.ceil(height * scale));
  const layerCanvas = textCanvas(0, pw, ph);
  const lc = layerCanvas.getContext("2d")!;
  lc.setTransform(scale, 0, 0, scale, 0, 0);
  const block = layoutText(lc, layer, text);
  const stroke = effects.stroke.enabled && effects.stroke.width > 0 ? effects.stroke : null;

  if (effects.background.enabled && block.ink) {
    const grow = (stroke?.width ?? 0) + effects.background.padding;
    const { left, top, right, bottom } = block.ink;
    lc.fillStyle = effects.background.color;
    roundedRect(lc, left - grow, top - grow, right - left + grow * 2, bottom - top + grow * 2, effects.background.radius);
    lc.fill();
  }

  if (effects.shadow.enabled) {
    // The shadow belongs to the letters, outline included, never the plate.
    const glyphs = textCanvas(1, pw, ph);
    const gc = glyphs.getContext("2d")!;
    gc.setTransform(scale, 0, 0, scale, 0, 0);
    paintText(gc, layoutText(gc, layer, text), stroke);
    lc.save();
    lc.setTransform(1, 0, 0, 1, 0, 0);
    lc.shadowColor = effects.shadow.color;
    lc.shadowBlur = effects.shadow.blur * scale;
    lc.shadowOffsetX = effects.shadow.offsetX * scale;
    lc.shadowOffsetY = effects.shadow.offsetY * scale;
    lc.drawImage(glyphs, 0, 0);
    lc.restore();
  } else {
    paintText(lc, block, stroke);
  }

  ctx.drawImage(layerCanvas, 0, 0, pw, ph, 0, 0, pw / scale, ph / scale);
}

interface TextBlock {
  lines: { text: string; x: number; y: number }[];
  /** Union of the letters' own outlines, in layer coordinates. */
  ink: { left: number; top: number; right: number; bottom: number } | null;
  color: string;
}

/** Sets the font on `ctx` and places the wrapped lines in the layer box. */
function layoutText(ctx: CanvasRenderingContext2D, layer: ThemeLayer, text: string): TextBlock {
  const width = layer.transform.width;
  const height = layer.transform.height;
  const fontSize = typeof layer.content.fontSize === "number" ? layer.content.fontSize : 22;
  const fontFamily = typeof layer.content.fontFamily === "string" ? layer.content.fontFamily : "Segoe UI, sans-serif";
  const fontWeight = layer.content.bold ? "bold " : "";
  const fontStyle = layer.content.italic ? "italic " : "";
  const color = typeof layer.content.color === "string" ? layer.content.color : "#ffffff";
  const align = (typeof layer.content.align === "string" ? layer.content.align : "center") as CanvasTextAlign;

  ctx.font = `${fontStyle}${fontWeight}${fontSize}px ${fontFamily}`;
  ctx.textAlign = align;
  ctx.textBaseline = "middle";

  const padding = 6;
  const usableWidth = Math.max(1, width - padding * 2);
  const wrapped = wrapText(ctx, text, usableWidth);
  const lineHeight = fontSize * 1.25;
  const totalTextHeight = wrapped.length * lineHeight;
  // One line sits in the middle even when it is taller than the box, so a
  // large clock is cut at its edges instead of disappearing. Several lines
  // that do not fit start at the top, as before. Same rule in the daemon.
  const startY = wrapped.length === 1
    ? height / 2
    : Math.max(padding + lineHeight / 2, (height - totalTextHeight) / 2 + lineHeight / 2);
  const x = align === "center" ? width / 2 : align === "right" ? width - padding : padding;

  const lines: TextBlock["lines"] = [];
  let ink: TextBlock["ink"] = null;
  wrapped.forEach((line, index) => {
    const y = startY + index * lineHeight;
    // A line that starts inside the box is drawn, and the box cuts it.
    if (y - lineHeight / 2 >= height) return;
    lines.push({ text: line, x, y });
    if (!line.trim()) return;
    const m = ctx.measureText(line);
    const box = {
      left: x - m.actualBoundingBoxLeft,
      right: x + m.actualBoundingBoxRight,
      top: y - m.actualBoundingBoxAscent,
      bottom: y + m.actualBoundingBoxDescent,
    };
    ink = ink
      ? {
          left: Math.min(ink.left, box.left),
          right: Math.max(ink.right, box.right),
          top: Math.min(ink.top, box.top),
          bottom: Math.max(ink.bottom, box.bottom),
        }
      : box;
  });
  return { lines, ink, color };
}

/** Outline first, under the fill, so the letters keep their own width. */
function paintText(ctx: CanvasRenderingContext2D, block: TextBlock, stroke: { color: string; width: number } | null) {
  if (stroke) {
    ctx.save();
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.width * 2;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    for (const line of block.lines) ctx.strokeText(line.text, line.x, line.y);
    ctx.restore();
  }
  ctx.fillStyle = block.color;
  for (const line of block.lines) ctx.fillText(line.text, line.x, line.y);
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, radius: number) {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

const textCanvases: HTMLCanvasElement[] = [];

/** A cleared canvas of the given size for the text effects, reused between frames. */
function textCanvas(index: number, width: number, height: number): HTMLCanvasElement {
  let canvas = textCanvases[index];
  if (!canvas) {
    canvas = document.createElement("canvas");
    textCanvases[index] = canvas;
  }
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  } else {
    const c = canvas.getContext("2d")!;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, width, height);
  }
  return canvas;
}

function drawableSize(drawable: CanvasImageSource): { width: number; height: number } | null {
  if (drawable instanceof HTMLImageElement) {
    return { width: drawable.naturalWidth, height: drawable.naturalHeight };
  }
  if (drawable instanceof HTMLCanvasElement) {
    return { width: drawable.width, height: drawable.height };
  }
  if (drawable instanceof HTMLVideoElement) {
    // Not width/height, which are the element's layout box and are zero here:
    // the frame's own size is videoWidth/videoHeight.
    return { width: drawable.videoWidth, height: drawable.videoHeight };
  }
  return null;
}

/**
 * Places a source of `sourceWidth × sourceHeight` inside the layer box using its fit mode.
 * `contain` keeps the whole source visible, `cover` fills the box and crops the overflow,
 * `stretch` ignores the source aspect ratio.
 */
export function fitRect(
  sourceWidth: number,
  sourceHeight: number,
  boxWidth: number,
  boxHeight: number,
  fit: FitMode
): { x: number; y: number; width: number; height: number } {
  if (sourceWidth <= 0 || sourceHeight <= 0 || fit === "stretch") {
    return { x: 0, y: 0, width: boxWidth, height: boxHeight };
  }
  const scaleX = boxWidth / sourceWidth;
  const scaleY = boxHeight / sourceHeight;
  const scale = fit === "cover" ? Math.max(scaleX, scaleY) : Math.min(scaleX, scaleY);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  return { x: (boxWidth - width) / 2, y: (boxHeight - height) / 2, width, height };
}

let scratchCanvas: HTMLCanvasElement | null = null;
let glitchCanvas: HTMLCanvasElement | null = null;
let filterCanvas: HTMLCanvasElement | null = null;

function scratch(which: "layer" | "glitch" | "filter", width: number, height: number) {
  const existing = which === "layer" ? scratchCanvas : which === "glitch" ? glitchCanvas : filterCanvas;
  const canvas = existing ?? document.createElement("canvas");
  if (which === "layer") scratchCanvas = canvas;
  else if (which === "glitch") glitchCanvas = canvas;
  else filterCanvas = canvas;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, width, height);
  return { canvas, ctx };
}

/** Deterministic pseudo-random in [0, 1): the same frame always glitches the same way. */
function noise(seed: number): number {
  const value = Math.sin(seed * 12.9898) * 43758.5453;
  return value - Math.floor(value);
}

/**
 * Horizontal slice displacement with a slight red/cyan split — the classic
 * glitch look, cheap enough to run per frame on a 320 × 320 surface.
 */
function applyGlitch(
  target: CanvasRenderingContext2D,
  width: number,
  height: number,
  amount: number,
  timestamp: number
) {
  const source = scratch("glitch", width, height);
  source.ctx.drawImage(target.canvas, 0, 0);

  const step = Math.max(150, 600 - amount * 450);
  const tick = Math.floor(timestamp / step);
  const slices = 3 + Math.round(amount * 7);
  const maxShift = Math.max(1, width * 0.18 * amount);

  target.clearRect(0, 0, width, height);
  target.drawImage(source.canvas, 0, 0);

  for (let index = 0; index < slices; index++) {
    const seed = tick * 31 + index * 7;
    const sliceHeight = Math.max(2, Math.round((noise(seed) * 0.12 + 0.03) * height));
    const y = Math.round(noise(seed + 1) * Math.max(1, height - sliceHeight));
    const shift = Math.round((noise(seed + 2) * 2 - 1) * maxShift);
    if (shift === 0) continue;

    target.clearRect(0, y, width, sliceHeight);
    target.drawImage(source.canvas, 0, y, width, sliceHeight, shift, y, width, sliceHeight);

    // A thin colour fringe on the displaced slice, strength following the amount.
    target.save();
    target.globalCompositeOperation = "source-atop";
    target.globalAlpha = 0.12 + amount * 0.25;
    target.fillStyle = index % 2 === 0 ? "#ff3b5c" : "#31e0ff";
    target.fillRect(shift, y, width, sliceHeight);
    target.restore();
  }
}

/**
 * Draws one media layer in layer-local coordinates: fit, playback frame and
 * effects. Shared with the editor preview so both show the same thing.
 */
export /**
 * A colour filter, not a colour sheet: the layer is reduced to its brightness
 * and re-coloured, so dark pixels stay dark and highlights stay bright. The
 * amount mixes the result back over the original.
 */
function applyColorFilter(
  surface: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D },
  width: number,
  height: number,
  color: string,
  amount: number
) {
  const tinted = scratch("filter", width, height);

  // Brightness only…
  tinted.ctx.save();
  tinted.ctx.filter = "grayscale(1)";
  tinted.ctx.drawImage(surface.canvas, 0, 0);
  tinted.ctx.restore();

  // …multiplied by the colour, so it darkens rather than covers…
  tinted.ctx.save();
  tinted.ctx.globalCompositeOperation = "multiply";
  tinted.ctx.fillStyle = color;
  tinted.ctx.fillRect(0, 0, width, height);
  tinted.ctx.restore();

  // …and clipped back to the pixels the layer actually drew.
  tinted.ctx.save();
  tinted.ctx.globalCompositeOperation = "destination-in";
  tinted.ctx.drawImage(surface.canvas, 0, 0);
  tinted.ctx.restore();

  surface.ctx.save();
  surface.ctx.globalAlpha = amount;
  surface.ctx.drawImage(tinted.canvas, 0, 0);
  surface.ctx.restore();
}

/**
 * One moment of a theme, drawn beside the live ones without disturbing them: it
 * has its own layer clock, animation state and readings, and plays no video.
 */
export interface StillMoment {
  /** Where every layer stands, in milliseconds of its own clock. */
  time: number;
  /** Prefix that keeps the state of its animations apart from the live ones. */
  key: string;
  level: number;
  /** One picture of each video, by asset path. */
  videos: ReadonlyMap<string, CanvasImageSource>;
  /** Readings for the graphs, oldest first. */
  history: (metric: MetricKey) => number[];
}

/** `still` takes a video's picture from the moment instead of its player. */
function mediaDrawable(
  themeId: string,
  assetPath: string,
  kind: string,
  layer: ThemeLayer,
  timestamp: number,
  still: StillMoment | undefined
): CanvasImageSource | null {
  if (still && isVideo(assetPath, kind)) return still.videos.get(assetPath) ?? null;
  const speed = typeof layer.content.speed === "number" ? layer.content.speed : 1;
  return peekMediaDrawable(themeId, assetPath, kind, layer.id, timestamp, speed, layer.content.loop !== false);
}

function drawMediaLayer(
  ctx: CanvasRenderingContext2D,
  themeId: string,
  layer: ThemeLayer,
  timestamp: number,
  still?: StillMoment
) {
  const assetPath = typeof layer.content.assetPath === "string" ? layer.content.assetPath : "";
  if (!assetPath) return;
  const kind = typeof layer.content.kind === "string" ? layer.content.kind : "image";
  const drawable = mediaDrawable(themeId, assetPath, kind, layer, timestamp, still);
  if (!drawable) return;

  const size = drawableSize(drawable);
  if (!size) return;

  const { width, height } = layer.transform;
  const target = fitRect(size.width, size.height, width, height, layer.transform.fit);

  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();

  const filter = readColorFilter(layer.content);
  const glitch = readEffect(layer.content, "glitch");
  if (!filter.enabled && !glitch.enabled) {
    ctx.drawImage(drawable, target.x, target.y, target.width, target.height);
    return;
  }

  // Effects need their own surface: they read back and displace drawn pixels.
  const surfaceWidth = Math.max(1, Math.round(width));
  const surfaceHeight = Math.max(1, Math.round(height));
  const layerSurface = scratch("layer", surfaceWidth, surfaceHeight);
  layerSurface.ctx.drawImage(drawable, target.x, target.y, target.width, target.height);

  if (glitch.enabled) {
    applyGlitch(layerSurface.ctx, surfaceWidth, surfaceHeight, glitch.amount, timestamp);
  }

  if (filter.enabled && filter.amount > 0) {
    applyColorFilter(layerSurface, surfaceWidth, surfaceHeight, filter.color, filter.amount);
  }

  ctx.drawImage(layerSurface.canvas, 0, 0, surfaceWidth, surfaceHeight, 0, 0, width, height);
}

function metricsContent(layer: ThemeLayer) {
  const metric = (typeof layer.content.metric === "string" ? layer.content.metric : "cpu_usage") as MetricKey;
  const definition = metricDefinition(metric);
  const number = (key: string, fallback: number) =>
    typeof layer.content[key] === "number" && Number.isFinite(layer.content[key] as number)
      ? (layer.content[key] as number)
      : fallback;
  return {
    metric,
    definition,
    style: layer.content.style === "bar" || layer.content.style === "graph" || layer.content.style === "oscilloscope"
      ? layer.content.style
      : "circular",
    min: number("min", definition.min),
    max: number("max", definition.max),
    color: typeof layer.content.color === "string" ? layer.content.color : "#4da3ff",
    track: typeof layer.content.track === "string" ? layer.content.track : "#1d2430",
    thickness: Math.max(1, number("thickness", 14)),
    showValue: layer.content.showValue !== false,
    decimals: Math.max(0, Math.min(2, Math.round(number("decimals", 0)))),
    showUnit: layer.content.showUnit !== false,
    // 0 means "work it out from the widget", which is what it always did.
    valueSize: Math.max(0, Math.min(72, number("valueSize", 0))),
    historySeconds: Math.max(10, Math.min(120, Math.round(number("historySeconds", 60)))),
  };
}

/** Missing telemetry keeps the chosen indicator's silhouette, without inventing a reading. */
function drawNoData(ctx: CanvasRenderingContext2D, width: number, height: number, config: ReturnType<typeof metricsContent>) {
  ctx.strokeStyle = config.track;
  if (config.style === "circular") {
    ctx.lineWidth = config.thickness;
    ctx.beginPath();
    ctx.arc(width / 2, height / 2, Math.max(1, Math.min(width, height) / 2 - config.thickness / 2), 0, Math.PI * 2);
    ctx.stroke();
  } else if (config.style === "bar") {
    const barHeight = Math.min(height, config.thickness * 2);
    ctx.fillStyle = config.track;
    ctx.fillRect(0, (height - barHeight) / 2, width, barHeight);
  } else {
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, Math.max(1, width - 1), Math.max(1, height - 1));
  }
  ctx.fillStyle = "#8a93a3";
  ctx.font = `${Math.max(9, Math.min(14, Math.floor(Math.min(width, height) / 6)))}px Segoe UI, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("No data", width / 2, height / 2);
}

/**
 * Draws one metrics widget inside the layer box. Shared by the LCD frame renderer
 * and the editor preview, so both always show the same geometry.
 */
export function drawMetricsLayer(
  ctx: CanvasRenderingContext2D,
  layer: ThemeLayer,
  snapshot: TelemetrySnapshot | null,
  history: (metric: MetricKey) => (number | null)[] = metricHistory
) {
  const { width, height } = layer.transform;
  const config = metricsContent(layer);
  const value = metricValue(snapshot, config.metric);

  if (value === null) {
    drawNoData(ctx, width, height, config);
    return;
  }

  const span = config.max - config.min;
  const ratio = span > 0 ? Math.max(0, Math.min(1, (value - config.min) / span)) : 0;
  const valueText = `${value.toFixed(config.decimals)}${config.showUnit ? config.definition.unit : ""}`;
  /** The chosen size, or the one the widget works out for itself. */
  const valueFont = (automatic: number) => (config.valueSize > 0 ? config.valueSize : automatic);

  if (config.style === "graph" || config.style === "oscilloscope") {
    const samples = history(config.metric).filter((sample): sample is number => sample !== null);
    const points = samples.slice(-Math.max(8, Math.min(Math.round(width), config.historySeconds)));

    ctx.strokeStyle = config.track;
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, Math.max(1, width - 1), Math.max(1, height - 1));

    if (points.length < 2) {
      // One sample says nothing about a trend: stay quiet rather than draw a dot.
      ctx.fillStyle = "#8a93a3";
      ctx.font = `${Math.max(9, Math.min(13, Math.floor(Math.min(width, height) / 6)))}px Segoe UI, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("Collecting…", width / 2, height / 2);
      return;
    }

    const stepX = width / (points.length - 1);
    const toY = (sample: number) => {
      const normalised = span > 0 ? (sample - config.min) / span : 0;
      return height - Math.max(0, Math.min(1, normalised)) * height;
    };

    if (config.style === "graph") {
      ctx.beginPath();
      ctx.moveTo(0, height);
      points.forEach((sample, index) => ctx.lineTo(index * stepX, toY(sample)));
      ctx.lineTo(width, height);
      ctx.closePath();
      ctx.globalAlpha = 0.28;
      ctx.fillStyle = config.color;
      ctx.fill();
      ctx.globalAlpha = 1;
    } else {
      // The scope shows variation around its own recent baseline, not the
      // absolute reading. A steady sensor therefore sits at the centre.
      ctx.strokeStyle = config.track;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, height / 2);
      ctx.lineTo(width, height / 2);
      ctx.stroke();
    }

    const baseline = points.reduce((sum, sample) => sum + sample, 0) / points.length;
    const amplitude = Math.max(1, span * 0.08);
    ctx.beginPath();
    points.forEach((sample, index) => {
      const x = index * stepX;
      const y = config.style === "graph"
        ? toY(sample)
        : height / 2 - Math.max(-1, Math.min(1, (sample - baseline) / amplitude)) * height * 0.38;
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = config.color;
    ctx.lineWidth = Math.max(1, Math.min(config.thickness, Math.max(1, height / 6)));
    ctx.lineJoin = "round";
    ctx.stroke();

    if (config.showValue) {
      ctx.fillStyle = "#ffffff";
      ctx.font = `${valueFont(Math.max(10, Math.min(20, Math.floor(height / 4))))}px Segoe UI, sans-serif`;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(valueText, 6, 5);
    }
    return;
  }

  if (config.style === "bar") {
    const barHeight = Math.min(height, config.thickness * 2);
    const top = (height - barHeight) / 2;
    ctx.fillStyle = config.track;
    ctx.fillRect(0, top, width, barHeight);
    ctx.fillStyle = config.color;
    ctx.fillRect(0, top, width * ratio, barHeight);
    if (config.showValue) {
      ctx.fillStyle = "#ffffff";
      ctx.font = `${valueFont(Math.max(9, Math.min(20, Math.floor(barHeight * 0.6))))}px Segoe UI, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(valueText, width / 2, top + barHeight / 2);
    }
    return;
  }

  const centerX = width / 2;
  const centerY = height / 2;
  const radius = Math.max(1, Math.min(width, height) / 2 - config.thickness / 2);
  const start = -Math.PI / 2;

  ctx.lineCap = "butt";
  ctx.lineWidth = config.thickness;
  ctx.strokeStyle = config.track;
  ctx.beginPath();
  ctx.arc(centerX, centerY, radius, 0, Math.PI * 2);
  ctx.stroke();

  if (ratio > 0) {
    ctx.strokeStyle = config.color;
    ctx.beginPath();
    ctx.arc(centerX, centerY, radius, start, start + Math.PI * 2 * ratio);
    ctx.stroke();
  }

  if (config.showValue) {
    ctx.fillStyle = "#ffffff";
    ctx.font = `${valueFont(Math.max(10, Math.floor(radius * 0.5)))}px Segoe UI, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(valueText, centerX, centerY);
  }
}

/**
 * Paints whatever the capture layer last pulled. No frame yet, or a source that
 * has gone away, leaves the layer transparent — the editor says why in words.
 */
export function drawCaptureLayer(ctx: CanvasRenderingContext2D, layer: ThemeLayer) {
  const frame = captureFrame(layer.id);
  if (!frame || frame.width === 0 || frame.height === 0) return;

  const { width, height } = layer.transform;
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  const target = fitRect(frame.width, frame.height, width, height, layer.transform.fit);
  ctx.drawImage(frame, target.x, target.y, target.width, target.height);
}

const MATRIX_GLYPHS = "01ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉ";

const loudClocks = new Map<string, { loud: number; at: number }>();

/**
 * The sound level summed over the layer's time. A level multiplied by all the
 * time that has passed throws the picture about, further with every minute.
 */
function loudSeconds(key: string, seconds: number, level: number): number {
  const clock = loudClocks.get(key) ?? { loud: seconds * level, at: seconds };
  // A change of speed or a restart moves `seconds` at once; that is not time passing.
  const passed = seconds - clock.at;
  if (Math.abs(passed) < 4) clock.loud += passed * level;
  clock.at = seconds;
  if (!loudClocks.has(key) && loudClocks.size > 48) loudClocks.clear();
  loudClocks.set(key, clock);
  return clock.loud;
}

/** Drops the running state of an animation drawn under `key`. */
export function forgetAnimation(key: string): void {
  loudClocks.delete(key);
  forgetMaterial(key);
  forgetEffect(key);
}

/**
 * Matrix rain. Every column is a function of the frame time and its index, so
 * the same timestamp always paints the same frame — the editor preview and the
 * frame sent to the LCD cannot drift apart.
 */
/** `key` names the layer's running state: a duplicated theme keeps the layer ids of its original. */
export function drawAnimationLayer(ctx: CanvasRenderingContext2D, key: string, layer: ThemeLayer, timestamp: number, level: number) {
  const config = readAnimationConfig(layer.content);
  const { width, height } = layer.transform;
  const baseAlpha = ctx.globalAlpha;
  let driveLevel = config.audioSource === "system"
    ? Math.max(0, Math.min(1, level * config.audioSensitivity))
    : 1;
  if (config.audioSource === "system" && config.reaction === "pulse") {
    // Pulse ignores the low floor and reacts visibly to peaks.
    driveLevel = Math.max(0, Math.min(1, (driveLevel - 0.25) * 1.7));
  }

  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();

  if (isMaterial(config.preset)) {
    const sound = config.audioSource === "system" ? driveLevel : null;
    const material = readMaterialConfig(config.preset, layer.content);
    drawMaterial(ctx, key, config.preset, material, width, height, timestamp, config.speed, sound);
    return;
  }

  const seconds = (timestamp / 1000) * config.speed * (config.direction === "reverse" ? -1 : 1);
  const loud = config.audioSource === "system" ? loudSeconds(key, seconds, driveLevel) : seconds;

  const procedural = drawProceduralEffect({
    ctx,
    key,
    config,
    width,
    height,
    timestamp,
    seconds,
    loud,
    level: driveLevel,
    baseAlpha,
  });
  if (procedural) {
    ctx.globalAlpha = baseAlpha;
    return;
  }

  if (config.preset !== "matrix") {
    drawAnimationPreset(ctx, config, width, height, seconds, loud, driveLevel, baseAlpha);
    return;
  }

  const cell = Math.max(6, Math.round((Math.min(width, height) / 18) * config.scale));
  const columns = Math.max(1, Math.floor(width / cell));
  const rows = Math.max(1, Math.ceil(height / cell) + 2);
  // Audio reaction lifts both the speed and the trail length; without a source
  // `level` stays at 1 and the animation runs steadily.
  const fallen = seconds * 0.6 + loud * 0.8;
  ctx.font = `${cell}px Consolas, monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  for (let column = 0; column < columns; column++) {
    if (noise(column * 3.7) > config.density) continue;
    const columnSpeed = 0.4 + noise(column * 1.9) * 0.9;
    const rawHead = fallen * columnSpeed + noise(column * 5.1) * rows;
    const head = ((rawHead % rows) + rows) % rows;
    const trail = Math.round(3 + noise(column * 7.3) * 6 + driveLevel * 4);

    for (let step = 0; step < trail; step++) {
      const row = Math.floor(head) + (config.direction === "reverse" ? step : -step);
      if (row < 0 || row > rows) continue;
      const glyph = MATRIX_GLYPHS[Math.floor(noise(column * 11 + row * 13 + Math.floor(timestamp / 90)) * MATRIX_GLYPHS.length)];
      ctx.globalAlpha = baseAlpha * (step === 0 ? 1 : Math.max(0, 1 - step / trail) * 0.75);
      ctx.fillStyle = step === 0 ? "#ffffff" : config.color;
      ctx.fillText(glyph, column * cell + cell / 2, row * cell + cell / 2);
    }
  }
  ctx.globalAlpha = baseAlpha;
}

/**
 * The presets that are not Matrix.
 *
 * All of them are pure functions of the layer's own clock, like Matrix is, so
 * the editor preview and the frame sent to the panel draw the same instant.
 * `level` is the audio reading, and stays at 1 when no source is chosen.
 */
function drawAnimationPreset(
  ctx: CanvasRenderingContext2D,
  config: ReturnType<typeof readAnimationConfig>,
  width: number,
  height: number,
  seconds: number,
  loud: number,
  level: number,
  baseAlpha: number
) {
  if (config.preset === "starfield") {
    // Stars stream outwards from the middle; density decides how many there are.
    const count = Math.round(20 + config.density * 180);
    const centreX = width / 2;
    const centreY = height / 2;
    const reach = Math.hypot(centreX, centreY);
    for (let star = 0; star < count; star++) {
      const angle = noise(star * 2.3) * Math.PI * 2;
      const rawPhase = noise(star * 5.7) + (seconds * 0.6 + loud * 0.8) * (0.15 + noise(star * 3.1) * 0.25);
      const phase = ((rawPhase % 1) + 1) % 1;
      const distance = phase * reach;
      const size = Math.max(0.6, phase * 2.4 * config.scale);
      ctx.globalAlpha = baseAlpha * Math.min(1, phase * 2);
      ctx.fillStyle = config.color;
      ctx.beginPath();
      ctx.arc(centreX + Math.cos(angle) * distance, centreY + Math.sin(angle) * distance, size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = baseAlpha;
    return;
  }

  if (config.preset === "waves") {
    const lines = Math.round(3 + config.density * 9);
    ctx.lineWidth = Math.max(1, Math.min(width, height) / 90);
    ctx.strokeStyle = config.color;
    for (let line = 0; line < lines; line++) {
      const offset = line / lines;
      const amplitude = (height / 6) * config.scale * (0.35 + level * 0.65) * (0.5 + noise(line * 4.1));
      ctx.globalAlpha = baseAlpha * (0.25 + 0.75 * (1 - offset));
      ctx.beginPath();
      for (let x = 0; x <= width; x += 2) {
        const t = x / width;
        const y =
          height * (0.15 + offset * 0.7) +
          Math.sin(t * Math.PI * 2 * (1 + line * 0.35) + seconds * (1 + line * 0.2)) * amplitude;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = baseAlpha;
    return;
  }

  if (config.preset === "orbit") {
    const rings = Math.round(1 + config.density * 3);
    const dots = Math.round(5 + config.density * 13);
    const extent = Math.min(width, height) * 0.44 * config.scale;
    const cx = width / 2;
    const cy = height / 2;
    for (let ring = 0; ring < rings; ring++) {
      const radius = extent * (ring + 1) / rings;
      ctx.strokeStyle = config.color;
      ctx.lineWidth = 1;
      ctx.globalAlpha = baseAlpha * 0.16;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();
      for (let dot = 0; dot < dots; dot++) {
        const angle = (dot / dots) * Math.PI * 2 + seconds * (0.35 + ring * 0.13) * (ring % 2 ? -1 : 1);
        const size = (1.2 + noise(dot * 4.7 + ring) * 2.2) * config.scale * (0.7 + level * 0.4);
        ctx.globalAlpha = baseAlpha * (0.35 + noise(dot * 3.9 + ring) * 0.65);
        ctx.fillStyle = config.color;
        ctx.beginPath();
        ctx.arc(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius, size, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = baseAlpha;
    return;
  }

  if (config.preset === "ripples") {
    const rings = Math.round(2 + config.density * 6);
    const reach = Math.hypot(width, height) * 0.56 * config.scale;
    ctx.strokeStyle = config.color;
    ctx.lineWidth = Math.max(1, 2 * config.scale);
    for (let ring = 0; ring < rings; ring++) {
      const rawPhase = ring / rings + seconds * 0.18 + loud * 0.13;
      const phase = ((rawPhase % 1) + 1) % 1;
      ctx.globalAlpha = baseAlpha * (1 - phase) * 0.85;
      ctx.beginPath();
      ctx.arc(width / 2, height / 2, Math.max(1, phase * reach), 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = baseAlpha;
    return;
  }

  if (config.preset === "aurora") {
    const ribbons = Math.round(2 + config.density * 5);
    for (let ribbon = 0; ribbon < ribbons; ribbon++) {
      const centre = height * (ribbon + 1) / (ribbons + 1);
      const amplitude = height * 0.08 * config.scale * (0.6 + level * 0.5);
      const phase = seconds * (0.5 + ribbon * 0.12) + ribbon * 1.7;
      const bottom: { x: number; y: number }[] = [];
      ctx.beginPath();
      for (let x = 0; x <= width; x += 4) {
        const wave = Math.sin((x / Math.max(1, width)) * Math.PI * 2 * (1.2 + ribbon * 0.15) + phase);
        const y = centre + wave * amplitude;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        bottom.push({ x, y: y + height * 0.12 * config.scale });
      }
      for (let i = bottom.length - 1; i >= 0; i--) ctx.lineTo(bottom[i].x, bottom[i].y);
      ctx.closePath();
      ctx.globalAlpha = baseAlpha * (0.12 + level * 0.08);
      ctx.fillStyle = config.color;
      ctx.fill();
      ctx.globalAlpha = baseAlpha * (0.35 + level * 0.2);
      ctx.strokeStyle = config.color;
      ctx.lineWidth = Math.max(1, config.scale);
      ctx.stroke();
    }
    ctx.globalAlpha = baseAlpha;
    return;
  }

  // bars: a row of columns rising and falling, the closest thing to a level meter.
  const bars = Math.round(4 + config.density * 28);
  const gap = Math.max(1, width / (bars * 6));
  const barWidth = Math.max(1, (width - gap * (bars - 1)) / bars);
  ctx.fillStyle = config.color;
  const spectrum = config.audioSource === "system" && config.reaction === "spectrum" && audioSourceActive()
    ? audioBands() : [];
  for (let bar = 0; bar < bars; bar++) {
    const wobble = Math.sin(seconds * (1.2 + noise(bar * 2.7) * 1.6) + noise(bar * 6.1) * Math.PI * 2);
    const band = spectrum.length ? spectrum[Math.min(spectrum.length - 1, Math.floor((bar / bars) * spectrum.length))] : null;
    const value = band === null
      ? Math.max(0.05, Math.min(1, (0.5 + wobble * 0.5) * (0.35 + level * 0.75)))
      : Math.max(0.05, Math.min(1, band * config.audioSensitivity));
    const barHeight = Math.min(1, value * (0.65 + config.scale * 0.35)) * height;
    ctx.fillRect(bar * (barWidth + gap), height - barHeight, barWidth, barHeight);
  }
}

/**
 * One 320 × 320 surface per drawn layer. Masks and corrections need their
 * targets separate: a mask has to erase the layers it covers without touching
 * the ones above it.
 */
interface LayerSurface {
  layer: ThemeLayer;
  canvas: HTMLCanvasElement | null;
}

const surfacePool: HTMLCanvasElement[] = [];
let maskSurface: HTMLCanvasElement | null = null;
let correctionSurface: HTMLCanvasElement | null = null;

function pooledSurface(index: number): HTMLCanvasElement {
  let canvas = surfacePool[index];
  if (!canvas) {
    canvas = document.createElement("canvas");
    canvas.width = CANVAS_SIZE;
    canvas.height = CANVAS_SIZE;
    surfacePool[index] = canvas;
  }
  canvas.getContext("2d")!.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
  return canvas;
}

function namedSurface(which: "mask" | "correction"): HTMLCanvasElement {
  let canvas = which === "mask" ? maskSurface : correctionSurface;
  if (!canvas) {
    canvas = document.createElement("canvas");
    canvas.width = CANVAS_SIZE;
    canvas.height = CANVAS_SIZE;
    if (which === "mask") maskSurface = canvas;
    else correctionSurface = canvas;
  }
  canvas.getContext("2d")!.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
  return canvas;
}

/** Applies the layer transform, then hands the canvas to the per-type painter. */
function drawLayerContent(
  ctx: CanvasRenderingContext2D,
  theme: ThemeDocument,
  layer: ThemeLayer,
  now: number,
  snapshot: TelemetrySnapshot | null,
  still?: StillMoment
) {
  const { x, y, width, height, rotation, opacity } = layer.transform;
  const clampedOpacity = Math.max(0, Math.min(1, opacity));
  if (clampedOpacity <= 0) return;

  ctx.save();
  ctx.globalAlpha = clampedOpacity;
  const centreX = x + width / 2;
  const centreY = y + height / 2;
  ctx.translate(centreX, centreY);
  if (rotation !== 0) ctx.rotate((rotation * Math.PI) / 180);
  ctx.translate(-width / 2, -height / 2);

  if (layer.type === "text") {
    drawTextLayer(ctx, layer, snapshot);
  } else if (layer.type === "media") {
    drawMediaLayer(ctx, theme.id, layer, still?.time ?? layerTime(layer.id, now), still);
  } else if (layer.type === "metrics") {
    drawMetricsLayer(ctx, layer, snapshot, still?.history);
  } else if (layer.type === "animation") {
    if (still) drawAnimationLayer(ctx, still.key + layer.id, layer, still.time, still.level);
    else drawAnimationLayer(ctx, `${theme.id}/${layer.id}`, layer, layerTime(layer.id, now), audioLevel());
  } else if (layer.type === "capture") {
    drawCaptureLayer(ctx, layer);
  }

  ctx.restore();
}

/** The surfaces a mask or a correction at `index` acts on, given its scope. */
function scopeTargets(
  surfaces: LayerSurface[],
  index: number,
  scope: LayerScope,
  targetId: string
): LayerSurface[] {
  const below = surfaces.slice(0, index).filter((entry) => entry.canvas);
  const above = surfaces.slice(index + 1).filter((entry) => entry.canvas);
  switch (scope) {
    case "below-all":
      return below;
    case "above-all":
      return above;
    case "below-one": {
      const match = below.filter((entry) => entry.layer.id === targetId).pop();
      return match ? [match] : [];
    }
    case "above-one": {
      const match = above.find((entry) => entry.layer.id === targetId);
      return match ? [match] : [];
    }
  }
}

/** Paints the mask shape itself: opaque where the target stays visible. */
function paintMaskShape(
  ctx: CanvasRenderingContext2D,
  layer: ThemeLayer,
  config: MaskConfig,
  themeId: string,
  timestamp: number,
  still?: StillMoment
) {
  const { x, y, width, height, rotation } = layer.transform;
  ctx.save();
  const centreX = x + width / 2;
  const centreY = y + height / 2;
  ctx.translate(centreX, centreY);
  if (rotation !== 0) ctx.rotate((rotation * Math.PI) / 180);
  ctx.translate(-width / 2, -height / 2);

  const blur = config.softness * Math.min(width, height) * 0.25;
  if (blur > 0.5) ctx.filter = `blur(${blur.toFixed(2)}px)`;
  ctx.fillStyle = "#ffffff";

  // A GIF or a video used as a mask is a different picture every frame, so its
  // brightness conversion cannot be worked out once and kept.
  const moving = isPlayable(config.assetPath, config.assetKind);
  if (config.source === "file") {
    const drawable = config.assetPath
      // The layer's own clock, so an animated mask moves. This asked for time
      // zero, which meant a GIF or a video used as a mask stood on its first
      // frame for ever.
      ? mediaDrawable(themeId, config.assetPath, config.assetKind, layer, timestamp, still)
      : null;
    if (drawable) {
      const size = drawableSize(drawable);
      if (size) {
        const target = fitRect(size.width, size.height, width, height, layer.transform.fit);
        const source =
          config.channel === "luminance"
            ? luminanceMask(drawable, size, themeId, config.assetPath, !moving)
            : drawable;
        ctx.drawImage(source, target.x, target.y, target.width, target.height);
      }
    }
    ctx.restore();
    return;
  }

  if (config.shape === "circle") {
    ctx.beginPath();
    ctx.ellipse(width / 2, height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
    ctx.fill();
  } else if (config.shape === "triangle") {
    ctx.beginPath();
    ctx.moveTo(width / 2, 0);
    ctx.lineTo(width, height);
    ctx.lineTo(0, height);
    ctx.closePath();
    ctx.fill();
  } else if (config.shape === "polygon" || config.shape === "star") {
    const cx = width / 2;
    const cy = height / 2;
    const rx = width / 2;
    const ry = height / 2;
    const corners = Math.max(3, Math.round(config.points));
    const steps = config.shape === "star" ? corners * 2 : corners;
    ctx.beginPath();
    for (let step = 0; step < steps; step++) {
      // Start at the top, so a shape with an odd number of corners points up.
      const angle = (step / steps) * Math.PI * 2 - Math.PI / 2;
      const inner = config.shape === "star" && step % 2 === 1 ? config.innerRadius : 1;
      const px = cx + Math.cos(angle) * rx * inner;
      const py = cy + Math.sin(angle) * ry * inner;
      if (step === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
  } else {
    const radius = (config.radius * Math.min(width, height)) / 2;
    ctx.beginPath();
    ctx.roundRect(0, 0, width, height, radius);
    ctx.fill();
  }

  ctx.restore();
}



function applyMask(
  surfaces: LayerSurface[],
  index: number,
  layer: ThemeLayer,
  themeId: string,
  now: number,
  still?: StillMoment
) {
  const config = readMaskConfig(layer.content);
  // An unfinished mask does nothing at all, rather than blanking the theme.
  if (!config.source) return;
  if (config.source === "file" && !config.assetPath) return;

  const targets = scopeTargets(surfaces, index, config.scope, config.targetId);
  if (targets.length === 0) return;

  const mask = namedSurface("mask");
  const maskCtx = mask.getContext("2d")!;
  paintMaskShape(maskCtx, layer, config, themeId, still?.time ?? layerTime(layer.id, now), still);

  if (config.invert) {
    maskCtx.save();
    maskCtx.globalCompositeOperation = "xor";
    maskCtx.fillStyle = "#ffffff";
    maskCtx.fillRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
    maskCtx.restore();
  }

  for (const target of targets) {
    const ctx = target.canvas!.getContext("2d")!;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, layer.transform.opacity));
    ctx.globalCompositeOperation = "destination-in";
    ctx.drawImage(mask, 0, 0);
    ctx.restore();
  }
}

function correctionFilter(config: CorrectionConfig): string {
  return [
    `brightness(${config.brightness})`,
    `contrast(${config.contrast})`,
    `saturate(${config.saturation})`,
    `hue-rotate(${config.hue}deg)`,
  ].join(" ");
}

function applyCorrection(surfaces: LayerSurface[], index: number, layer: ThemeLayer) {
  const config = readCorrectionConfig(layer.content);
  const targets = scopeTargets(surfaces, index, config.scope, config.targetId);
  if (targets.length === 0) return;

  const filter = correctionFilter(config);
  if (filter === "brightness(1) contrast(1) saturate(1) hue-rotate(0deg)") return;

  const buffer = namedSurface("correction");
  const bufferCtx = buffer.getContext("2d")!;

  for (const target of targets) {
    const ctx = target.canvas!.getContext("2d")!;
    bufferCtx.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
    bufferCtx.save();
    bufferCtx.filter = filter;
    bufferCtx.drawImage(target.canvas!, 0, 0);
    bufferCtx.restore();

    ctx.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
    ctx.drawImage(buffer, 0, 0);
  }
}

/**
 * Paints the whole theme. `now` is a wall-clock reading: each animated layer
 * turns it into its own playback position, so one paused layer does not stop
 * the rest.
 */
export function drawThemeToCanvas(
  ctx: CanvasRenderingContext2D,
  theme: ThemeDocument,
  now = performance.now(),
  snapshot: TelemetrySnapshot | null = getLatestTelemetry(),
  still?: StillMoment
) {
  // Clear and paint background (black as per hardware LCD contract)
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);

  // Pass one: every drawn layer gets its own surface, in document order.
  const surfaces: LayerSurface[] = [];
  let pooled = 0;
  for (const layer of theme.layers) {
    if (!layer.visible) continue;
    if (layer.type === "mask" || layer.type === "correction") {
      surfaces.push({ layer, canvas: null });
      continue;
    }
    const canvas = pooledSurface(pooled++);
    const context = canvas.getContext("2d")!;
    const baked = takeBakedLayer(layer, theme.id);
    if (baked) {
      // Copied rather than used directly: pass two paints masks and corrections
      // straight onto this surface, which would otherwise ruin the cache.
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.drawImage(baked, 0, 0);
    } else {
      drawLayerContent(context, theme, layer, now, snapshot, still);
      bakeLayer(layer, canvas, theme.id);
    }
    surfaces.push({ layer, canvas });
  }

  // Pass two: masks and corrections reach into the surfaces their scope names.
  surfaces.forEach((entry, index) => {
    if (entry.layer.type === "mask") applyMask(surfaces, index, entry.layer, theme.id, now, still);
    else if (entry.layer.type === "correction") applyCorrection(surfaces, index, entry.layer);
  });

  // Pass three: bottom to top onto the frame.
  for (const entry of surfaces) {
    if (entry.canvas) ctx.drawImage(entry.canvas, 0, 0);
  }

  endBakingFrame();
}

/**
 * Renders the theme into a 320 × 320 RGBA8 buffer (409,600 bytes)
 * ready for direct transmission to the LCD daemon via Tauri.
 */
let rotationCanvas: HTMLCanvasElement | null = null;

/**
 * Renders the frame for the display. `rotation` turns the picture inside the
 * same 320 × 320 frame, for a display mounted sideways or upside down.
 */
export function renderThemeToRgba(
  theme: ThemeDocument,
  now = performance.now(),
  rotation: 0 | 90 | 180 | 270 = 0
): Uint8Array {
  const { canvas, ctx } = getContext();
  drawThemeToCanvas(ctx, theme, now);

  if (rotation === 0) {
    const imageData = ctx.getImageData(0, 0, CANVAS_SIZE, CANVAS_SIZE);
    return new Uint8Array(imageData.data.buffer);
  }

  if (!rotationCanvas) {
    rotationCanvas = document.createElement("canvas");
    rotationCanvas.width = CANVAS_SIZE;
    rotationCanvas.height = CANVAS_SIZE;
  }
  const rotated = rotationCanvas.getContext("2d")!;
  rotated.setTransform(1, 0, 0, 1, 0, 0);
  rotated.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
  rotated.fillStyle = "#000000";
  rotated.fillRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
  rotated.translate(CANVAS_SIZE / 2, CANVAS_SIZE / 2);
  rotated.rotate((rotation * Math.PI) / 180);
  rotated.drawImage(canvas, -CANVAS_SIZE / 2, -CANVAS_SIZE / 2);
  rotated.setTransform(1, 0, 0, 1, 0, 0);

  const imageData = rotated.getImageData(0, 0, CANVAS_SIZE, CANVAS_SIZE);
  return new Uint8Array(imageData.data.buffer);
}

const preloaded = new WeakMap<ThemeDocument, Promise<void>>();

/**
 * `preloadThemeMedia` for a document drawn many times a second. A file that is
 * let go of later is loaded again by whoever draws it.
 */
export function preloadThemeMediaOnce(theme: ThemeDocument): Promise<void> {
  let loading = preloaded.get(theme);
  if (!loading) {
    loading = preloadThemeMedia(theme);
    preloaded.set(theme, loading);
  }
  return loading;
}

/**
 * Decodes every media asset the theme draws, so a later synchronous render
 * (LCD frame, thumbnail) can paint them instead of silently skipping them.
 *
 * It also lifts the stored pictures of layers that cannot change, which is what
 * keeps the first frame after a restart as cheap as the rest.
 *
 * Without `videos` no player is started: a still picture has its own way to them.
 */
export async function preloadThemeMedia(theme: ThemeDocument, { videos = true } = {}): Promise<void> {
  // A font the user added must be registered before any text is drawn in it.
  await userFontsReady();
  const loading: Promise<void>[] = [];
  for (const layer of theme.layers) {
    if (!layer.visible) continue;
    if (layer.type === "mask") {
      const mask = readMaskConfig(layer.content);
      if (mask.source === "file" && mask.assetPath && (videos || !isVideo(mask.assetPath, mask.assetKind))) loading.push(preloadMedia(theme.id, mask.assetPath, mask.assetKind, layer.id));
      continue;
    }
    if (layer.type !== "media") continue;
    const assetPath = typeof layer.content.assetPath === "string" ? layer.content.assetPath : "";
    if (!assetPath) continue;
    const kind = typeof layer.content.kind === "string" ? layer.content.kind : "image";
    if (videos || !isVideo(assetPath, kind)) loading.push(preloadMedia(theme.id, assetPath, kind, layer.id));
  }
  await Promise.all([...loading, primeBakedLayers(theme.id, theme.layers)]);
}
