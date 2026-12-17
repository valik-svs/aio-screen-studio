/**
 * Picking a screen region by dragging over a picture of the screen.
 *
 * The capture layer always had X, Y, width and height fields, but typing four
 * numbers to frame something you can see is guesswork — and on a second monitor
 * the numbers are negative, which nobody guesses. This grabs one still of every
 * monitor at once and lets the rectangle be drawn on it.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { GripHorizontal } from "lucide-react";
import { t } from "../i18n";

export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Props {
  bounds: Region;
  payload: ArrayBuffer;
  onPick: (region: Region) => void;
  onClose: () => void;
}

function decodeFrame(buffer: ArrayBuffer): { width: number; height: number; rgba: Uint8ClampedArray } | null {
  if (buffer.byteLength < 8) return null;
  const header = new DataView(buffer);
  const width = header.getUint32(0, true);
  const height = header.getUint32(4, true);
  if (!width || !height || buffer.byteLength < 8 + width * height * 4) return null;
  return { width, height, rgba: new Uint8ClampedArray(buffer, 8, width * height * 4) };
}

export function RegionPicker({ bounds, payload, onPick, onClose }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const dragging = useRef(false);
  const movingControls = useRef<{
    pointerId: number;
    offsetX: number;
    offsetY: number;
    width: number;
    height: number;
  } | null>(null);
  const [drag, setDrag] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [controlsPosition, setControlsPosition] = useState<{ x: number; y: number } | null>(null);
  const frame = useMemo(() => decodeFrame(payload), [payload]);

  useLayoutEffect(() => {
    const element = canvas.current;
    const ctx = element?.getContext("2d");
    if (!element || !ctx || !frame) return;
    element.width = frame.width;
    element.height = frame.height;
    ctx.putImageData(new ImageData(frame.rgba, frame.width, frame.height), 0, 0);
  }, [frame]);

  /** Pointer position in real desktop pixels, even if the still was downscaled. */
  function toScreen(event: React.PointerEvent<HTMLCanvasElement>) {
    const element = canvas.current!;
    const rect = element.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(bounds.width, Math.round(((event.clientX - rect.left) / rect.width) * bounds.width))),
      y: Math.max(0, Math.min(bounds.height, Math.round(((event.clientY - rect.top) / rect.height) * bounds.height))),
    };
  }

  const selection = drag
    ? {
        x: Math.min(drag.x1, drag.x2),
        y: Math.min(drag.y1, drag.y2),
        width: Math.abs(drag.x2 - drag.x1),
        height: Math.abs(drag.y2 - drag.y1),
      }
    : null;

  const canUseSelection = !!selection && selection.width >= 16 && selection.height >= 16;

  function clampControls(x: number, y: number, width: number, height: number) {
    return {
      x: Math.max(8, Math.min(window.innerWidth - width - 8, x)),
      y: Math.max(8, Math.min(window.innerHeight - height - 8, y)),
    };
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      if (event.key === "Enter" && canUseSelection && selection) {
        event.preventDefault();
        onPick({
          x: bounds.x + selection.x,
          y: bounds.y + selection.y,
          width: selection.width,
          height: selection.height,
        });
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    let active = true;
    let unlisten: (() => void) | null = null;
    void listen("region-picker-cancelled", () => onClose()).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    }).catch(() => {});
    return () => {
      active = false;
      unlisten?.();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [bounds, canUseSelection, onClose, onPick, selection]);

  return (
    <div className="region-picker" role="dialog" aria-modal="true" aria-label={t("Pick a screen region")}>
      <div className="region-picker-body">
        {!frame ? (
          <p className="themes-message">{t("The screen could not be captured.")}</p>
        ) : (
          <p className="muted">{t("Drag to select · Enter to use · Esc to cancel")}</p>
        )}
        <div className="region-picker-stage">
          <canvas
            ref={canvas}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              dragging.current = true;
              event.currentTarget.setPointerCapture(event.pointerId);
              const point = toScreen(event);
              setDrag({ x1: point.x, y1: point.y, x2: point.x, y2: point.y });
            }}
            onPointerMove={(event) => {
              if (!dragging.current || !drag) return;
              const point = toScreen(event);
              setDrag({ ...drag, x2: point.x, y2: point.y });
            }}
            onPointerUp={(event) => {
              if (!dragging.current || !drag) return;
              dragging.current = false;
              const point = toScreen(event);
              setDrag({ ...drag, x2: point.x, y2: point.y });
              event.currentTarget.releasePointerCapture(event.pointerId);
            }}
            onPointerCancel={() => { dragging.current = false; }}
          />
          {selection && selection.width > 1 && (
            <div
              className="region-picker-selection"
              style={{
                left: `${(selection.x / bounds.width) * 100}%`,
                top: `${(selection.y / bounds.height) * 100}%`,
                width: `${(selection.width / bounds.width) * 100}%`,
                height: `${(selection.height / bounds.height) * 100}%`,
              }}
            />
          )}
        </div>
        <div
          className="region-picker-actions"
          style={controlsPosition ? { left: controlsPosition.x, top: controlsPosition.y, right: "auto", bottom: "auto" } : undefined}
        >
          <div
            className="region-picker-drag-handle"
            role="button"
            tabIndex={0}
            aria-label={t("Drag to move controls")}
            title={t("Drag to move controls")}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              const panel = event.currentTarget.parentElement;
              if (!panel) return;
              const rect = panel.getBoundingClientRect();
              movingControls.current = {
                pointerId: event.pointerId,
                offsetX: event.clientX - rect.left,
                offsetY: event.clientY - rect.top,
                width: rect.width,
                height: rect.height,
              };
              event.currentTarget.setPointerCapture(event.pointerId);
              setControlsPosition({ x: rect.left, y: rect.top });
              event.preventDefault();
            }}
            onPointerMove={(event) => {
              const move = movingControls.current;
              if (!move || move.pointerId !== event.pointerId) return;
              setControlsPosition(clampControls(
                event.clientX - move.offsetX,
                event.clientY - move.offsetY,
                move.width,
                move.height
              ));
            }}
            onPointerUp={(event) => {
              if (movingControls.current?.pointerId !== event.pointerId) return;
              movingControls.current = null;
              event.currentTarget.releasePointerCapture(event.pointerId);
            }}
            onPointerCancel={() => { movingControls.current = null; }}
            onKeyDown={(event) => {
              const step = 24;
              const delta = event.key === "ArrowLeft" ? [-step, 0]
                : event.key === "ArrowRight" ? [step, 0]
                : event.key === "ArrowUp" ? [0, -step]
                : event.key === "ArrowDown" ? [0, step] : null;
              if (!delta) return;
              const rect = event.currentTarget.parentElement?.getBoundingClientRect();
              if (!rect) return;
              event.preventDefault();
              setControlsPosition(clampControls(rect.left + delta[0], rect.top + delta[1], rect.width, rect.height));
            }}
          >
            <GripHorizontal size={16} aria-hidden="true" />
            <span>{t("Drag to move")}</span>
          </div>
          <div className="region-picker-actions-row">
            <span className="muted">
              {selection && selection.width > 1
                ? `${selection.width} × ${selection.height}`
                : t("Nothing selected yet")}
            </span>
            <button type="button" className="text-button" onClick={onClose}>
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={!canUseSelection}
              onClick={() => {
                if (!selection) return;
                // Back to desktop coordinates: the still started at the virtual
                // screen's origin, which is negative when a monitor sits left of
                // the primary one.
                onPick({
                  x: bounds.x + selection.x,
                  y: bounds.y + selection.y,
                  width: selection.width,
                  height: selection.height,
                });
                onClose();
              }}
            >
              {t("Use this region")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
