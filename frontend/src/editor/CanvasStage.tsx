import { useEffect, useRef, useState } from "react";
import type { ThemeDocument, ThemeLayer } from "../themeDocument";
import { LCD_CANVAS_SIZE } from "../themeDocument";
import { drawThemeToCanvas, preloadThemeMedia } from "../frameRenderer";
import { moveWithGuides, type LayerPosition } from "../canvasGeometry";
import { materialUsesTelemetry } from "../materials";
import { useTelemetry } from "../telemetry";
import { useAudioLevel } from "../audioLevel";
import { readAnimationConfig } from "../themeDocument";
import { pullCaptureFrame } from "../captureManager";
import { t } from "../i18n";
import { isLiveClockRunning, liveClockNow, subscribeLiveClock } from "../liveClock";
import { hasMetricVariables } from "../textVariables";
import { hasSource as hasCanvasSource } from "./layerTypes";
import type { FileUse } from "./LayerPalette";

type HandleId = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "rotate";

interface Props {
  document: ThemeDocument;
  /** Name of the layer being tried out from the palette, while there is one. */
  trial: string | null;
  onDropFiles: (files: File[], use: FileUse) => void;
  /** True while frames are being fed to the panel: the preview then paints on
   *  the same clock, so the screen and the panel show the same instant. */
  live: boolean;
  selectedIds: string[];
  onSelect: (ids: string[]) => void;
  onMove: (positions: LayerPosition[]) => void;
  onResize: (layerId: string, transform: { x: number; y: number; width: number; height: number }) => void;
  onRotate: (layerId: string, rotation: number) => void;
}

interface MoveDrag {
  kind: "move";
  pointer: number;
  ids: string[];
  startX: number;
  startY: number;
  scale: number;
  positions: LayerPosition[];
  /** The press landed with a layer already active: it moves, wherever the press was. */
  kept: boolean;
}

interface HandleDrag {
  kind: "handle";
  pointer: number;
  handle: HandleId;
  layerId: string;
  startX: number;
  startY: number;
  scale: number;
  origin: ThemeLayer["transform"];
}

const HANDLES: { id: HandleId; x: number; y: number }[] = [
  { id: "nw", x: 0, y: 0 },
  { id: "n", x: 0.5, y: 0 },
  { id: "ne", x: 1, y: 0 },
  { id: "e", x: 1, y: 0.5 },
  { id: "se", x: 1, y: 1 },
  { id: "s", x: 0.5, y: 1 },
  { id: "sw", x: 0, y: 1 },
  { id: "w", x: 0, y: 0.5 },
];

const MIN_SIDE = 8;

function isCircularMetric(layer: ThemeLayer): boolean {
  return layer.type === "metrics" && (layer.content.style ?? "circular") === "circular";
}

function canBeMoved(layer: ThemeLayer): boolean {
  return layer.visible && !layer.locked && layer.type !== "correction" && hasCanvasSource(layer);
}

/** Turns a canvas-space delta into the layer's own axes, so a rotated layer resizes along its edges. */
function toLocal(dx: number, dy: number, rotation: number) {
  const angle = (-rotation * Math.PI) / 180;
  return {
    x: dx * Math.cos(angle) - dy * Math.sin(angle),
    y: dx * Math.sin(angle) + dy * Math.cos(angle),
  };
}

export function CanvasStage({ document: theme, trial, onDropFiles, live, selectedIds, onSelect, onMove, onResize, onRotate }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const overlay = useRef<SVGSVGElement>(null);
  const frame = useRef<HTMLCanvasElement>(null);
  const drag = useRef<MoveDrag | HandleDrag | null>(null);

  const [positions, setPositions] = useState<LayerPosition[]>([]);
  const [guides, setGuides] = useState<{ axis: "x" | "y"; value: number }[]>([]);
  // "fit" follows the window; "free" is the number set with Ctrl + wheel.
  const [zoom, setZoom] = useState<"fit" | "one" | "two" | "free">("fit");
  const [freeZoom, setFreeZoom] = useState(1);
  const [available, setAvailable] = useState(320);
  const scaleRef = useRef(1);
  // What a file held over the canvas would become if it were let go now.
  const [dropping, setDropping] = useState<FileUse | null>(null);
  const [assetsReady, setAssetsReady] = useState(0);
  // Text can ask for a sensor too. Polling only for a metrics layer meant a
  // text layer holding {CPU_TEMP} or {GPU_FREQ} never had a reading to show and
  // rendered a dash, which looked like the sensor was missing rather than
  // unasked for.
  const hasMetrics = theme.layers.some(
    (layer) =>
      layer.visible &&
      (layer.type === "metrics" ||
        (layer.type === "animation" && materialUsesTelemetry(layer.content)) ||
        (layer.type === "text" && hasMetricVariables(String(layer.content.text ?? ""))))
  );
  const telemetry = useTelemetry(hasMetrics);
  const wantsAudio = theme.layers.some(
    (layer) => layer.visible && layer.type === "animation" && readAnimationConfig(layer.content).audioSource === "system"
  );
  useAudioLevel(wantsAudio);

  useEffect(() => {
    let active = true;
    void preloadThemeMedia(theme).then(() => {
      if (active) setAssetsReady((value) => value + 1);
    });
    return () => {
      active = false;
    };
  }, [theme]);

  const captureLayers = theme.layers.filter((layer) => layer.visible && layer.type === "capture");
  useEffect(() => {
    if (captureLayers.length === 0) return;
    const interval = setInterval(() => {
      const now = performance.now();
      for (const layer of captureLayers) void pullCaptureFrame(layer, now);
    }, 60);
    return () => clearInterval(interval);
  }, [theme.layers]);

  // One paint loop: the same routine that feeds the display, on the same clock.
  const painted = positions.length === 0
    ? theme
    : {
        ...theme,
        layers: theme.layers.map((layer) => {
          const moved = positions.find((position) => position.id === layer.id);
          return moved ? { ...layer, transform: { ...layer.transform, x: moved.x, y: moved.y } } : layer;
        }),
      };
  const paintedRef = useRef(painted);
  paintedRef.current = painted;
  const telemetryRef = useRef(telemetry);
  telemetryRef.current = telemetry;

  useEffect(() => {
    const paint = (timestamp: number) => {
      const element = frame.current;
      const ctx = element?.getContext("2d");
      if (ctx) drawThemeToCanvas(ctx, paintedRef.current, timestamp, telemetryRef.current);
    };

    // While the display is being fed, paint on the very tick that produces its
    // frame, with that tick's timestamp. Painting separately on
    // requestAnimationFrame drew a different moment of the animation than the
    // one the panel was given, which read as the panel stuttering.
    if (isLiveClockRunning()) {
      paint(liveClockNow());
      return subscribeLiveClock(paint);
    }

    // Nothing is being sent: follow the monitor, so the editor stays smooth.
    let handle = 0;
    const tick = () => {
      paint(performance.now());
      handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [assetsReady, live]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      // Room left for the frame around the canvas and the rotation handle.
      setAvailable(Math.max(160, Math.min(entry.contentRect.width - 56, entry.contentRect.height - 64)));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      if (drag.current || event.deltaY === 0) return;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 320 : 1);
      setFreeZoom(Math.min(4, Math.max(0.25, scaleRef.current * Math.exp(-delta * 0.002))));
      setZoom("free");
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, []);

  function cancelDrag() {
    drag.current = null;
    setPositions([]);
    setGuides([]);
  }

  useEffect(() => {
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancelDrag();
    };
    window.addEventListener("keydown", cancel);
    window.addEventListener("blur", cancelDrag);
    return () => {
      window.removeEventListener("keydown", cancel);
      window.removeEventListener("blur", cancelDrag);
    };
  }, []);

  // Free zoom is the number the user set, not a number trimmed to fit. Clamping
  // it to the viewport meant it could never exceed about 1x in a column this
  // wide, so Ctrl + wheel looked like it did nothing at all; the viewport
  // scrolls instead.
  const scale = zoom === "one" ? 1 : zoom === "two" ? 2 : zoom === "fit" ? Math.min(3, available / LCD_CANVAS_SIZE) : freeZoom;
  scaleRef.current = scale;
  const selectedLayer = selectedIds.length === 1
    ? theme.layers.find((layer) => layer.id === selectedIds[0]) ?? null
    : null;
  // The live position of the selected layer, so the handles travel with it.
  const selectedLive = selectedLayer
    ? positions.find((position) => position.id === selectedLayer.id) ?? selectedLayer.transform
    : { x: 0, y: 0 };
  const selectedCircle = selectedLayer !== null && isCircularMetric(selectedLayer);
  const selectedDiameter = selectedLayer ? Math.min(selectedLayer.transform.width, selectedLayer.transform.height) : 0;
  const selectedLeft = selectedLayer ? (selectedLayer.transform.width - selectedDiameter) / 2 : 0;
  const selectedTop = selectedLayer ? (selectedLayer.transform.height - selectedDiameter) / 2 : 0;

  function handlePointerMove(event: React.PointerEvent<SVGSVGElement>) {
    const active = drag.current;
    if (!active || event.pointerId !== active.pointer) return;

    const dx = (event.clientX - active.startX) / active.scale;
    const dy = (event.clientY - active.startY) / active.scale;

    if (active.kind === "move") {
      const result = moveWithGuides(theme.layers, active.ids, dx, dy, 4 / active.scale);
      active.positions = result.positions;
      setPositions(result.positions);
      setGuides(result.guides);
      return;
    }

    const origin = active.origin;
    if (active.handle === "rotate") {
      const centreX = origin.x + origin.width / 2;
      const centreY = origin.y + origin.height / 2;
      const box = overlay.current!.getBoundingClientRect();
      const pointerX = ((event.clientX - box.left) / box.width) * LCD_CANVAS_SIZE;
      const pointerY = ((event.clientY - box.top) / box.height) * LCD_CANVAS_SIZE;
      const radians = Math.atan2(pointerY - centreY, pointerX - centreX);
      let degrees = Math.round((radians * 180) / Math.PI + 90);
      // Shift snaps to 15°, which is how people usually want a tidy angle.
      if (event.shiftKey) degrees = Math.round(degrees / 15) * 15;
      onRotate(active.layerId, ((degrees + 180) % 360) - 180);
      return;
    }

    const local = toLocal(dx, dy, origin.rotation);
    const resizedLayer = theme.layers.find((layer) => layer.id === active.layerId);
    if (resizedLayer && isCircularMetric(resizedLayer)) {
      // A dial is always round. Resize its diameter around the same centre,
      // rather than changing an invisible side of a rectangular layer box.
      const radialDelta = active.handle === "e" ? local.x
        : active.handle === "w" ? -local.x
        : active.handle === "s" ? local.y
        : active.handle === "n" ? -local.y : 0;
      const size = Math.max(MIN_SIDE, Math.min(origin.width, origin.height) + radialDelta * 2);
      onResize(active.layerId, {
        x: Math.round(origin.x + origin.width / 2 - size / 2),
        y: Math.round(origin.y + origin.height / 2 - size / 2),
        width: Math.round(size),
        height: Math.round(size),
      });
      return;
    }
    let { x, y, width, height } = origin;

    if (active.handle.includes("w")) {
      width = Math.max(MIN_SIDE, origin.width - local.x);
      x = origin.x + (origin.width - width);
    }
    if (active.handle.includes("e")) {
      width = Math.max(MIN_SIDE, origin.width + local.x);
    }
    if (active.handle.includes("n")) {
      height = Math.max(MIN_SIDE, origin.height - local.y);
      y = origin.y + (origin.height - height);
    }
    if (active.handle.includes("s")) {
      height = Math.max(MIN_SIDE, origin.height + local.y);
    }

    onResize(active.layerId, {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
    });
  }

  function handlePointerUp(event: React.PointerEvent<SVGSVGElement>) {
    const active = drag.current;
    if (!active || active.pointer !== event.pointerId) return;
    drag.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
    setGuides([]);

    if (active.kind === "move") {
      const changed = active.positions.some((position) => {
        const original = theme.layers.find((layer) => layer.id === position.id)?.transform;
        return original && (position.x !== original.x || position.y !== original.y);
      });
      if (changed) onMove(active.positions);
      // A plain click with a layer active picks what is under the pointer;
      // with Alt, the next one down at that spot.
      const travelled = Math.hypot(event.clientX - active.startX, event.clientY - active.startY) > 3;
      if (active.kept && !changed && !travelled) {
        const under = layersAt(event);
        const current = under.findIndex((layer) => selectedIds.includes(layer.id));
        const next = event.altKey ? under[(current + 1) % under.length] : under[0];
        onSelect(next ? [next.id] : []);
      }
      setPositions([]);
    }
  }

  /** Layers under the pointer that can be taken hold of, topmost first, masks after the rest. */
  function layersAt(event: { clientX: number; clientY: number }): ThemeLayer[] {
    const box = overlay.current!.getBoundingClientRect();
    const px = ((event.clientX - box.left) / box.width) * LCD_CANVAS_SIZE;
    const py = ((event.clientY - box.top) / box.height) * LCD_CANVAS_SIZE;
    const hit = [...theme.layers].reverse().filter((layer) => {
      if (!canBeMoved(layer)) return false;
      const { x, y, width, height, rotation } = layer.transform;
      const local = toLocal(px - x - width / 2, py - y - height / 2, rotation);
      return Math.abs(local.x) <= width / 2 && Math.abs(local.y) <= height / 2;
    });
    // A mask covers what it cuts: picking it first would hide the layer itself.
    return [...hit.filter((layer) => layer.type !== "mask"), ...hit.filter((layer) => layer.type === "mask")];
  }

  function handlePointerDown(event: React.PointerEvent<SVGSVGElement>) {
    if (event.button !== 0 || !event.isPrimary || drag.current) return;
    event.preventDefault();
    if (event.ctrlKey || event.shiftKey) {
      const id = layersAt(event)[0]?.id;
      if (id) onSelect(selectedIds.includes(id) ? selectedIds.filter((item) => item !== id) : [...selectedIds, id]);
      return;
    }
    // The active layer moves from anywhere on the canvas, so one lying under
    // another can be dragged without hunting for an edge that shows.
    const active = theme.layers.filter((layer) => selectedIds.includes(layer.id) && canBeMoved(layer)).map((layer) => layer.id);
    const kept = active.length > 0;
    const ids = kept ? active : layersAt(event).slice(0, 1).map((layer) => layer.id);
    if (!kept) onSelect(ids);
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      kind: "move",
      pointer: event.pointerId,
      ids,
      kept,
      startX: event.clientX,
      startY: event.clientY,
      positions: [],
      scale: event.currentTarget.getBoundingClientRect().width / LCD_CANVAS_SIZE,
    };
  }

  // The selected outlines last, so nothing is drawn over them.
  const outlined = theme.layers
    .filter((layer) => layer.visible && layer.type !== "correction" && hasCanvasSource(layer))
    .sort((a, b) => Number(selectedIds.includes(a.id)) - Number(selectedIds.includes(b.id)));

  return (
    <section className="canvas-stage" aria-label={t("LCD preview")}>
      {trial && (
        <p className="trial-note">
          {t("Trying out")}: <b>{trial}</b>
        </p>
      )}
      <div
        className="canvas-viewport"
        ref={viewport}
        data-dropping={dropping ?? undefined}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          setDropping(event.shiftKey ? "mask" : "media");
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(null);
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          setDropping(null);
          onDropFiles(Array.from(event.dataTransfer.files), event.shiftKey ? "mask" : "media");
        }}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) onSelect([]);
        }}
      >
        {dropping && (
          <p className="drop-note">
            <b>{t(dropping === "mask" ? "Drop to add a mask" : "Drop to add a layer")}</b>
            <span>{t(dropping === "mask" ? "Let go of Shift for an ordinary layer" : "Hold Shift to use the file as a mask")}</span>
          </p>
        )}
        <div className="canvas-stack" style={{ width: LCD_CANVAS_SIZE * scale, height: LCD_CANVAS_SIZE * scale }}>
          <canvas
            ref={frame}
            width={LCD_CANVAS_SIZE}
            height={LCD_CANVAS_SIZE}
            className="canvas-frame"
            aria-hidden="true"
          />
          <svg
            ref={overlay}
            className="canvas-overlay"
            width={LCD_CANVAS_SIZE * scale}
            height={LCD_CANVAS_SIZE * scale}
            viewBox={`0 0 ${LCD_CANVAS_SIZE} ${LCD_CANVAS_SIZE}`}
            role="group"
            aria-label={t("320 by 320 LCD canvas")}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={cancelDrag}
            onLostPointerCapture={() => {
              if (drag.current) cancelDrag();
            }}
          >
            {outlined.map((layer) => {
                const { width, height, rotation } = layer.transform;
                const { x, y } = positions.find((position) => position.id === layer.id) ?? layer.transform;
                const circular = isCircularMetric(layer);
                const radius = Math.min(width, height) / 2;
                return (
                  <g
                    key={layer.id}
                    transform={`translate(${x} ${y}) rotate(${rotation} ${width / 2} ${height / 2})`}
                    role="button"
                    tabIndex={layer.locked ? -1 : 0}
                    aria-label={`${t("Select")} ${layer.name}`}
                    aria-pressed={selectedIds.includes(layer.id)}
                    style={{ pointerEvents: layer.locked ? "none" : undefined }}
                    onKeyDown={(event) => {
                      if (!layer.locked && (event.key === "Enter" || event.key === " ")) {
                        event.preventDefault();
                        onSelect([layer.id]);
                      }
                    }}
                  >
                    {circular
                      ? <circle cx={width / 2} cy={height / 2} r={radius} fill="transparent" />
                      : <rect width={width} height={height} fill="transparent" />}
                    {selectedIds.includes(layer.id) && (circular ? (
                      <circle
                        className="canvas-selection"
                        cx={width / 2}
                        cy={height / 2}
                        r={radius}
                        fill="none"
                        stroke="var(--accent)"
                        vectorEffect="non-scaling-stroke"
                        pointerEvents="none"
                      />
                    ) : (
                      <rect
                        className="canvas-selection"
                        width={width}
                        height={height}
                        fill="none"
                        stroke="var(--accent)"
                        vectorEffect="non-scaling-stroke"
                        pointerEvents="none"
                      />
                    ))}
                  </g>
                );
              })}

            {/* A correction layer has no geometry — applyCorrection never reads
                its transform — so a box with handles around it invited a drag
                that does nothing. */}
            {selectedLayer && !selectedLayer.locked && selectedLayer.type !== "correction" && hasCanvasSource(selectedLayer) && (
              // Placed on the layer's live position, the same one the outline
              // uses. Reading the saved transform here left the handles and the
              // rotation arm standing still while the layer was dragged away.
              <g
                transform={`translate(${selectedLive.x} ${selectedLive.y}) rotate(${selectedLayer.transform.rotation} ${selectedLayer.transform.width / 2} ${selectedLayer.transform.height / 2})`}
              >
                <line
                  x1={selectedLayer.transform.width / 2}
                  y1={selectedCircle ? selectedTop : 0}
                  x2={selectedLayer.transform.width / 2}
                  y2={(selectedCircle ? selectedTop : 0) - 16 / scale}
                  stroke="var(--accent)"
                  vectorEffect="non-scaling-stroke"
                  pointerEvents="none"
                />
                <circle
                  className="canvas-handle canvas-handle-rotate"
                  cx={selectedLayer.transform.width / 2}
                  cy={(selectedCircle ? selectedTop : 0) - 22 / scale}
                  r={7 / scale}
                  strokeWidth={1.5 / scale}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const svg = overlay.current!;
                    svg.setPointerCapture(event.pointerId);
                    drag.current = {
                      kind: "handle",
                      pointer: event.pointerId,
                      handle: "rotate",
                      layerId: selectedLayer.id,
                      startX: event.clientX,
                      startY: event.clientY,
                      scale: svg.getBoundingClientRect().width / LCD_CANVAS_SIZE,
                      origin: { ...selectedLayer.transform },
                    };
                  }}
                >
                  <title>{t("Drag to rotate · Shift snaps to 15°")}</title>
                </circle>
                {HANDLES.filter((handle) => !selectedCircle || ["n", "e", "s", "w"].includes(handle.id)).map((handle) => (
                  <rect
                    key={handle.id}
                    className="canvas-handle"
                    width={8 / scale}
                    height={8 / scale}
                    x={(selectedCircle ? selectedLeft + selectedDiameter * handle.x : selectedLayer.transform.width * handle.x) - 4 / scale}
                    y={(selectedCircle ? selectedTop + selectedDiameter * handle.y : selectedLayer.transform.height * handle.y) - 4 / scale}
                    onPointerDown={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      const svg = overlay.current!;
                      svg.setPointerCapture(event.pointerId);
                      drag.current = {
                        kind: "handle",
                        pointer: event.pointerId,
                        handle: handle.id,
                        layerId: selectedLayer.id,
                        startX: event.clientX,
                        startY: event.clientY,
                        scale: svg.getBoundingClientRect().width / LCD_CANVAS_SIZE,
                        origin: { ...selectedLayer.transform },
                      };
                    }}
                  />
                ))}
              </g>
            )}

            {/* Size and angle under the selection: the numbers people look
                for in the panel, right where the hand is. */}
            {selectedLayer && selectedLayer.type !== "correction" && hasCanvasSource(selectedLayer) && (
              <text
                className="canvas-readout"
                x={selectedLive.x + selectedLayer.transform.width / 2}
                y={Math.min(LCD_CANVAS_SIZE - 4 / scale, selectedLive.y + selectedLayer.transform.height + 16 / scale)}
                fontSize={11 / scale}
                strokeWidth={3 / scale}
                textAnchor="middle"
                pointerEvents="none"
              >
                {`${Math.round(selectedLayer.transform.width)} × ${Math.round(selectedLayer.transform.height)} · ${Math.round(selectedLayer.transform.rotation)}°`}
              </text>
            )}

            {guides.map((guide) => (
              <line
                key={guide.axis}
                stroke="var(--accent)"
                strokeDasharray="3 3"
                vectorEffect="non-scaling-stroke"
                pointerEvents="none"
                x1={guide.axis === "x" ? guide.value : 0}
                y1={guide.axis === "y" ? guide.value : 0}
                x2={guide.axis === "x" ? guide.value : LCD_CANVAS_SIZE}
                y2={guide.axis === "y" ? guide.value : LCD_CANVAS_SIZE}
              />
            ))}
          </svg>
        </div>
      </div>

      <div className="canvas-zoombar">
        <div className="lcd-zoom-controls" aria-label={t("LCD preview zoom")}>
          <button type="button" aria-pressed={zoom === "fit"} onClick={() => setZoom("fit")}>
            {t("Fit window")}
          </button>
          <button type="button" aria-pressed={zoom === "one"} onClick={() => setZoom("one")}>
            1:1
          </button>
          <button type="button" aria-pressed={zoom === "two"} onClick={() => setZoom("two")}>
            ×2
          </button>
        </div>
        <span className="canvas-zoom-label">
          {Math.round(scale * 100)}%{t(" · Ctrl + wheel / pinch")}
        </span>
      </div>
    </section>
  );
}
