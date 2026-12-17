import { useEffect, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import {
  Activity,
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDown,
  ArrowDownLeft,
  ArrowDownRight,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpLeft,
  ArrowUpRight,
  ChartLine,
  CircleGauge,
  Link2,
  LocateFixed,
  Pause,
  Play,
  RectangleHorizontal,
  Repeat,
  RotateCcw,
  RotateCw,
  Unlink2,
} from "lucide-react";
import { ColorField, ScrubField, Section, Segmented, SliderField } from "./controls";
import {
  LCD_CANVAS_SIZE,
  readAnimationConfig,
  ANIMATION_PRESET_COLORS,
  type AnimationPreset,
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
import { readTextEffects } from "../textEffects";
import { STANDARD_FONTS, fontLabel, useInstalledFonts, useUserFonts, userFontValue, type UserFont } from "../fonts";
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
  /** Opens the settings at the list of fonts the user added. */
  onManageFonts: () => void;
}

const ADD_FONT = "__add-font__";

/**
 * One text effect: a title with its switch, and its fields while it is on.
 * Turning it off keeps the values, so turning it back on finds them again.
 */
function EffectSection({
  title,
  enabled,
  onToggle,
  children,
}: {
  title: string;
  enabled: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div className="properties-group effect-section">
      <div className="effect-header">
        <span className="group-title">{t(title)}</span>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={t(title)}
          className={`switch${enabled ? " switch-on" : ""}`}
          onClick={onToggle}
        >
          <span className="switch-knob" />
        </button>
      </div>
      {enabled && children}
    </div>
  );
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

type AnimationExtra = "color2" | "colorMode" | "trail" | "wind" | "detail";

const ANIMATION_CONTROLS: Record<AnimationPreset, { density: string; scale: string; hint: string; extras?: AnimationExtra[] }> = {
  matrix: { density: "Columns", scale: "Glyph size", hint: "Falling glyphs with a luminous trail." },
  starfield: { density: "Stars", scale: "Star size", hint: "Stars travel from the centre toward the edges." },
  waves: { density: "Wave lines", scale: "Wave height", hint: "Fine lines drift across the display." },
  bars: { density: "Bars", scale: "Bar height", hint: "Animated columns can follow system audio bands." },
  orbit: { density: "Particles", scale: "Orbit radius", hint: "Particles revolve on layered circular paths." },
  ripples: { density: "Rings", scale: "Ripple size", hint: "Soft rings expand out from the centre." },
  aurora: { density: "Ribbons", scale: "Ribbon width", hint: "Layered ribbons flow across the display." },
  lava: { density: "Blobs", scale: "Blob size", hint: "A lava lamp: blobs merge when they meet and part again.", extras: ["color2", "colorMode", "detail"] },
  harmonograph: { density: "Line length", scale: "Figure size", hint: "Two pendulums draw a looping figure that slowly changes.", extras: ["color2", "colorMode", "trail"] },
  life: { density: "Starting cells", scale: "Cell size", hint: "Conway's Game of Life; it reseeds itself when it settles.", extras: ["color2", "colorMode", "trail"] },
  boids: { density: "Birds", scale: "Bird size", hint: "A flock that keeps apart, lines up and stays together.", extras: ["color2", "colorMode", "trail", "wind"] },
  snow: { density: "Flakes", scale: "Flake size", hint: "Snowflakes drifting down and swaying.", extras: ["color2", "colorMode", "wind"] },
};

const ALIGNMENTS = [
  { x: 0, y: 0, label: "Top left", Icon: ArrowUpLeft },
  { x: 1, y: 0, label: "Top centre", Icon: ArrowUp },
  { x: 2, y: 0, label: "Top right", Icon: ArrowUpRight },
  { x: 0, y: 1, label: "Middle left", Icon: ArrowLeft },
  { x: 1, y: 1, label: "Centre on the screen", Icon: LocateFixed },
  { x: 2, y: 1, label: "Middle right", Icon: ArrowRight },
  { x: 0, y: 2, label: "Bottom left", Icon: ArrowDownLeft },
  { x: 1, y: 2, label: "Bottom centre", Icon: ArrowDown },
  { x: 2, y: 2, label: "Bottom right", Icon: ArrowDownRight },
] as const;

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
      <SliderField
        label="Speed"
        value={Number(layer.content.speed ?? 1)}
        min={0.25}
        max={4}
        step={0.05}
        decimals={2}
        unit="×"
        defaultValue={1}
        onChange={(speed) => onPatchContent({ speed })}
      />
    </>
  );
}

/** Theme colours, offered first in every colour picker of the theme. */
function themeColors(theme: ThemeDocument): string[] {
  const colors: string[] = [];
  for (const layer of theme.layers) {
    const filter = readColorFilter(layer.content);
    for (const value of [layer.content.color, layer.content.track, filter.enabled ? filter.color : null]) {
      if (typeof value === "string" && value.startsWith("#")) colors.push(value);
    }
  }
  return colors;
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
  onManageFonts,
}: Props) {
  const userFonts = useUserFonts();
  const [captureWindows, setCaptureWindows] = useState<CaptureWindow[]>([]);
  const [pickerSnapshot, setPickerSnapshot] = useState<{ bounds: Region; payload: ArrayBuffer } | null>(null);
  const [pickerBusy, setPickerBusy] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const palette = themeColors(theme);
  // Whether width and height change together. A view setting, not part of the
  // theme; a round dial is always kept square by the canvas anyway.
  const [aspectLocked, setAspectLocked] = useState(false);
  function resize(side: "width" | "height", size: number): Partial<ThemeLayer["transform"]> {
    if (!aspectLocked) return { [side]: size };
    const { width, height } = layer.transform;
    const ratio = width / Math.max(1, height);
    return side === "width"
      ? { width: size, height: Math.max(1, Math.round(size / ratio)) }
      : { height: size, width: Math.max(1, Math.round(size * ratio)) };
  }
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
                <FontSelect
                  value={String(layer.content.fontFamily ?? "Segoe UI, sans-serif")}
                  userFonts={userFonts}
                  onChange={(fontFamily) => onPatchContent({ fontFamily })}
                  onManageFonts={onManageFonts}
                />
              </label>
              <ScrubField
                label="Size"
                value={Number(layer.content.fontSize ?? 28)}
                min={8}
                max={320}
                unit="px"
                onChange={(fontSize) => onPatchContent({ fontSize })}
              />
            </div>
            <div className="inline-row">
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
                    aria-label={t(align === "left" ? "Align left" : align === "center" ? "Align centre" : "Align right")}
                    title={t(align === "left" ? "Align left" : align === "center" ? "Align centre" : "Align right")}
                    aria-pressed={(layer.content.align ?? "center") === align}
                    onClick={() => onPatchContent({ align })}
                  >
                    {align === "left" ? <AlignLeft size={14} /> : align === "center" ? <AlignCenter size={14} /> : <AlignRight size={14} />}
                  </button>
                ))}
              </div>
            </div>
            <ColorField
              label="Color"
              value={String(layer.content.color ?? "#ffffff")}
              palette={palette}
              onChange={(color) => onPatchContent({ color })}
            />
            <TextEffectFields content={layer.content} palette={palette} onPatchContent={onPatchContent} />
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
              <SliderField
                label="Amount"
                value={readEffect(layer.content, "glitch").amount}
                min={0.05}
                max={1}
                step={0.05}
                scale={100}
                unit="%"
                defaultValue={0.4}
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
              <>
                <ColorField
                  label="Colour filter tint"
                  value={readColorFilter(layer.content).color}
                  palette={palette}
                  alpha={false}
                  onChange={(color) => onPatchContent({ colorFilter: { ...readColorFilter(layer.content), color } })}
                />
                <SliderField
                  label="Strength"
                  value={readColorFilter(layer.content).amount}
                  min={0.05}
                  max={1}
                  step={0.05}
                  scale={100}
                  unit="%"
                  defaultValue={0.35}
                  onChange={(amount) =>
                    onPatchContent({ colorFilter: { ...readColorFilter(layer.content), amount } })
                  }
                />
              </>
            )}
            </>
            )}
          </div>
        )}

        {layer.type === "metrics" && (
          <>
          <Section id="metric" title="Metric">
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
            <Segmented
              label="Indicator"
              value={String(layer.content.style ?? "circular")}
              options={[
                { value: "circular", label: "", title: "Circular", icon: <CircleGauge size={16} /> },
                { value: "bar", label: "", title: "Bar", icon: <RectangleHorizontal size={16} /> },
                { value: "graph", label: "", title: "Graph", icon: <ChartLine size={16} /> },
                { value: "oscilloscope", label: "", title: "Oscilloscope", icon: <Activity size={16} /> },
              ]}
              onChange={(style) => onPatchContent({ style, thickness: style === "graph" || style === "oscilloscope" ? 3 : 14 })}
            />
            <details className="metric-scale disclosure">
              <summary>{t("Sensor scale (advanced)")}</summary>
              <p className="hint">
                {t("Leave the sensor's normal range unless you want to zoom in on a narrower band.")}
              </p>
              <div className="field-grid">
                <ScrubField label="Minimum" value={Number(layer.content.min ?? 0)} onChange={(min) => onPatchContent({ min })} />
                <ScrubField label="Maximum" value={Number(layer.content.max ?? 100)} onChange={(max) => onPatchContent({ max })} />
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
          </Section>
          <Section id="metric-look" title="Look">
            <ColorField
              label={["graph", "oscilloscope"].includes(String(layer.content.style)) ? "Line" : "Fill"}
              value={String(layer.content.color ?? "#5b8cff")}
              palette={palette}
              onChange={(color) => onPatchContent({ color })}
            />
            <ColorField
              label={["graph", "oscilloscope"].includes(String(layer.content.style)) ? "Guide" : "Track"}
              value={String(layer.content.track ?? "#1d2430")}
              palette={palette}
              onChange={(track) => onPatchContent({ track })}
            />
            <SliderField
              label={["graph", "oscilloscope"].includes(String(layer.content.style)) ? "Stroke width" : "Thickness"}
              value={Number(layer.content.thickness ?? 14)}
              min={1}
              max={["graph", "oscilloscope"].includes(String(layer.content.style)) ? 8 : 60}
              step={1}
              unit="px"
              defaultValue={["graph", "oscilloscope"].includes(String(layer.content.style)) ? 3 : 14}
              onChange={(thickness) => onPatchContent({ thickness })}
            />
            {["graph", "oscilloscope"].includes(String(layer.content.style)) && (
              <SliderField
                label="History"
                value={Number(layer.content.historySeconds ?? 60)}
                min={10}
                max={120}
                step={5}
                unit="s"
                defaultValue={60}
                onChange={(historySeconds) => onPatchContent({ historySeconds })}
              />
            )}
            <SliderField
              label="Opacity"
              value={layer.transform.opacity}
              min={0}
              max={1}
              step={0.01}
              scale={100}
              unit="%"
              defaultValue={1}
              onChange={(opacity) => onPatchTransform({ opacity })}
            />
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
                <ScrubField
                  label="Decimals"
                  value={Number(layer.content.decimals ?? 0)}
                  min={0}
                  max={2}
                  onChange={(decimals) => onPatchContent({ decimals })}
                />
                <ScrubField
                  label="Digit size"
                  value={Number(layer.content.valueSize ?? 0)}
                  min={0}
                  max={72}
                  unit="px"
                  onChange={(valueSize) => onPatchContent({ valueSize })}
                />
              </div>
            )}
          </Section>
          </>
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
                    <SliderField
                      label="Radius"
                      value={mask.radius}
                      min={0}
                      max={1}
                      step={0.05}
                      scale={100}
                      unit="%"
                      defaultValue={0.5}
                      onChange={(radius) => onPatchContent({ radius })}
                    />
                  )}
                  {(mask.shape === "polygon" || mask.shape === "star") && (
                    <SliderField
                      label={mask.shape === "star" ? "Points" : "Corners"}
                      value={mask.points}
                      min={3}
                      max={12}
                      step={1}
                      defaultValue={6}
                      onChange={(points) => onPatchContent({ points: Math.round(points) })}
                    />
                  )}
                  {mask.shape === "star" && (
                    <SliderField
                      label="Notch depth"
                      value={mask.innerRadius}
                      min={0.1}
                      max={0.9}
                      step={0.05}
                      scale={100}
                      unit="%"
                      defaultValue={0.5}
                      onChange={(innerRadius) => onPatchContent({ innerRadius })}
                    />
                  )}
                  <SliderField
                    label="Softness"
                    value={mask.softness}
                    min={0}
                    max={1}
                    step={0.05}
                    scale={100}
                    unit="%"
                    defaultValue={0.15}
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
                  <SliderField
                    label="Softness"
                    value={mask.softness}
                    min={0}
                    max={1}
                    step={0.05}
                    scale={100}
                    unit="%"
                    defaultValue={0.15}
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
              <SliderField label="Brightness" value={correction.brightness} min={0} max={2} step={0.05} scale={100} unit="%" defaultValue={1} onChange={(brightness) => onPatchContent({ brightness })} />
              <SliderField label="Contrast" value={correction.contrast} min={0} max={2} step={0.05} scale={100} unit="%" defaultValue={1} onChange={(contrast) => onPatchContent({ contrast })} />
              <SliderField label="Saturation" value={correction.saturation} min={0} max={2} step={0.05} scale={100} unit="%" defaultValue={1} onChange={(saturation) => onPatchContent({ saturation })} />
              <SliderField
                label="Hue"
                value={correction.hue}
                min={-180}
                max={180}
                step={1}
                unit="°"
                defaultValue={0}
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
                  const preset = event.currentTarget.value as AnimationPreset;
                  onPatchContent({
                    preset,
                    ...ANIMATION_PRESET_COLORS[preset],
                    reaction: preset !== "bars" && animation.reaction === "spectrum" ? "volume" : animation.reaction,
                  });
                }}>
                  <optgroup label={t("Digital")}>
                    <option value="matrix">{t("Matrix")}</option>
                    <option value="starfield">{t("Starfield")}</option>
                    <option value="bars">{t("Bars")}</option>
                    <option value="life">{t("Game of Life")}</option>
                  </optgroup>
                  <optgroup label={t("Geometric")}>
                    <option value="orbit">{t("Orbit")}</option>
                    <option value="ripples">{t("Ripples")}</option>
                    <option value="harmonograph">{t("Harmonograph")}</option>
                  </optgroup>
                  <optgroup label={t("Ambient")}>
                    <option value="waves">{t("Waves")}</option>
                    <option value="aurora">{t("Aurora")}</option>
                    <option value="lava">{t("Lava lamp")}</option>
                  </optgroup>
                  <optgroup label={t("Nature")}>
                    <option value="snow">{t("Snow")}</option>
                    <option value="boids">{t("Flock")}</option>
                  </optgroup>
                </select>
              </label>
              <p className="hint animation-hint">{t(controls.hint)}</p>
              <ColorField
                label="Color"
                value={animation.color}
                palette={palette}
                onChange={(color) => onPatchContent({ color })}
              />
              {controls.extras?.includes("color2") && animation.colorMode === "gradient" && (
                <ColorField
                  label="Second color"
                  value={animation.color2}
                  palette={palette}
                  alpha={false}
                  onChange={(color2) => onPatchContent({ color2 })}
                />
              )}
              {controls.extras?.includes("colorMode") && (
                <div className="toggle-group animation-choice" aria-label={t("Colors")}>
                  {(["gradient", "rainbow"] as const).map((colorMode) => (
                    <button
                      key={colorMode}
                      type="button"
                      aria-pressed={animation.colorMode === colorMode}
                      onClick={() => onPatchContent({ colorMode })}
                    >
                      {t(colorMode === "gradient" ? "Two colors" : "Rainbow")}
                    </button>
                  ))}
                </div>
              )}
              <SliderField
                label={controls.density}
                value={animation.density}
                min={0.1}
                max={1}
                step={0.05}
                scale={100}
                unit="%"
                defaultValue={0.6}
                onChange={(density) => onPatchContent({ density })}
              />
              <SliderField
                label={controls.scale}
                value={animation.scale}
                min={0.5}
                max={2}
                step={0.05}
                decimals={2}
                unit="×"
                defaultValue={1}
                onChange={(scale) => onPatchContent({ scale })}
              />
              <SliderField
                label="Speed"
                value={animation.speed}
                min={0.25}
                max={4}
                step={0.05}
                decimals={2}
                unit="×"
                defaultValue={1}
                onChange={(speed) => onPatchContent({ speed })}
              />
              {controls.extras?.includes("trail") && (
                <SliderField
                  label="Trail"
                  value={animation.trail}
                  min={0}
                  max={0.97}
                  step={0.01}
                  scale={100}
                  unit="%"
                  defaultValue={0.8}
                  onChange={(trail) => onPatchContent({ trail })}
                />
              )}
              {controls.extras?.includes("wind") && (
                <SliderField
                  label="Wind"
                  value={animation.wind}
                  min={-1}
                  max={1}
                  step={0.05}
                  scale={100}
                  unit="%"
                  defaultValue={0}
                  onChange={(wind) => onPatchContent({ wind })}
                />
              )}
              {controls.extras?.includes("detail") && (
                <>
                  <SliderField
                    label="Detail"
                    value={animation.detail}
                    min={0.25}
                    max={1}
                    step={0.05}
                    scale={100}
                    unit="%"
                    defaultValue={0.5}
                    onChange={(detail) => onPatchContent({ detail })}
                  />
                  <div className="toggle-group animation-choice" aria-label={t("Pixels")}>
                    {([true, false] as const).map((smooth) => (
                      <button
                        key={String(smooth)}
                        type="button"
                        aria-pressed={animation.smooth === smooth}
                        onClick={() => onPatchContent({ smooth })}
                      >
                        {t(smooth ? "Smooth" : "Retro pixels")}
                      </button>
                    ))}
                  </div>
                </>
              )}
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
                <SliderField
                  label="Sensitivity"
                  value={animation.audioSensitivity}
                  min={0.5}
                  max={2}
                  step={0.05}
                  decimals={2}
                  unit="×"
                  defaultValue={1}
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
                    <ScrubField label="Left" value={capture.x} unit="px" onChange={(x) => onPatchContent({ x })} />
                    <ScrubField label="Top" value={capture.y} unit="px" onChange={(y) => onPatchContent({ y })} />
                    <ScrubField label="Region width" value={capture.width} min={16} unit="px" onChange={(width) => onPatchContent({ width })} />
                    <ScrubField label="Region height" value={capture.height} min={16} unit="px" onChange={(height) => onPatchContent({ height })} />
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
                <SliderField
                  label="Frames"
                  value={capture.fps}
                  min={1}
                  max={30}
                  step={1}
                  unit="/s"
                  defaultValue={5}
                  onChange={(fps) => onPatchContent({ fps })}
                />
              )}

              {unavailable && <p className="warning">{t("App not started")}</p>}
            </div>
          );
        })()}

        {/* A metric has its own look section, with opacity in it. */}
        {layer.type !== "correction" && layer.type !== "metrics" && hasSource && (
          <Section id="look" title="Look">
            <SliderField
              label="Opacity"
              value={layer.transform.opacity}
              min={0}
              max={1}
              step={0.01}
              scale={100}
              unit="%"
              defaultValue={1}
              onChange={(opacity) => onPatchTransform({ opacity })}
            />
            {/* Only these three ask fitRect how to place their source inside the
                layer box. On a text, metrics or animation layer the control had
                nothing to act on, which read as "Fit does nothing". */}
            {(layer.type === "media" || layer.type === "capture" || layer.type === "mask") && (
              <Segmented<FitMode>
                label="Fit"
                value={layer.transform.fit}
                options={[
                  { value: "contain", label: "Contain", title: "The whole picture, with bars if needed" },
                  { value: "cover", label: "Cover", title: "Fills the layer, cropping the edges" },
                  { value: "stretch", label: "Stretch", title: "Fills the layer, distorting the picture" },
                ]}
                onChange={(fit) => onPatchTransform({ fit })}
              />
            )}
          </Section>
        )}

        {/* Geometry places a source inside the layer box, so it only means
            something once there is a source. A correction layer never shows
            geometry at all: applyCorrection works on whole target surfaces
            chosen by its scope and never reads the transform.

            Open by default: testers looking for rotation never thought to
            unfold it. Someone who folds it keeps it folded. */}
        {layer.type !== "correction" && hasSource && (
          <Section
            id="placement"
            title={layer.type === "capture" ? "Placement on the LCD" : "Placement"}
            collapsible
            defaultOpen
            summary={`${Math.round(layer.transform.x)}, ${Math.round(layer.transform.y)} · ${Math.round(layer.transform.width)}×${Math.round(layer.transform.height)}${layer.transform.rotation ? ` · ${Math.round(layer.transform.rotation)}°` : ""}`}
          >
            <div className="placement-grid">
              <ScrubField short="X" label="X position" value={layer.transform.x} min={-LCD_CANVAS_SIZE} max={LCD_CANVAS_SIZE * 2} unit="px" onChange={(x) => onPatchTransform({ x })} />
              <ScrubField short="Y" label="Y position" value={layer.transform.y} min={-LCD_CANVAS_SIZE} max={LCD_CANVAS_SIZE * 2} unit="px" onChange={(y) => onPatchTransform({ y })} />
              <ScrubField short={t("W")} label="Width" value={layer.transform.width} min={1} max={LCD_CANVAS_SIZE * 4} unit="px" onChange={(width) => onPatchTransform(resize("width", width))} />
              <ScrubField short={t("H")} label="Height" value={layer.transform.height} min={1} max={LCD_CANVAS_SIZE * 4} unit="px" onChange={(height) => onPatchTransform(resize("height", height))} />
            </div>
            <div className="placement-tools">
              <div className="align-grid" role="group" aria-label={t("Align on the screen")}>
                {ALIGNMENTS.map(({ x, y, label, Icon }) => (
                  <button
                    key={label}
                    type="button"
                    aria-label={t(label)}
                    title={t(label)}
                    onClick={() =>
                      onPatchTransform({
                        x: Math.round([0, (LCD_CANVAS_SIZE - layer.transform.width) / 2, LCD_CANVAS_SIZE - layer.transform.width][x]),
                        y: Math.round([0, (LCD_CANVAS_SIZE - layer.transform.height) / 2, LCD_CANVAS_SIZE - layer.transform.height][y]),
                      })
                    }
                  >
                    <Icon size={13} />
                  </button>
                ))}
              </div>
              <button
                type="button"
                className={`icon-action${aspectLocked ? " icon-action-on" : ""}`}
                aria-pressed={aspectLocked}
                aria-label={t(aspectLocked ? "Proportions locked" : "Lock proportions")}
                title={t(aspectLocked ? "Proportions locked" : "Lock proportions")}
                onClick={() => setAspectLocked(!aspectLocked)}
              >
                {aspectLocked ? <Link2 size={15} /> : <Unlink2 size={15} />}
              </button>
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
                aria-label={t("Rotate 90°")}
                title={t("Rotate 90°")}
                onClick={() => onPatchTransform({ rotation: ((layer.transform.rotation + 90 + 540) % 360) - 180 })}
              >
                <RotateCw size={15} aria-hidden="true" />
              </button>
            </div>
            <SliderField
              label="Rotation"
              value={layer.transform.rotation}
              min={-180}
              max={180}
              step={1}
              unit="°"
              defaultValue={0}
              onChange={(rotation) => onPatchTransform({ rotation })}
            />
            <div className="placement-presets">
              <button
                type="button"
                className="secondary-button"
                onClick={() =>
                  onPatchTransform({
                    x: Math.round((LCD_CANVAS_SIZE - layer.transform.width) / 2),
                    y: Math.round((LCD_CANVAS_SIZE - layer.transform.height) / 2),
                  })
                }
              >
                {t("Centre on the screen")}
              </button>
              <button
                type="button"
                className="secondary-button"
                onClick={() => onPatchTransform({ x: 0, y: 0, width: LCD_CANVAS_SIZE, height: LCD_CANVAS_SIZE, rotation: 0 })}
              >
                {t("Fill the screen")}
              </button>
            </div>
          </Section>
        )}
      </div>
    </section>
  );
}

/** Every family once, in the order the list shows them, the theme's own one kept even if it is gone. */
function FontSelect({
  value,
  userFonts,
  onChange,
  onManageFonts,
}: {
  value: string;
  userFonts: UserFont[];
  onChange: (value: string) => void;
  onManageFonts: () => void;
}) {
  const installedFamilies = useInstalledFonts();
  const families = [...new Set(userFonts.map((font) => font.family))];
  const own = families.map((family) => ({ label: family, value: userFontValue(family) }));
  // Installed fonts the other two groups do not already list.
  const listed = new Set([...own, ...STANDARD_FONTS].map((font) => fontLabel(font.value).toLowerCase()));
  const system = installedFamilies
    .filter((family) => !listed.has(family.toLowerCase()))
    .map((family) => ({ label: family, value: userFontValue(family) }));
  const known = [...own, ...STANDARD_FONTS, ...system].some((font) => font.value === value);
  return (
    <select
      value={value}
      onChange={(event) => {
        const next = event.currentTarget.value;
        if (next === ADD_FONT) onManageFonts();
        else onChange(next);
      }}
    >
      {!known && <option value={value}>{`${fontLabel(value)} — ${t("not on this computer")}`}</option>}
      {own.length > 0 && (
        <optgroup label={t("Your fonts")}>
          {own.map((font) => (
            <option key={font.value} value={font.value} style={{ fontFamily: font.value }}>
              {font.label}
            </option>
          ))}
        </optgroup>
      )}
      <optgroup label={t("Standard fonts")}>
        {STANDARD_FONTS.map((font) => (
          <option key={font.value} value={font.value} style={{ fontFamily: font.value }}>
            {font.label}
          </option>
        ))}
      </optgroup>
      {system.length > 0 && (
        <optgroup label={t("Installed in Windows")}>
          {system.map((font) => (
            <option key={font.value} value={font.value} style={{ fontFamily: font.value }}>
              {font.label}
            </option>
          ))}
        </optgroup>
      )}
      <option value={ADD_FONT}>{t("Add your own font…")}</option>
    </select>
  );
}

function TextEffectFields({
  content,
  palette,
  onPatchContent,
}: {
  content: Record<string, unknown>;
  palette: string[];
  onPatchContent: (patch: Record<string, unknown>) => void;
}) {
  const fx = readTextEffects(content);
  return (
    <>
      <EffectSection title="Outline" enabled={fx.stroke.enabled} onToggle={() => onPatchContent({ strokeEnabled: !fx.stroke.enabled })}>
        <ColorField label="Color" value={fx.stroke.color} palette={palette} onChange={(strokeColor) => onPatchContent({ strokeColor })} />
        <ScrubField label="Thickness" value={fx.stroke.width} min={0} max={40} step={0.5} decimals={1} unit="px" onChange={(strokeWidth) => onPatchContent({ strokeWidth })} />
      </EffectSection>
      <EffectSection title="Shadow" enabled={fx.shadow.enabled} onToggle={() => onPatchContent({ shadowEnabled: !fx.shadow.enabled })}>
        <ColorField label="Color" value={fx.shadow.color} palette={palette} onChange={(shadowColor) => onPatchContent({ shadowColor })} />
        <ScrubField label="Blur" value={fx.shadow.blur} min={0} max={100} unit="px" onChange={(shadowBlur) => onPatchContent({ shadowBlur })} />
        <div className="field-grid">
          <ScrubField label="Offset X" short="X" value={fx.shadow.offsetX} min={-100} max={100} unit="px" onChange={(shadowOffsetX) => onPatchContent({ shadowOffsetX })} />
          <ScrubField label="Offset Y" short="Y" value={fx.shadow.offsetY} min={-100} max={100} unit="px" onChange={(shadowOffsetY) => onPatchContent({ shadowOffsetY })} />
        </div>
      </EffectSection>
      <EffectSection title="Background" enabled={fx.background.enabled} onToggle={() => onPatchContent({ backgroundEnabled: !fx.background.enabled })}>
        <ColorField label="Color" value={fx.background.color} palette={palette} onChange={(backgroundColor) => onPatchContent({ backgroundColor })} />
        <div className="field-grid">
          <ScrubField label="Padding" value={fx.background.padding} min={0} max={200} unit="px" onChange={(backgroundPadding) => onPatchContent({ backgroundPadding })} />
          <ScrubField label="Corner radius" value={fx.background.radius} min={0} max={200} unit="px" onChange={(backgroundRadius) => onPatchContent({ backgroundRadius })} />
        </div>
      </EffectSection>
    </>
  );
}
