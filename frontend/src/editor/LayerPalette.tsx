/**
 * Adding a layer: every type is one button, and the types with a choice to make
 * open a panel of ready ones. Pointing at a choice tries it on the canvas; a
 * click adds exactly that.
 */

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { FileUp, X } from "lucide-react";
import { SUPPORTED_MEDIA_ACCEPT } from "../mediaManager";
import { METRIC_DEFINITIONS, metricDefinition, useTelemetry, type MetricKey } from "../telemetry";
import { resolveDynamicText } from "../textVariables";
import {
  ANIMATION_PRESET_COLORS,
  LCD_CANVAS_SIZE,
  type AnimationPreset,
  type LayerType,
  type MaskShape,
} from "../themeDocument";
import { t } from "../i18n";
import { LAYER_TYPES, PRESET_LABELS, type MetricStyle } from "./layerTypes";
import { AnimationTiles, MetricTiles, ShapeTiles, tryHandlers } from "./tiles";
import type { LayerSeed } from "./useThemeDraft";

export interface LayerChoice {
  type: LayerType;
  seed?: LayerSeed;
}

export type FileUse = "media" | "mask";

const TEXT_PRESETS: { label: string; text: string; size: number; bold?: boolean }[] = [
  { label: "Clock", text: "{HH:MM}", size: 72, bold: true },
  { label: "Time with seconds", text: "{HH:MM:SS}", size: 52, bold: true },
  { label: "Date", text: "{DD.MM.YYYY}", size: 32 },
  { label: "Day of week", text: "{DAY}", size: 32 },
  { label: "CPU load", text: "CPU {CPU}%", size: 34 },
  { label: "CPU temperature", text: "CPU {CPU_TEMP}°", size: 34 },
  { label: "GPU load", text: "GPU {GPU}%", size: 34 },
  { label: "GPU temperature", text: "GPU {GPU_TEMP}°", size: 34 },
];

const TEXT_CHOICES = TEXT_PRESETS.map((preset) => ({
  ...preset,
  // Centred on the screen; the draft then fits the box to the text.
  choice: (): LayerChoice => ({
    type: "text",
    seed: {
      name: t(preset.label),
      content: { text: preset.text, fontSize: preset.size, bold: preset.bold === true },
      transform: { x: 0, y: 0, width: LCD_CANVAS_SIZE, height: LCD_CANVAS_SIZE },
    },
  }),
}));

function metricChoice(metric: MetricKey, style: MetricStyle): LayerChoice {
  const { label, min, max } = metricDefinition(metric);
  const place = {
    circular: {},
    bar: { x: 30, y: 250, width: 260, height: 30 },
    graph: { x: 30, y: 200, width: 260, height: 90 },
    oscilloscope: { x: 30, y: 200, width: 260, height: 90 },
  }[style];
  const thickness = { circular: 14, bar: 13, graph: 3, oscilloscope: 3 }[style];
  return { type: "metrics", seed: { name: t(label), content: { metric, style, min, max, thickness }, transform: place } };
}

function animationChoice(preset: AnimationPreset): LayerChoice {
  return { type: "animation", seed: { name: t(PRESET_LABELS[preset]), content: { ...ANIMATION_PRESET_COLORS[preset], preset } } };
}

function maskChoice(shape: MaskShape): LayerChoice {
  return { type: "mask", seed: { content: { source: "shape", shape } } };
}

interface Props {
  onAdd: (choice: LayerChoice) => void;
  onAddFile: (file: File, use: FileUse) => void;
  /** Shows a choice on the canvas without adding it; null takes it away. */
  onTry: (choice: LayerChoice | null) => void;
}

export function LayerPalette({ onAdd, onAddFile, onTry }: Props) {
  const [open, setOpen] = useState<LayerType | null>(null);
  const [metric, setMetric] = useState<MetricKey>("cpu_usage");
  const root = useRef<HTMLDivElement>(null);
  const mediaInput = useRef<HTMLInputElement>(null);
  const maskInput = useRef<HTMLInputElement>(null);
  // The panels show live readings, whatever the theme itself has in it.
  useTelemetry(open === "metrics" || open === "text");

  useEffect(() => {
    if (!open) return;
    const outside = (event: globalThis.PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(null);
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);

  // Closing a panel under the pointer sends no "leave", so it is said here.
  const tryRef = useRef(onTry);
  tryRef.current = onTry;
  useEffect(() => () => tryRef.current(null), [open]);

  const add = (choice: LayerChoice) => {
    onTry(null);
    onAdd(choice);
    setOpen(null);
  };

  const press = (type: LayerType) => {
    if (type === "media") {
      setOpen(null);
      mediaInput.current?.click();
    } else if (type === "correction") {
      add({ type });
    } else {
      setOpen((current) => (current === type ? null : type));
    }
  };

  const chooseFile = (use: FileUse) => (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (file) onAddFile(file, use);
    setOpen(null);
  };

  const entry = LAYER_TYPES.find((item) => item.type === open);

  return (
    <div className="add-bar" ref={root}>
      <div className="add-types" role="group" aria-label={t("Add layer")}>
        {LAYER_TYPES.map(({ type, label, hint, Icon }) => (
          <button
            key={type}
            type="button"
            data-kind={type}
            aria-expanded={type === "media" || type === "correction" ? undefined : open === type}
            title={t(hint)}
            onClick={() => press(type)}
          >
            <Icon size={18} aria-hidden="true" />
            <span>{t(label)}</span>
          </button>
        ))}
      </div>
      <input ref={mediaInput} type="file" hidden accept={SUPPORTED_MEDIA_ACCEPT} onChange={chooseFile("media")} />
      <input ref={maskInput} type="file" hidden accept={SUPPORTED_MEDIA_ACCEPT} onChange={chooseFile("mask")} />

      {entry && (
        <div className="add-panel" role="dialog" aria-label={t(entry.label)}>
          <header>
            <h3>{t(entry.label)}</h3>
            <button type="button" className="icon-action" aria-label={t("Close")} onClick={() => setOpen(null)}>
              <X size={15} />
            </button>
          </header>

          {open === "text" && (
            <div className="text-presets">
              <button
                type="button"
                className="text-preset"
                {...tryHandlers<LayerChoice>(onTry, { type: "text", seed: { content: { text: t("Text") } } })}
                onClick={() => add({ type: "text", seed: { content: { text: t("Text") } } })}
              >
                <b>{t("Text")}</b>
                <small>{t("Your own words")}</small>
              </button>
              {TEXT_CHOICES.map(({ label, text, choice }) => (
                <button
                  key={text}
                  type="button"
                  className="text-preset"
                  {...tryHandlers(onTry, choice())}
                  onClick={() => add(choice())}
                >
                  <b>{resolveDynamicText(text)}</b>
                  <small>{t(label)}</small>
                </button>
              ))}
            </div>
          )}

          {open === "metrics" && (
            <>
              <div className="metric-list" role="radiogroup" aria-label={t("Metric source")}>
                {METRIC_DEFINITIONS.map(({ key, label }) => (
                  <button key={key} type="button" role="radio" aria-checked={metric === key} onClick={() => setMetric(key)}>
                    {t(label)}
                  </button>
                ))}
              </div>
              <MetricTiles
                metric={metric}
                onPick={(style) => add(metricChoice(metric, style))}
                onTry={(style) => onTry(style && metricChoice(metric, style))}
              />
            </>
          )}

          {open === "animation" && (
            <AnimationTiles
              onPick={(preset) => add(animationChoice(preset))}
              onTry={(preset) => onTry(preset && animationChoice(preset))}
            />
          )}

          {open === "mask" && (
            <>
              <p className="hint">{t("Cuts layers below into a shape or an image")}</p>
              <ShapeTiles onPick={(shape) => add(maskChoice(shape))} onTry={(shape) => onTry(shape && maskChoice(shape))} />
              <button type="button" className="wide-button" onClick={() => maskInput.current?.click()}>
                <FileUp size={16} aria-hidden="true" /> {t("Mask from a picture, GIF or video")}
              </button>
            </>
          )}

          {open === "capture" && (
            <div className="text-presets">
              <button
                type="button"
                className="text-preset"
                onClick={() =>
                  add({
                    type: "capture",
                    seed: {
                      content: {
                        source: "monitor",
                        x: Math.round(window.screen.width / 2 - 120),
                        y: Math.round(window.screen.height / 2 - 120),
                      },
                    },
                  })
                }
              >
                <b>{t("Screen region")}</b>
                <small>{t("Centre of the screen, 240 × 240")}</small>
              </button>
              <button
                type="button"
                className="text-preset"
                onClick={() => add({ type: "capture", seed: { content: { source: "window" } } })}
              >
                <b>{t("Open window")}</b>
                <small>{t("Choose a window…")}</small>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
