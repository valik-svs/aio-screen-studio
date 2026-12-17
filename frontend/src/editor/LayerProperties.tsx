import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import {
  Pause,
  Play,
  Repeat,
  RotateCcw,
  RotateCw,
} from "lucide-react";
import {
  LCD_CANVAS_SIZE,
  readAnimationConfig,
  readCaptureConfig,
  readColorFilter,
  readCorrectionConfig,
  readEffect,
  readMaskConfig,
  type FitMode,
  type LayerScope,
  type ThemeDocument,
  type ThemeLayer,
} from "../themeDocument";
import { METRIC_DEFINITIONS, metricDefinition } from "../telemetry";
import { AVAILABLE_TEXT_VARIABLES } from "../textVariables";
import { isPlayable, SUPPORTED_MEDIA_ACCEPT } from "../mediaManager";
import { RegionPicker, type Region } from "./RegionPicker";
import { isLayerPlaying, restartLayer, setLayerPlaying } from "../playbackClock";
import { captureUnavailableReason, listCaptureWindows, type CaptureWindow } from "../captureManager";
import { t } from "../i18n";

interface Props {
  document: ThemeDocument;
  layer: ThemeLayer;
  onPatchLayer: (patch: Partial<ThemeLayer>) => void;
  onPatchTransform: (patch: Partial<ThemeLayer["transform"]>) => void;
  onPatchContent: (patch: Record<string, unknown>) => void;
  onImportMedia: (file: File) => void;
  onImportMask: (file: File) => void;
}

const SCOPES: { value: LayerScope; label: string }[] = [
  { value: "below-all", label: "All layers below" },
  { value: "below-one", label: "One layer below" },
  { value: "above-all", label: "All layers above" },
  { value: "above-one", label: "One layer above" },
];

const TEXT_VARIABLE_GROUPS = [
  { label: "Time", variables: AVAILABLE_TEXT_VARIABLES.slice(0, 3) },
  { label: "Date", variables: AVAILABLE_TEXT_VARIABLES.slice(3, 8) },
  { label: "CPU", variables: AVAILABLE_TEXT_VARIABLES.slice(8, 11) },
  { label: "GPU", variables: AVAILABLE_TEXT_VARIABLES.slice(11) },
];

const ANIMATION_CONTROLS = {
  matrix: { density: "Columns", scale: "Glyph size", hint: "Falling glyphs with a luminous trail." },
  starfield: { density: "Stars", scale: "Star size", hint: "Stars travel from the centre toward the edges." },
  waves: { density: "Wave lines", scale: "Wave height", hint: "Fine lines drift across the display." },
  bars: { density: "Bars", scale: "Bar height", hint: "Animated columns can follow system audio bands." },
  orbit: { density: "Particles", scale: "Orbit radius", hint: "Particles revolve on layered circular paths." },
  ripples: { density: "Rings", scale: "Ripple size", hint: "Soft rings expand out from the centre." },
  aurora: { density: "Ribbons", scale: "Ribbon width", hint: "Layered ribbons flow across the display." },
} as const;

/**
 * Play, restart, loop and speed for anything with a timeline.
 *
 * Shared because a mask can be a GIF or a video too: it used to be written into
 * the media panel alone, so an animated mask had no way to be paused, looped or
 * slowed down.
 */
function PlaybackControls({
  layer,
  playing,
  setPlaying,
  onPatchContent,
}: {
  layer: ThemeLayer;
  playing: boolean;
  setPlaying: (value: boolean) => void;
  onPatchContent: (patch: Record<string, unknown>) => void;
}) {
  // A media layer keeps its kind in `kind`, a mask in `assetKind`; either way
  // the file extension settles it.
  const assetPath = String(layer.content.assetPath ?? "");
  const kind = String(layer.content.kind ?? layer.content.assetKind ?? "image");
  if (!isPlayable(assetPath, kind)) return null;

  return (
    <>
      <span className="group-title">{t("Playback")}</span>
      <div className="icon-row">
        <button
          type="button"
          className="icon-action"
          aria-label={playing ? t("Pause playback") : t("Play")}
          title={playing ? t("Playing — click to pause") : t("Paused — click to play")}
          onClick={() => {
            setLayerPlaying(layer.id, !playing);
            setPlaying(!playing);
          }}
        >
          {playing ? <Pause size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
        </button>
        <button
          type="button"
          className="icon-action"
          aria-label={t("Restart from the first frame")}
          title={t("Restart")}
          onClick={() => restartLayer(layer.id)}
        >
          <RotateCcw size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={`icon-action${layer.content.loop !== false ? " icon-action-on" : ""}`}
          aria-label={t("Loop")}
          title={layer.content.loop !== false ? t("Looping") : t("Stops on the last frame")}
          onClick={() => onPatchContent({ loop: layer.content.loop === false })}
        >
          <Repeat size={15} aria-hidden="true" />
        </button>
      </div>
      <Slider
        label="Speed"
        value={Number(layer.content.speed ?? 1)}
        min={0.25}
        max={4}
        step={0.05}
        format={(value) => `${value.toFixed(2)}×`}
        onChange={(speed) => onPatchContent({ speed })}
      />
    </>
  );
}

function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  onChange,
}: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange: (value: number) => void;
}) {
  return (
    <label className="field">
      <span>{t(label)}</span>
      <input
        type="number"
        value={Number.isFinite(value) ? value : 0}
        min={min}
        max={max}
        step={step}
        onChange={(event) => {
          const next = Number(event.currentTarget.value);
          if (Number.isFinite(next)) onChange(next);
        }}
      />
    </label>
  );
}

function Slider({
  label,
  value,
  min,
  max,
  step,
  format,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format?: (value: number) => string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="slider-field">
      <span>{t(label)}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.currentTarget.value))}
      />
      <output>{format ? format(value) : value.toFixed(2)}</output>
    </label>
  );
}

/** The scope switch shared by masks and corrections. */
function ScopeFields({
  document: theme,
  layer,
  scope,
  targetId,
  onPatchContent,
}: {
  document: ThemeDocument;
  layer: ThemeLayer;
  scope: LayerScope;
  targetId: string;
  onPatchContent: (patch: Record<string, unknown>) => void;
}) {
  const index = theme.layers.findIndex((item) => item.id === layer.id);
  const drawn = (candidates: ThemeLayer[]) =>
    candidates.filter((item) => item.type !== "mask" && item.type !== "correction");
  const options = scope.startsWith("below")
    ? drawn(theme.layers.slice(0, Math.max(0, index))).reverse()
    : drawn(theme.layers.slice(index + 1));

  return (
    <>
      <label className="field">
        <span>{t("Scope")}</span>
        <select value={scope} onChange={(event) => onPatchContent({ scope: event.currentTarget.value })}>
          {SCOPES.map((option) => (
            <option key={option.value} value={option.value}>
              {t(option.label)}
            </option>
          ))}
        </select>
      </label>
      {(scope === "below-one" || scope === "above-one") &&
        (options.length > 0 ? (
          <label className="field">
            <span>{t("Target layer")}</span>
            <select value={targetId} onChange={(event) => onPatchContent({ targetId: event.currentTarget.value })}>
              <option value="">{t("Choose a layer…")}</option>
              {options.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p className="hint">{t("No layer on that side yet.")}</p>
        ))}
    </>
  );
}

export function LayerProperties({
  document: theme,
  layer,
  onPatchLayer,
  onPatchTransform,
  onPatchContent,
  onImportMedia,
  onImportMask,
}: Props) {
  const [captureWindows, setCaptureWindows] = useState<CaptureWindow[]>([]);
  const [pickerSnapshot, setPickerSnapshot] = useState<{ bounds: Region; payload: ArrayBuffer } | null>(null);
  const [pickerBusy, setPickerBusy] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  // Playback lives outside the document: it is a view of the layer, not part of it.
  const [playing, setPlaying] = useState(() => isLayerPlaying(layer.id));
  useEffect(() => setPlaying(isLayerPlaying(layer.id)), [layer.id]);

  // Whether the layer has something to place yet. Types that always carry
  // content of their own — text, metrics, animation — are ready immediately.
  const hasSource = (() => {
    if (layer.type === "media") return Boolean(layer.content.assetPath);
    if (layer.type === "mask") return Boolean(readMaskConfig(layer.content).source);
    if (layer.type === "capture") return Boolean(readCaptureConfig(layer.content).source);
    return true;
  })();

  async function openRegionPicker() {
    if (pickerBusy) return;
    setPickerBusy(true);
    setPickerError(null);
    let began = false;
    try {
      const bounds = await invoke<Region>("screen_bounds");
      await invoke("begin_region_picker");
      began = true;
      const payload = await invoke<ArrayBuffer>("capture_source_frame", {
        request: {
          kind: "monitor",
          window_id: "",
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          picker: true,
        },
      });
      // The overlay must already cover the webview when the native window is
      // shown again; otherwise the editor flashes over the captured desktop.
      flushSync(() => setPickerSnapshot({ bounds, payload }));
      await invoke("show_region_picker");
    } catch {
      if (began) await invoke("end_region_picker").catch(() => {});
      setPickerSnapshot(null);
      setPickerError("The screen could not be captured.");
    } finally {
      setPickerBusy(false);
    }
  }

  async function closeRegionPicker() {
    await invoke("end_region_picker").catch(() => {});
    setPickerSnapshot(null);
  }

  function usePickedRegion(region: Region) {
    // Fit the selected desktop rectangle inside the square LCD without
    // stretching it. Keep a small margin and one undo step for both edits.
    const available = LCD_CANVAS_SIZE - 40;
    const scale = Math.min(available / region.width, available / region.height);
    const width = Math.max(1, Math.round(region.width * scale));
    const height = Math.max(1, Math.round(region.height * scale));
    onPatchLayer({
      content: { ...layer.content, ...region },
      transform: {
        ...layer.transform,
        x: Math.round((LCD_CANVAS_SIZE - width) / 2),
        y: Math.round((LCD_CANVAS_SIZE - height) / 2),
        width,
        height,
        fit: "contain",
      },
    });
  }


  return (
    <section className="properties" aria-label={t("Layer properties")}>
      <header className="properties-header">
        <input
          className="layer-name-input"
          aria-label={t("Name")}
          value={layer.name}
          maxLength={120}
          onChange={(event) => onPatchLayer({ name: event.currentTarget.value })}
        />
      </header>

      <div className="properties-body">

        {layer.type === "text" && (
          <div className="properties-group">
            <span className="group-title">{t("Text")}</span>
            <textarea
              rows={3}
              maxLength={1000}
              value={String(layer.content.text ?? "")}
              onChange={(event) => onPatchContent({ text: event.currentTarget.value })}
            />
            <div className="field-grid">
              <label className="field">
                <span>{t("Font Family")}</span>
                <select
                  value={String(layer.content.fontFamily ?? "Segoe UI, sans-serif")}
                  onChange={(event) => onPatchContent({ fontFamily: event.currentTarget.value })}
                >
                  <option value="Segoe UI, sans-serif">Segoe UI</option>
                  <option value="Arial, sans-serif">Arial</option>
                  <option value="Impact, fantasy">Impact</option>
                  <option value="Consolas, monospace">Consolas</option>
                  <option value="Georgia, serif">Georgia</option>
                </select>
              </label>
              <NumberField
                label="Size"
                value={Number(layer.content.fontSize ?? 28)}
                min={8}
                onChange={(fontSize) => onPatchContent({ fontSize })}
              />
            </div>
            <div className="inline-row">
              <label className="field colour-field">
                <span>{t("Color")}</span>
                <input
                  type="color"
                  value={String(layer.content.color ?? "#ffffff")}
                  onChange={(event) => onPatchContent({ color: event.currentTarget.value })}
                />
              </label>
              <div className="toggle-group">
                <button
                  type="button"
                  aria-pressed={layer.content.bold === true}
                  onClick={() => onPatchContent({ bold: layer.content.bold !== true })}
                >
                  B
                </button>
                <button
                  type="button"
                  aria-pressed={layer.content.italic === true}
                  style={{ fontStyle: "italic" }}
                  onClick={() => onPatchContent({ italic: layer.content.italic !== true })}
                >
                  I
                </button>
              </div>
              <div className="toggle-group">
                {(["left", "center", "right"] as const).map((align) => (
                  <button
                    key={align}
                    type="button"
                    aria-pressed={(layer.content.align ?? "center") === align}
                    onClick={() => onPatchContent({ align })}
                  >
                    {align === "left" ? "L" : align === "center" ? "C" : "R"}
                  </button>
                ))}
              </div>
            </div>
            {/* Fifteen chips took more room than everything else in the panel
                put together, and most of the time nothing is being inserted.
                Folded away, with the list one click from the text it goes into. */}
            <details className="disclosure">
              <summary>{t("Insert a variable")}</summary>
              <div className="variable-groups">
                {TEXT_VARIABLE_GROUPS.map((group) => (
                  <div className="variable-group" key={group.label}>
                    <span className="variable-group-title">{t(group.label)}</span>
                    <div className="variable-options">
                      {group.variables.map((variable) => (
                        <button
                          key={variable.variable}
                          type="button"
                          className="variable-option"
                          title={`${t(variable.label)} — ${variable.example}`}
                          onClick={() => onPatchContent({ text: `${String(layer.content.text ?? "")}${variable.variable}` })}
                        >
                          <span>{t(variable.label)}</span>
                          <code>{variable.variable}</code>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </details>
          </div>
        )}

        {layer.type === "media" && (
          <div className="properties-group">
            <span className="group-title">{t("Source")}</span>
            <div className="source-row">
              <code>{String(layer.content.assetPath ?? "") || t("No file chosen")}</code>
              <label className="file-button">
                {t("Choose file…")}
                <input
                  type="file"
                  accept={SUPPORTED_MEDIA_ACCEPT}
                  hidden
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (file) onImportMedia(file);
                  }}
                />
              </label>
            </div>

            <PlaybackControls
              layer={layer}
              playing={playing}
              setPlaying={setPlaying}
              onPatchContent={onPatchContent}
            />

            {/* An effect acts on the source, so offering one before a file is
                chosen is offering to alter nothing. */}
            {hasSource && (
            <>
            <span className="group-title">{t("Layer effects")}</span>
            <div className="inline-row">
              <button
                type="button"
                className={`pill${readEffect(layer.content, "glitch").enabled ? " pill-on" : ""}`}
                onClick={() =>
                  onPatchContent({
                    effects: {
                      ...(layer.content.effects as Record<string, unknown> | undefined),
                      glitch: {
                        ...readEffect(layer.content, "glitch"),
                        enabled: !readEffect(layer.content, "glitch").enabled,
                      },
                    },
                  })
                }
              >
                {t("Glitch")}
              </button>
              <button
                type="button"
                className={`pill${readColorFilter(layer.content).enabled ? " pill-on" : ""}`}
                onClick={() =>
                  onPatchContent({
                    colorFilter: {
                      ...readColorFilter(layer.content),
                      enabled: !readColorFilter(layer.content).enabled,
                    },
                  })
                }
              >
                {t("Colour filter")}
              </button>
            </div>
            {readEffect(layer.content, "glitch").enabled && (
              <Slider
                label="Amount"
                value={readEffect(layer.content, "glitch").amount}
                min={0.05}
                max={1}
                step={0.05}
                format={(value) => `${Math.round(value * 100)}%`}
                onChange={(amount) =>
                  onPatchContent({
                    effects: {
                      ...(layer.content.effects as Record<string, unknown> | undefined),
                      glitch: { ...readEffect(layer.content, "glitch"), amount },
                    },
                  })
                }
              />
            )}
            {readColorFilter(layer.content).enabled && (
              <div className="inline-row">
                <label className="field colour-field">
                  <span>{t("Colour filter tint")}</span>
                  <input
                    type="color"
                    value={readColorFilter(layer.content).color}
                    onChange={(event) =>
                      onPatchContent({
                        colorFilter: { ...readColorFilter(layer.content), color: event.currentTarget.value },
                      })
                    }
                  />
                </label>
                <Slider
                  label="Strength"
                  value={readColorFilter(layer.content).amount}
                  min={0.05}
                  max={1}
                  step={0.05}
                  format={(value) => `${Math.round(value * 100)}%`}
                  onChange={(amount) =>
                    onPatchContent({ colorFilter: { ...readColorFilter(layer.content), amount } })
                  }
                />
              </div>
            )}
            </>
            )}
          </div>
        )}

        {layer.type === "metrics" && (
          <div className="properties-group">
            <span className="group-title">{t("Metric")}</span>
            <label className="field">
              <span>{t("Metric source")}</span>
              <select
                value={String(layer.content.metric ?? "cpu_usage")}
                onChange={(event) => {
                  const definition = metricDefinition(event.currentTarget.value);
                  onPatchContent({ metric: definition.key, min: definition.min, max: definition.max });
                }}
              >
                {METRIC_DEFINITIONS.map((definition) => (
                  <option key={definition.key} value={definition.key}>
                    {t(definition.label)} ({definition.unit})
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>{t("Indicator")}</span>
              <select
                value={String(layer.content.style ?? "circular")}
                onChange={(event) => {
                  const style = event.currentTarget.value;
                  onPatchContent({ style, thickness: style === "graph" || style === "oscilloscope" ? 3 : 14 });
                }}
              >
                <option value="circular">{t("Circular")}</option>
                <option value="bar">{t("Bar")}</option>
                <option value="graph">{t("Graph")}</option>
                <option value="oscilloscope">{t("Oscilloscope")}</option>
              </select>
            </label>
            <details className="metric-scale disclosure">
              <summary>{t("Sensor scale (advanced)")}</summary>
              <p className="hint">
                {t("Leave the sensor's normal range unless you want to zoom in on a narrower band.")}
              </p>
              <div className="field-grid">
                <NumberField label="Minimum" value={Number(layer.content.min ?? 0)} onChange={(min) => onPatchContent({ min })} />
                <NumberField label="Maximum" value={Number(layer.content.max ?? 100)} onChange={(max) => onPatchContent({ max })} />
              </div>
              <button
                type="button"
                className="pill"
                onClick={() => {
                  const definition = metricDefinition(String(layer.content.metric ?? "cpu_usage"));
                  onPatchContent({ min: definition.min, max: definition.max });
                }}
              >
                {t("Back to the sensor's own range")}
              </button>
            </details>
            <div className="metric-colors">
              <label className="field colour-field">
                <span>{t(["graph", "oscilloscope"].includes(String(layer.content.style)) ? "Line" : "Fill")}</span>
                <input
                  type="color"
                  value={String(layer.content.color ?? "#5b8cff")}
                  onChange={(event) => onPatchContent({ color: event.currentTarget.value })}
                />
              </label>
              <label className="field colour-field">
                <span>{t(["graph", "oscilloscope"].includes(String(layer.content.style)) ? "Guide" : "Track")}</span>
                <input
                  type="color"
                  value={String(layer.content.track ?? "#1d2430")}
                  onChange={(event) => onPatchContent({ track: event.currentTarget.value })}
                />
              </label>
            </div>
            <Slider
              label={["graph", "oscilloscope"].includes(String(layer.content.style)) ? "Stroke width" : "Thickness"}
              value={Number(layer.content.thickness ?? 14)}
              min={1}
              max={["graph", "oscilloscope"].includes(String(layer.content.style)) ? 8 : 60}
              step={1}
              format={(value) => `${Math.round(value)} px`}
              onChange={(thickness) => onPatchContent({ thickness })}
            />
            {["graph", "oscilloscope"].includes(String(layer.content.style)) && (
              <Slider
                label="History"
                value={Number(layer.content.historySeconds ?? 60)}
                min={10}
                max={120}
                step={5}
                format={(value) => `${Math.round(value)} s`}
                onChange={(historySeconds) => onPatchContent({ historySeconds })}
              />
            )}
            <span className="group-title">{t("Digits")}</span>
            <div className="inline-row">
              <button
                type="button"
                className={`pill${layer.content.showValue !== false ? " pill-on" : ""}`}
                onClick={() => onPatchContent({ showValue: layer.content.showValue === false })}
              >
                {layer.content.showValue !== false ? t("Value shown") : t("Value hidden")}
              </button>
              <button
                type="button"
                className={`pill${layer.content.showUnit !== false ? " pill-on" : ""}`}
                disabled={layer.content.showValue === false}
                onClick={() => onPatchContent({ showUnit: layer.content.showUnit === false })}
              >
                {t("Unit")}
              </button>
            </div>
            {layer.content.showValue !== false && (
              <div className="field-grid">
                <NumberField
                  label="Decimals"
                  value={Number(layer.content.decimals ?? 0)}
                  min={0}
                  max={2}
                  onChange={(decimals) => onPatchContent({ decimals })}
                />
                <NumberField
                  label="Digit size"
                  value={Number(layer.content.valueSize ?? 0)}
                  min={0}
                  max={72}
                  onChange={(valueSize) => onPatchContent({ valueSize })}
                />
              </div>
            )}
          </div>
        )}

        {layer.type === "mask" && (() => {
          const mask = readMaskConfig(layer.content);
          return (
            <div className="properties-group">
              <span className="group-title">{t("Step 1 · source")}</span>
              <div className="inline-row">
                <button
                  type="button"
                  className={`pill${mask.source === "shape" ? " pill-on" : ""}`}
                  onClick={() => onPatchContent({ source: "shape" })}
                >
                  {t("Shape")}
                </button>
                <label className={`file-button${mask.source === "file" ? " file-button-on" : ""}`}>
                  {t("File…")}
                  <input
                    type="file"
                    accept={SUPPORTED_MEDIA_ACCEPT}
                    hidden
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0];
                      event.currentTarget.value = "";
                      if (file) onImportMask(file);
                    }}
                  />
                </label>
              </div>

              {mask.source === "shape" && (
                <>
                  <span className="group-title">{t("Step 2 · shape")}</span>
                  <div className="inline-row">
                    {(
                      [
                        ["circle", "Circle"],
                        ["rectangle", "Rectangle"],
                        ["triangle", "Triangle"],
                        ["polygon", "Polygon"],
                        ["star", "Star"],
                      ] as const
                    ).map(([shape, label]) => (
                      <button
                        key={shape}
                        type="button"
                        className={`pill${mask.shape === shape ? " pill-on" : ""}`}
                        onClick={() => onPatchContent({ shape })}
                      >
                        {t(label)}
                      </button>
                    ))}
                  </div>
                  {mask.shape === "rectangle" && (
                    <Slider
                      label="Radius"
                      value={mask.radius}
                      min={0}
                      max={1}
                      step={0.05}
                      format={(value) => `${Math.round(value * 100)}%`}
                      onChange={(radius) => onPatchContent({ radius })}
                    />
                  )}
                  {(mask.shape === "polygon" || mask.shape === "star") && (
                    <Slider
                      label={mask.shape === "star" ? "Points" : "Corners"}
                      value={mask.points}
                      min={3}
                      max={12}
                      step={1}
                      format={(value) => String(Math.round(value))}
                      onChange={(points) => onPatchContent({ points: Math.round(points) })}
                    />
                  )}
                  {mask.shape === "star" && (
                    <Slider
                      label="Notch depth"
                      value={mask.innerRadius}
                      min={0.1}
                      max={0.9}
                      step={0.05}
                      format={(value) => `${Math.round(value * 100)}%`}
                      onChange={(innerRadius) => onPatchContent({ innerRadius })}
                    />
                  )}
                  <Slider
                    label="Softness"
                    value={mask.softness}
                    min={0}
                    max={1}
                    step={0.05}
                    format={(value) => `${Math.round(value * 100)}%`}
                    onChange={(softness) => onPatchContent({ softness })}
                  />
                </>
              )}

              {mask.source === "file" && (
                <>
                  <p className="hint">
                    <code>{mask.assetPath || t("No file chosen")}</code>
                  </p>
                  <PlaybackControls
                    layer={layer}
                    playing={playing}
                    setPlaying={setPlaying}
                    onPatchContent={onPatchContent}
                  />
                  <span className="group-title">{t("Read the image as")}</span>
                  <div className="inline-row">
                    <button
                      type="button"
                      className={`pill${mask.channel === "luminance" ? " pill-on" : ""}`}
                      title={t("White is kept, black is hidden. Use this for a mask drawn in an image editor.")}
                      onClick={() => onPatchContent({ channel: "luminance" })}
                    >
                      {t("Brightness")}
                    </button>
                    <button
                      type="button"
                      className={`pill${mask.channel === "alpha" ? " pill-on" : ""}`}
                      title={t("Uses the file's own transparency. Use this for a PNG with a cut-out.")}
                      onClick={() => onPatchContent({ channel: "alpha" })}
                    >
                      {t("Transparency")}
                    </button>
                  </div>
                  <Slider
                    label="Softness"
                    value={mask.softness}
                    min={0}
                    max={1}
                    step={0.05}
                    format={(value) => `${Math.round(value * 100)}%`}
                    onChange={(softness) => onPatchContent({ softness })}
                  />
                </>
              )}

              {mask.source && (
                <>
                  <span className="group-title">{t("Step 3 · what it masks")}</span>
                  <ScopeFields
                    document={theme}
                    layer={layer}
                    scope={mask.scope}
                    targetId={mask.targetId}
                    onPatchContent={onPatchContent}
                  />
                  <button
                    type="button"
                    className={`pill${mask.invert ? " pill-on" : ""}`}
                    onClick={() => onPatchContent({ invert: !mask.invert })}
                  >
                    {mask.invert ? t("Inverted") : t("Invert")}
                  </button>
                </>
              )}
            </div>
          );
        })()}

        {layer.type === "correction" && (() => {
          const correction = readCorrectionConfig(layer.content);
          return (
            <div className="properties-group">
              <span className="group-title">{t("Correction")}</span>
              <Slider label="Brightness" value={correction.brightness} min={0} max={2} step={0.05} onChange={(brightness) => onPatchContent({ brightness })} />
              <Slider label="Contrast" value={correction.contrast} min={0} max={2} step={0.05} onChange={(contrast) => onPatchContent({ contrast })} />
              <Slider label="Saturation" value={correction.saturation} min={0} max={2} step={0.05} onChange={(saturation) => onPatchContent({ saturation })} />
              <Slider
                label="Hue"
                value={correction.hue}
                min={-180}
                max={180}
                step={1}
                format={(value) => `${Math.round(value)}°`}
                onChange={(hue) => onPatchContent({ hue })}
              />
              <span className="group-title">{t("What it corrects")}</span>
              <ScopeFields
                document={theme}
                layer={layer}
                scope={correction.scope}
                targetId={correction.targetId}
                onPatchContent={onPatchContent}
              />
            </div>
          );
        })()}

        {layer.type === "animation" && (() => {
          const animation = readAnimationConfig(layer.content);
          const controls = ANIMATION_CONTROLS[animation.preset];
          return (
            <div className="properties-group">
              <span className="group-title">{t("Animation")}</span>
              <label className="field">
                <span>{t("Preset")}</span>
                <select value={animation.preset} onChange={(event) => {
                  const preset = event.currentTarget.value;
                  onPatchContent({ preset, reaction: preset !== "bars" && animation.reaction === "spectrum" ? "volume" : animation.reaction });
                }}>
                  <optgroup label={t("Digital")}>
                    <option value="matrix">{t("Matrix")}</option>
                    <option value="starfield">{t("Starfield")}</option>
                    <option value="bars">{t("Bars")}</option>
                  </optgroup>
                  <optgroup label={t("Geometric")}>
                    <option value="orbit">{t("Orbit")}</option>
                    <option value="ripples">{t("Ripples")}</option>
                  </optgroup>
                  <optgroup label={t("Ambient")}>
                    <option value="waves">{t("Waves")}</option>
                    <option value="aurora">{t("Aurora")}</option>
                  </optgroup>
                </select>
              </label>
              <p className="hint animation-hint">{t(controls.hint)}</p>
              <label className="field colour-field animation-color">
                <span>{t("Color")}</span>
                <input
                  type="color"
                  value={animation.color}
                  onChange={(event) => onPatchContent({ color: event.currentTarget.value })}
                />
              </label>
              <Slider
                label={controls.density}
                value={animation.density}
                min={0.1}
                max={1}
                step={0.05}
                format={(value) => `${Math.round(value * 100)}%`}
                onChange={(density) => onPatchContent({ density })}
              />
              <Slider
                label={controls.scale}
                value={animation.scale}
                min={0.5}
                max={2}
                step={0.05}
                format={(value) => `${value.toFixed(2)}×`}
                onChange={(scale) => onPatchContent({ scale })}
              />
              <Slider
                label="Speed"
                value={animation.speed}
                min={0.25}
                max={4}
                step={0.05}
                format={(value) => `${value.toFixed(2)}×`}
                onChange={(speed) => onPatchContent({ speed })}
              />
              <div className="toggle-group animation-direction" aria-label={t("Direction")}>
                {(["forward", "reverse"] as const).map((direction) => (
                  <button
                    key={direction}
                    type="button"
                    aria-pressed={animation.direction === direction}
                    onClick={() => onPatchContent({ direction })}
                  >
                    {t(direction === "forward" ? "Forward" : "Reverse")}
                  </button>
                ))}
              </div>
              <label className="field">
                <span>{t("Audio reaction")}</span>
                <select
                  value={animation.audioSource}
                  onChange={(event) => onPatchContent({ audioSource: event.currentTarget.value })}
                >
                  <option value="none">{t("No sound — steady animation")}</option>
                  <option value="system">{t("System output (everything playing)")}</option>
                </select>
              </label>
              {animation.audioSource === "system" && (
                <div className="inline-row">
                  {(["volume", "pulse", ...(animation.preset === "bars" ? ["spectrum" as const] : [])] as const).map((reaction) => (
                    <button
                      key={reaction}
                      type="button"
                      className={`pill${animation.reaction === reaction ? " pill-on" : ""}`}
                      onClick={() => onPatchContent({ reaction })}
                    >
                      {t(reaction === "volume" ? "Volume" : reaction === "pulse" ? "Pulse" : "Spectrum")}
                    </button>
                  ))}
                </div>
              )}
              {animation.audioSource === "system" && (
                <Slider
                  label="Sensitivity"
                  value={animation.audioSensitivity}
                  min={0.5}
                  max={2}
                  step={0.05}
                  format={(value) => `${value.toFixed(2)}×`}
                  onChange={(audioSensitivity) => onPatchContent({ audioSensitivity })}
                />
              )}
            </div>
          );
        })()}

        {layer.type === "capture" && (() => {
          const capture = readCaptureConfig(layer.content);
          const unavailable = captureUnavailableReason(layer.id);
          return (
            <div className="properties-group">
              <span className="group-title">{t("Desktop source")}</span>
              <div className="inline-row">
                <button
                  type="button"
                  className={`pill${capture.source === "monitor" ? " pill-on" : ""}`}
                  onClick={() => onPatchContent({ source: "monitor" })}
                >
                  {t("Screen region")}
                </button>
                <button
                  type="button"
                  className={`pill${capture.source === "window" ? " pill-on" : ""}`}
                  onClick={async () => {
                    setCaptureWindows(await listCaptureWindows());
                    onPatchContent({ source: "window" });
                  }}
                >
                  {t("Open window")}
                </button>
              </div>

              {capture.source === "window" && (
                <>
                  <label className="field">
                    <span>{t("Window")}</span>
                    <select
                      value={capture.windowId}
                      onChange={(event) => {
                        const windowId = event.currentTarget.value;
                        const title = captureWindows.find((item) => item.id === windowId)?.title ?? "";
                        onPatchContent({ windowId, windowTitle: title });
                      }}
                    >
                      <option value="">{t("Choose a window…")}</option>
                      {captureWindows.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title}
                        </option>
                      ))}
                      {capture.windowId && !captureWindows.some((item) => item.id === capture.windowId) && (
                        <option value={capture.windowId}>{capture.windowTitle || t("Window")}</option>
                      )}
                    </select>
                  </label>
                  <button type="button" className="pill" onClick={async () => setCaptureWindows(await listCaptureWindows())}>
                    {t("Refresh the list")}
                  </button>
                </>
              )}

              {capture.source === "monitor" && (
                <>
                  {/* Named apart from the layer's own X, Y, width and height:
                      the panel showed two identical sets of four and nothing
                      said which moved the layer and which chose the area. */}
                  <p className="hint">{t("The area of the desktop to copy.")}</p>
                  <div className="field-grid">
                    <NumberField label="Left" value={capture.x} onChange={(x) => onPatchContent({ x })} />
                    <NumberField label="Top" value={capture.y} onChange={(y) => onPatchContent({ y })} />
                    <NumberField label="Region width" value={capture.width} min={16} onChange={(width) => onPatchContent({ width })} />
                    <NumberField label="Region height" value={capture.height} min={16} onChange={(height) => onPatchContent({ height })} />
                  </div>
                  <div className="inline-row">
                    <button
                      type="button"
                      className="pill"
                      onClick={() =>
                        onPatchContent({
                          width: 240,
                          height: 240,
                          x: Math.round(window.screen.width / 2 - 120),
                          y: Math.round(window.screen.height / 2 - 120),
                        })
                      }
                    >
                      {t("Centre of the screen, 240 × 240")}
                    </button>
                    <button type="button" className="pill" disabled={pickerBusy} onClick={() => void openRegionPicker()}>
                      {pickerBusy ? t("Preparing picker…") : t("Pick a region…")}
                    </button>
                  </div>
                  {pickerError && <p className="warning">{t(pickerError)}</p>}
                  {pickerSnapshot && (
                    <RegionPicker
                      bounds={pickerSnapshot.bounds}
                      payload={pickerSnapshot.payload}
                      onClose={() => void closeRegionPicker()}
                      onPick={usePickedRegion}
                    />
                  )}
                </>
              )}

              {capture.source && (
                <Slider
                  label="Frames"
                  value={capture.fps}
                  min={1}
                  max={30}
                  step={1}
                  format={(value) => `${Math.round(value)}/s`}
                  onChange={(fps) => onPatchContent({ fps })}
                />
              )}

              {unavailable && <p className="warning">{t("App not started")}</p>}
            </div>
          );
        })()}

        {/* Geometry places a source inside the layer box, so it only means
            something once there is a source. A media layer with no file, or a
            mask or capture with no source picked, offered a width and a height
            for nothing to be inside — the panel asks what the layer shows first.

            A correction layer never shows geometry at all: applyCorrection works
            on whole target surfaces chosen by its scope and never reads the
            transform, so position, size, rotation and opacity did nothing. */}
        {layer.type !== "correction" && hasSource && (
        <div className="properties-group">
          <span className="group-title">{t(layer.type === "capture" ? "Position on LCD" : "Transform")}</span>
          <div className="field-grid">
            <NumberField label="X" value={layer.transform.x} onChange={(x) => onPatchTransform({ x })} />
            <NumberField label="Y" value={layer.transform.y} onChange={(y) => onPatchTransform({ y })} />
            <NumberField label="Width" value={layer.transform.width} min={1} onChange={(width) => onPatchTransform({ width })} />
            <NumberField label="Height" value={layer.transform.height} min={1} onChange={(height) => onPatchTransform({ height })} />
          </div>
          <button
            type="button"
            className="pill"
            onClick={() =>
              onPatchTransform({
                x: Math.round((LCD_CANVAS_SIZE - layer.transform.width) / 2),
                y: Math.round((LCD_CANVAS_SIZE - layer.transform.height) / 2),
              })
            }
          >
            {t("Centre on the canvas")}
          </button>
          <div className="rotation-row">
            <Slider
              label="Rotation"
              value={layer.transform.rotation}
              min={-180}
              max={180}
              step={1}
              format={(value) => `${Math.round(value)}°`}
              onChange={(rotation) => onPatchTransform({ rotation })}
            />
            <button
              type="button"
              className="icon-action"
              aria-label={t("Rotate −90°")}
              title={t("Rotate −90°")}
              onClick={() => onPatchTransform({ rotation: ((layer.transform.rotation - 90 + 540) % 360) - 180 })}
            >
              <RotateCcw size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-action"
              aria-label={t("Reset rotation")}
              title={t("Reset rotation")}
              disabled={layer.transform.rotation === 0}
              onClick={() => onPatchTransform({ rotation: 0 })}
            >
              {/* Spelled out rather than drawn: three arrows in a row read as
                  three rotations, and the one in the middle has to say that it
                  is the way back to none. */}
              <span className="icon-action-label">0°</span>
            </button>
            <button
              type="button"
              className="icon-action"
              aria-label={t("Rotate 90°")}
              title={t("Rotate 90°")}
              onClick={() => onPatchTransform({ rotation: ((layer.transform.rotation + 90 + 540) % 360) - 180 })}
            >
              <RotateCw size={15} aria-hidden="true" />
            </button>
          </div>
          <Slider
            label="Opacity"
            value={layer.transform.opacity}
            min={0}
            max={1}
            step={0.01}
            format={(value) => `${Math.round(value * 100)}%`}
            onChange={(opacity) => onPatchTransform({ opacity })}
          />
          {/* Only these three ask fitRect how to place their source inside the
              layer box. On a text, metrics or animation layer the control had
              nothing to act on, which read as "Fit does nothing". */}
          {(layer.type === "media" || layer.type === "capture" || layer.type === "mask") && (
            <label className="field">
              <span>{t("Fit")}</span>
              <select
                value={layer.transform.fit}
                onChange={(event) => onPatchTransform({ fit: event.currentTarget.value as FitMode })}
              >
                <option value="contain">{t("Contain")}</option>
                <option value="cover">{t("Cover")}</option>
                <option value="stretch">{t("Stretch")}</option>
              </select>
            </label>
          )}
        </div>
        )}
      </div>
    </section>
  );
}
