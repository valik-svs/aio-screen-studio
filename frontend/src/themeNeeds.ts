/**
 * What a theme asks of the computer while it is shown: how often it has to be
 * drawn, and which sensors it reads. The daemon decides the same for the themes
 * it draws, in `Renderer::render` and `Renderer::sensors`.
 */
import { materialUsesGpu, materialUsesTelemetry } from "./materials";
import { isPlayable } from "./mediaManager";
import { getLatestTelemetry, metricDefinition } from "./telemetry";
import { hasGpuVariables, hasMetricVariables } from "./textVariables";
import { readEffect, readMaskConfig, type ThemeDocument, type ThemeLayer } from "./themeDocument";

function layerMoves(layer: ThemeLayer): boolean {
  switch (layer.type) {
    case "animation":
    case "capture":
      return true;
    case "media":
      return (
        readEffect(layer.content, "glitch").enabled ||
        isPlayable(String(layer.content.assetPath ?? ""), String(layer.content.kind ?? "image"))
      );
    case "mask": {
      const mask = readMaskConfig(layer.content);
      return mask.source === "file" && isPlayable(mask.assetPath, mask.assetKind);
    }
    default:
      // A clock or a reading changes once a second at the most.
      return false;
  }
}

/** Whether the theme needs every frame, rather than one a second. */
export function themeMoves(theme: ThemeDocument): boolean {
  return theme.layers.some((layer) => layer.visible && layerMoves(layer));
}

/**
 * Tells one place that draws a theme when it is worth drawing again: at every
 * chance while something in it moves, otherwise when the theme, a reading or the
 * second on the clock has changed.
 */
export function createPacer(): (theme: ThemeDocument) => boolean {
  let theme: ThemeDocument | null = null;
  let moves = false;
  let shown: unknown[] = [];
  return (next) => {
    if (next !== theme) {
      theme = next;
      moves = themeMoves(next);
      shown = [];
    }
    if (moves) return true;
    const now = [Math.floor(Date.now() / 1000), getLatestTelemetry()];
    if (now.every((value, index) => value === shown[index])) return false;
    shown = now;
    return true;
  };
}

/** The sensors a theme shows, for `useTelemetry`. */
export function themeSensors(theme: ThemeDocument | null): { active: boolean; gpu: boolean } {
  const sensors = { active: false, gpu: false };
  for (const { visible, type, content } of theme?.layers ?? []) {
    if (!visible) continue;
    const text = String(content.text ?? "");
    if (type === "metrics") {
      sensors.active = true;
      sensors.gpu ||= metricDefinition(String(content.metric ?? "")).group === "gpu";
    } else if (type === "animation" && materialUsesTelemetry(content)) {
      sensors.active = true;
      sensors.gpu ||= materialUsesGpu(content);
    } else if (type === "text" && hasMetricVariables(text)) {
      sensors.active = true;
      sensors.gpu ||= hasGpuVariables(text);
    }
  }
  return sensors;
}
