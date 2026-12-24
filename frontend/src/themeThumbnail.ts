/** The still picture of a theme on its gallery card. */
import { drawAnimationLayer, drawThemeToCanvas, forgetAnimation, preloadThemeMedia, type StillMoment } from "./frameRenderer";
import { materialSettling } from "./materials";
import { isVideo, videoStill } from "./mediaManager";
import { metricDefinition, metricValue, type MetricKey, type TelemetrySnapshot } from "./telemetry";
import { LCD_CANVAS_SIZE, readMaskConfig, type ThemeDocument } from "./themeDocument";

/** Far enough in for every animation to have filled the screen. */
const MOMENT_MS = 9000;
/** Simulations are played this long before the picture is taken. */
const RUN_UP_MS = 1500;
const FRAME_MS = 1000 / 30;
/** The run-up gives way to the window's other work this often. */
const SLICE_MS = 12;

/**
 * Readings for the picture. Real ones would be another picture at every start,
 * and "No data" before the first of them arrives.
 */
const SAMPLE: TelemetrySnapshot = {
  cpu_usage: 42,
  cpu_freq: 4200,
  cpu_temp: 58,
  gpu_usage: 64,
  gpu_freq: 1900,
  gpu_temp: 62,
  gpu_power: 180,
  active_app: "",
  app_category: "idle",
};

/** Two minutes that wander about and end on the sample reading. */
function sampleHistory(metric: MetricKey): number[] {
  const { min, max } = metricDefinition(metric);
  const end = metricValue(SAMPLE, metric) ?? min;
  return Array.from({ length: 120 }, (_, index) => {
    const ago = 119 - index;
    return end + (Math.sin(ago / 5) * 0.12 + Math.sin(ago / 2.3) * 0.05) * (max - min);
  });
}

const pause = () => new Promise<void>((resolve) => setTimeout(resolve));

let cover: HTMLCanvasElement | null = null;
let runUp: CanvasRenderingContext2D | null = null;
let made = 0;

function newCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = LCD_CANVAS_SIZE;
  return canvas;
}

function videoPaths(theme: ThemeDocument): string[] {
  const paths = theme.layers.filter((layer) => layer.visible).map((layer) => {
    if (layer.type === "media") {
      const path = String(layer.content.assetPath ?? "");
      return path && isVideo(path, String(layer.content.kind ?? "image")) ? path : "";
    }
    if (layer.type !== "mask") return "";
    const mask = readMaskConfig(layer.content);
    return mask.source === "file" && mask.assetPath && isVideo(mask.assetPath, mask.assetKind) ? mask.assetPath : "";
  });
  return [...new Set(paths)].filter(Boolean);
}

/** A capture on the card could show the desktop: such themes get a drawn screen. */
function drawCaptureCover(ctx: CanvasRenderingContext2D) {
  ctx.fillStyle = "#080c14";
  ctx.fillRect(0, 0, LCD_CANVAS_SIZE, LCD_CANVAS_SIZE);
  ctx.strokeStyle = "#8496bb";
  ctx.lineWidth = 3;
  ctx.strokeRect(65, 73, 190, 145);
  ctx.fillStyle = "#182335";
  ctx.fillRect(78, 86, 164, 119);
  ctx.fillStyle = "#52678f";
  ctx.fillRect(90, 101, 68, 45);
  ctx.fillStyle = "#364a6a";
  ctx.fillRect(167, 101, 62, 45);
  ctx.fillStyle = "#425779";
  ctx.fillRect(90, 155, 139, 36);
  ctx.beginPath();
  ctx.moveTo(160, 218);
  ctx.lineTo(160, 242);
  ctx.moveTo(120, 242);
  ctx.lineTo(200, 242);
  ctx.stroke();
}

/**
 * Plays the animations up to the moment of the picture: many of them are built
 * up frame by frame and are empty or shapeless in the first.
 */
async function playUpTo(theme: ThemeDocument, moment: StillMoment) {
  runUp ??= newCanvas().getContext("2d")!;
  const ctx = runUp;
  let since = performance.now();
  for (const layer of theme.layers) {
    if (!layer.visible || layer.type !== "animation") continue;
    const key = moment.key + layer.id;
    const draw = (time: number) => {
      ctx.save();
      drawAnimationLayer(ctx, key, layer, time, moment.level);
      ctx.restore();
    };
    const from = moment.time - RUN_UP_MS;
    draw(from);
    while (materialSettling(key)) {
      await pause();
      draw(from);
    }
    for (let time = from + FRAME_MS; time < moment.time; time += FRAME_MS) {
      if (performance.now() - since > SLICE_MS) {
        await pause();
        since = performance.now();
      }
      draw(time);
    }
  }
}

export async function renderThemeThumbnail(theme: ThemeDocument): Promise<string> {
  cover ??= newCanvas();
  const ctx = cover.getContext("2d")!;
  if (theme.layers.some((layer) => layer.visible && layer.type === "capture")) {
    drawCaptureCover(ctx);
    return cover.toDataURL("image/webp", 0.9);
  }
  await preloadThemeMedia(theme, { videos: false });
  const videos = new Map<string, CanvasImageSource>();
  for (const path of videoPaths(theme)) {
    const picture = await videoStill(theme.id, path);
    if (picture) videos.set(path, picture);
  }
  const moment: StillMoment = { time: MOMENT_MS, key: `still-${++made}/`, level: 0.6, videos, history: sampleHistory };
  try {
    await playUpTo(theme, moment);
    drawThemeToCanvas(ctx, theme, MOMENT_MS, SAMPLE, moment);
    return cover.toDataURL("image/webp", 0.9);
  } finally {
    for (const layer of theme.layers) if (layer.type === "animation") forgetAnimation(moment.key + layer.id);
  }
}
