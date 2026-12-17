/**
 * Outline, shadow and background plate of a text layer.
 *
 * Kept as flat keys in the layer's content so the daemon reads them the same
 * way (daemon/src/render/layers.rs). Every effect is off unless its switch is
 * on, so themes made before these existed look exactly as they did.
 */
export interface TextEffects {
  stroke: { enabled: boolean; color: string; width: number };
  shadow: { enabled: boolean; color: string; blur: number; offsetX: number; offsetY: number };
  background: { enabled: boolean; color: string; padding: number; radius: number };
}

export const TEXT_EFFECT_DEFAULTS = {
  strokeColor: "#000000",
  strokeWidth: 2,
  shadowColor: "#000000b3",
  shadowBlur: 8,
  shadowOffsetX: 0,
  shadowOffsetY: 3,
  backgroundColor: "#000000a6",
  backgroundPadding: 8,
  backgroundRadius: 8,
} as const;

function num(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function str(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

export function readTextEffects(content: Record<string, unknown>): TextEffects {
  const d = TEXT_EFFECT_DEFAULTS;
  return {
    stroke: {
      enabled: content.strokeEnabled === true,
      color: str(content.strokeColor, d.strokeColor),
      width: num(content.strokeWidth, d.strokeWidth, 0, 40),
    },
    shadow: {
      enabled: content.shadowEnabled === true,
      color: str(content.shadowColor, d.shadowColor),
      blur: num(content.shadowBlur, d.shadowBlur, 0, 100),
      offsetX: num(content.shadowOffsetX, d.shadowOffsetX, -100, 100),
      offsetY: num(content.shadowOffsetY, d.shadowOffsetY, -100, 100),
    },
    background: {
      enabled: content.backgroundEnabled === true,
      color: str(content.backgroundColor, d.backgroundColor),
      padding: num(content.backgroundPadding, d.backgroundPadding, 0, 200),
      radius: num(content.backgroundRadius, d.backgroundRadius, 0, 200),
    },
  };
}

export function hasTextEffects(effects: TextEffects): boolean {
  return effects.stroke.enabled || effects.shadow.enabled || effects.background.enabled;
}
