/**
 * Choosing what a new layer is, before it exists.
 *
 * A layer used to be created as text and then converted with a dropdown in the
 * properties panel, which meant the choice was made after the fact and in a
 * different place from the button that made the layer. Converting also throws
 * away the content of the type being left behind.
 */

import { useEffect, useRef } from "react";
import {
  Activity,
  Gauge,
  Image as ImageIcon,
  Monitor,
  Sparkles,
  SunDim,
  Type,
} from "lucide-react";
import type { LayerType } from "../themeDocument";
import { t } from "../i18n";

const CHOICES: { type: LayerType; label: string; hint: string; Icon: typeof Type }[] = [
  { type: "text", label: "Text", hint: "Words, a clock, or a sensor reading", Icon: Type },
  { type: "media", label: "Media", hint: "A picture, a GIF or a video", Icon: ImageIcon },
  { type: "metrics", label: "Metrics", hint: "One reading as a dial, bar or graph", Icon: Gauge },
  { type: "animation", label: "Animation", hint: "A moving pattern, optionally reacting to sound", Icon: Sparkles },
  { type: "capture", label: "Capture", hint: "A window or a region of the screen", Icon: Monitor },
  { type: "mask", label: "Mask", hint: "Cuts layers below into a shape or an image", Icon: Activity },
  { type: "correction", label: "Correction", hint: "Shifts brightness, contrast and colour", Icon: SunDim },
];

/** The icon for a layer type, so the list can show the type without spelling it. */
export function layerTypeIcon(type: LayerType) {
  return CHOICES.find((choice) => choice.type === type)?.Icon ?? Type;
}

interface Props {
  onPick: (type: LayerType) => void;
  onClose: () => void;
}

export function LayerTypeDialog({ onPick, onClose }: Props) {
  const first = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    first.current?.focus();
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);

  return (
    <div className="layer-type-dialog" role="dialog" aria-modal="true" aria-label={t("New layer")}>
      <div className="layer-type-body">
        <h3>{t("New layer")}</h3>
        <div className="layer-type-grid">
          {CHOICES.map((choice, index) => (
            <button
              key={choice.type}
              ref={index === 0 ? first : undefined}
              type="button"
              className="layer-type-card"
              onClick={() => {
                onPick(choice.type);
                onClose();
              }}
            >
              <choice.Icon size={18} aria-hidden="true" />
              <span className="layer-type-name">{t(choice.label)}</span>
              <span className="layer-type-hint">{t(choice.hint)}</span>
            </button>
          ))}
        </div>
        <div className="layer-type-actions">
          <button type="button" className="text-button" onClick={onClose}>
            {t("Cancel")}
          </button>
        </div>
      </div>
    </div>
  );
}
