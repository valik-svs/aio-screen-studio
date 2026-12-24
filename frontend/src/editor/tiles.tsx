/** Pictures to choose from instead of names in a list: animations, indicators, mask shapes. */

import { useRef, type FocusEvent, type PointerEvent, type ReactNode } from "react";
import { drawAnimationLayer, drawMetricsLayer } from "../frameRenderer";
import { getLatestTelemetry, metricDefinition } from "../telemetry";
import {
  ANIMATION_PRESET_COLORS,
  type AnimationPreset,
  type LayerType,
  type MaskShape,
  type ThemeLayer,
} from "../themeDocument";
import { usePaintTurn } from "../paintTurns";
import { t } from "../i18n";
import { METRIC_STYLES, PRESET_LABELS, SHAPE_LABELS, type MetricStyle } from "./layerTypes";

/**
 * Tries a choice out while the pointer or the keyboard focus is on it, and
 * takes it back when it leaves. Touch has no hover, so there it does nothing.
 */
export function tryHandlers<T>(onTry: ((choice: T | null) => void) | undefined, choice: T) {
  if (!onTry) return {};
  return {
    onPointerEnter: (event: PointerEvent) => {
      if (event.pointerType !== "touch") onTry(choice);
    },
    onPointerLeave: () => onTry(null),
    onFocus: (event: FocusEvent) => {
      if (event.currentTarget.matches(":focus-visible")) onTry(choice);
    },
    onBlur: () => onTry(null),
  };
}

function tileLayer(id: string, type: LayerType, width: number, height: number, content: Record<string, unknown>): ThemeLayer {
  return {
    id,
    type,
    name: id,
    visible: true,
    locked: false,
    content,
    transform: { x: 0, y: 0, width, height, rotation: 0, opacity: 1, fit: "contain" },
  };
}

/** Richest first: the line patterns are the ones people know from everywhere. */
const MATERIAL_ORDER: AnimationPreset[] = [
  "wax", "ink", "ferro", "curtain", "dunes", "plasma", "fire", "scope", "shaft", "chladni",
];
const SIMPLE_ORDER: AnimationPreset[] = [
  "lava", "harmonograph", "aurora", "matrix", "life", "boids", "snow", "starfield", "waves", "bars", "ripples", "orbit",
];

function AnimationPicture({ preset, content }: { preset: AnimationPreset; content?: Record<string, unknown> }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  usePaintTurn(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, 160, 160);
    ctx.save();
    // Drawn as the full screen and shrunk, so the tile shows the real proportions.
    ctx.scale(0.5, 0.5);
    drawAnimationLayer(
      ctx,
      `tile-${preset}`,
      tileLayer(`tile-${preset}`, "animation", 320, 320, {
        ...ANIMATION_PRESET_COLORS[preset],
        ...content,
        preset,
        audioSource: "none",
      }),
      // A few seconds in, past the empty start some of them have.
      performance.now() + 9000,
      1,
    );
    ctx.restore();
  });
  return <canvas ref={canvas} width={160} height={160} aria-hidden="true" />;
}

export function AnimationTiles({
  value,
  content,
  onPick,
  onTry,
}: {
  value?: AnimationPreset;
  /** The layer's own settings, shown on its tile. */
  content?: Record<string, unknown>;
  onPick: (preset: AnimationPreset) => void;
  onTry?: (preset: AnimationPreset | null) => void;
}) {
  const tiles = (presets: AnimationPreset[], label: string) => (
    <div className="tiles tiles-animation" role="group" aria-label={t(label)}>
      {presets.map((preset) => (
        <button
          key={preset}
          type="button"
          className="tile"
          aria-pressed={value === preset}
          title={t(PRESET_LABELS[preset])}
          {...tryHandlers(onTry, preset)}
          onClick={() => onPick(preset)}
        >
          <AnimationPicture preset={preset} content={value === preset ? content : undefined} />
          <span>{t(PRESET_LABELS[preset])}</span>
        </button>
      ))}
    </div>
  );
  return (
    <>
      {tiles(MATERIAL_ORDER, "Animation")}
      <span className="group-title">{t("Simple line animations")}</span>
      {tiles(SIMPLE_ORDER, "Simple line animations")}
    </>
  );
}

function MetricPicture({ style, metric, content }: { style: MetricStyle; metric: string; content?: Record<string, unknown> }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  usePaintTurn(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    const { min, max } = metricDefinition(metric);
    const line = style === "graph" || style === "oscilloscope";
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, 160, 110);
    ctx.save();
    ctx.translate(14, 10);
    drawMetricsLayer(
      ctx,
      tileLayer(`tile-${style}`, "metrics", 132, 90, {
        min,
        max,
        color: "#5b8cff",
        track: "#1d2430",
        ...content,
        metric,
        style,
        thickness: line ? 3 : 12,
        historySeconds: 40,
        valueSize: 0,
        decimals: 0,
        showValue: true,
      }),
      getLatestTelemetry(),
    );
    ctx.restore();
  });
  return <canvas ref={canvas} width={160} height={110} aria-hidden="true" />;
}

export function MetricTiles({
  value,
  metric,
  content,
  onPick,
  onTry,
}: {
  value?: string;
  metric: string;
  content?: Record<string, unknown>;
  onPick: (style: MetricStyle) => void;
  onTry?: (style: MetricStyle | null) => void;
}) {
  return (
    <div className="tiles tiles-metric" role="group" aria-label={t("Indicator")}>
      {METRIC_STYLES.map(({ style, label }) => (
        <button
          key={style}
          type="button"
          className="tile"
          aria-pressed={value === style}
          {...tryHandlers(onTry, style)}
          onClick={() => onPick(style)}
        >
          <MetricPicture style={style} metric={metric} content={content} />
          <span>{t(label)}</span>
        </button>
      ))}
    </div>
  );
}

const SHAPES: { shape: MaskShape; picture: ReactNode }[] = [
  { shape: "circle", picture: <circle cx="20" cy="20" r="14" /> },
  { shape: "rectangle", picture: <rect x="6" y="6" width="28" height="28" rx="8" /> },
  { shape: "triangle", picture: <path d="M20 5 35 34H5Z" /> },
  { shape: "polygon", picture: <path d="M20 5 33 12.5v15L20 35 7 27.5v-15Z" /> },
  { shape: "star", picture: <path d="m20 4 4.7 10.6L36 15.8l-8.5 7.7L30 35l-10-6-10 6 2.5-11.5L4 15.8l11.3-1.2Z" /> },
];

export function ShapeTiles({
  value,
  onPick,
  onTry,
}: {
  value?: MaskShape;
  onPick: (shape: MaskShape) => void;
  onTry?: (shape: MaskShape | null) => void;
}) {
  return (
    <div className="tiles tiles-shape" role="group" aria-label={t("Shape")}>
      {SHAPES.map(({ shape, picture }) => (
        <button
          key={shape}
          type="button"
          className="tile"
          aria-pressed={value === shape}
          title={t(SHAPE_LABELS[shape])}
          aria-label={t(SHAPE_LABELS[shape])}
          {...tryHandlers(onTry, shape)}
          onClick={() => onPick(shape)}
        >
          <svg viewBox="0 0 40 40" aria-hidden="true">
            {picture}
          </svg>
        </button>
      ))}
    </div>
  );
}
