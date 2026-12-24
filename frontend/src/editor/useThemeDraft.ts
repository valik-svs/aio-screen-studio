import { useCallback, useEffect, useRef, useState } from "react";
import {
  createAnimationLayer,
  createCaptureLayer,
  createCorrectionLayer,
  createMaskLayer,
  createMediaLayer,
  createMetricsLayer,
  createTextLayer,
  LCD_CANVAS_SIZE,
  nextLayerNumber,
  nextMediaLayerNumber,
  nextMetricsLayerNumber,
  nextTextLayerNumber,
  type LayerType,
  type ThemeAsset,
  type ThemeDocument,
  type ThemeLayer,
} from "../themeDocument";
import { forgetLayerClock } from "../playbackClock";
import { t } from "../i18n";
import { layerTypeLabel } from "./layerTypes";
import { fitToText } from "./textFit";

/** What a new layer starts with, on top of the defaults of its type. */
export interface LayerSeed {
  name?: string;
  content?: Record<string, unknown>;
  transform?: Partial<ThemeLayer["transform"]>;
}

/**
 * The document being edited, kept in memory.
 *
 * Every control writes here straight away, so the canvas and the live display
 * follow the hand immediately; only Save puts it on disk. Undo and redo walk
 * this draft, so they no longer touch the disk either.
 */
export interface ThemeDraft {
  document: ThemeDocument | null;
  dirty: boolean;
  saving: boolean;
  error: string | null;
  canUndo: boolean;
  canRedo: boolean;
  update: (next: ThemeDocument) => void;
  patchLayer: (layerId: string, patch: Partial<ThemeLayer>) => void;
  patchTransform: (layerId: string, patch: Partial<ThemeLayer["transform"]>) => void;
  patchContent: (layerId: string, patch: Record<string, unknown>) => void;
  /** Adds a layer, with the file it was made from if there is one. */
  addLayer: (type: LayerType, seed?: LayerSeed, asset?: ThemeAsset) => string | null;
  duplicateLayer: (layerId: string) => string | null;
  removeLayer: (layerId: string) => void;
  moveLayer: (layerId: string, direction: -1 | 1) => void;
  reorderLayer: (sourceId: string, targetId: string) => void;
  rename: (name: string) => void;
  undo: () => void;
  redo: () => void;
  /** Opens a gesture: until the matching endGesture, edits make one undo step. */
  beginGesture: () => void;
  endGesture: () => void;
  save: () => Promise<boolean>;
  discard: () => void;
}

/** Content a layer starts with when its type is chosen or changed. */
export function defaultContentFor(type: LayerType): Record<string, unknown> {
  switch (type) {
    case "text":
      return { text: "Text", fontSize: 28, fontFamily: "Segoe UI, sans-serif", color: "#ffffff", align: "center" };
    case "media":
      return { assetId: "", assetPath: "", kind: "image", loop: true, speed: 1 };
    case "metrics":
      return {
        metric: "cpu_usage",
        style: "circular",
        min: 0,
        max: 100,
        color: "#5b8cff",
        track: "#1d2430",
        thickness: 14,
        showValue: true,
      };
    case "mask":
      return { source: null, shape: "circle", radius: 0.5, softness: 0.15, scope: "below-all", invert: false };
    case "correction":
      return { brightness: 1, contrast: 1, saturation: 1, hue: 0, scope: "below-all" };
    case "animation":
      return { preset: "matrix", color: "#57d98a", density: 0.6, speed: 1, scale: 1, direction: "forward", audioSource: "none", reaction: "volume", audioSensitivity: 1 };
    case "capture":
      return { source: null, windowId: "", windowTitle: "", x: 0, y: 0, width: 240, height: 240, fps: 5 };
  }
}

function newLayer(type: LayerType, layers: ThemeLayer[]): ThemeLayer {
  const id = crypto.randomUUID();
  let template: ThemeLayer;
  switch (type) {
    case "text": template = createTextLayer(id, nextTextLayerNumber(layers)); break;
    case "media": template = createMediaLayer(id, nextMediaLayerNumber(layers), "", ""); break;
    case "metrics": template = createMetricsLayer(id, nextMetricsLayerNumber(layers)); break;
    case "mask": template = createMaskLayer(id, nextLayerNumber(layers, "mask", "Mask")); break;
    case "correction": template = createCorrectionLayer(id, nextLayerNumber(layers, "correction", "Correction")); break;
    case "animation": template = createAnimationLayer(id, nextLayerNumber(layers, "animation", "Animation")); break;
    case "capture": template = createCaptureLayer(id, nextLayerNumber(layers, "capture", "Capture")); break;
  }
  // Keep the text entry where people already expect it; only the other layer
  // types needed their own geometry instead of inheriting this wide text box.
  const transform = type === "text"
    ? { ...template.transform, x: 20, y: 120, width: 280, height: 80 }
    : template.transform;
  return { ...template, transform: placeInFreeSpace(transform, layers), content: defaultContentFor(type) };
}

/** "Clock", then "Clock 2": a copy of "Clock 2" becomes "Clock 3", not "Clock 2 2". */
export function uniqueLayerName(wanted: string, layers: ThemeLayer[]): string {
  const names = new Set(layers.map((layer) => layer.name));
  if (!names.has(wanted)) return wanted;
  const base = wanted.replace(/ \d+$/, "");
  let number = 2;
  while (names.has(`${base} ${number}`)) number += 1;
  return `${base} ${number}`;
}

/**
 * The document with one more layer, and that layer. The palette draws its
 * try-outs through this too, so what was seen is what a click adds.
 */
export function withNewLayer(
  theme: ThemeDocument,
  type: LayerType,
  seed?: LayerSeed,
  asset?: ThemeAsset
): { document: ThemeDocument; layer: ThemeLayer } {
  let layer = newLayer(type, theme.layers);
  layer.name = uniqueLayerName(seed?.name || t(layerTypeLabel(type)), theme.layers);
  layer.content = { ...layer.content, ...seed?.content };
  layer.transform = { ...layer.transform, ...seed?.transform };
  if (type === "text") layer = fitToText({ ...layer, content: { ...layer.content, autoSize: true } });
  if (type === "text" || seed?.transform) layer.transform = placeInFreeSpace(layer.transform, theme.layers);

  // A full-screen picture or animation is a background: it goes above the
  // backgrounds already there, and under everything else instead of hiding it.
  const covers = (item: ThemeLayer) => (item.type === "media" || item.type === "animation") && isBackdrop(item.transform);
  let at = theme.layers.length;
  if (covers(layer)) {
    at = theme.layers.reduce((after, item, index) => (item.visible && covers(item) ? index + 1 : after), 0);
  }
  return {
    document: {
      ...theme,
      assets: asset ? [...theme.assets, asset] : theme.assets,
      layers: [...theme.layers.slice(0, at), layer, ...theme.layers.slice(at)],
    },
    layer,
  };
}

type Rect = Pick<ThemeLayer["transform"], "x" | "y" | "width" | "height">;

function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** A layer covering (nearly) the whole screen is a backdrop, not something to avoid. */
export function isBackdrop(rect: Rect): boolean {
  return rect.width * rect.height >= LCD_CANVAS_SIZE * LCD_CANVAS_SIZE * 0.9;
}

/**
 * Where a new layer goes: the spot it overlaps the visible layers least,
 * nearest the centre among equals. Testers added a gauge and then text, and
 * both landed in the middle, one on top of the other. A backdrop keeps its
 * full-screen place.
 */
export function placeInFreeSpace<T extends Rect>(transform: T, layers: ThemeLayer[]): T {
  if (isBackdrop(transform)) return transform;
  const obstacles = layers
    .filter((layer) => layer.visible && !isBackdrop(layer.transform))
    .map((layer) => layer.transform);
  if (obstacles.length === 0) return transform;
  const step = 10;
  const maxX = LCD_CANVAS_SIZE - transform.width;
  const maxY = LCD_CANVAS_SIZE - transform.height;
  const centre = { x: maxX / 2, y: maxY / 2 };
  let best = { x: transform.x, y: transform.y, covered: Infinity, distance: Infinity };
  for (let y = 0; y <= Math.max(0, maxY); y += step) {
    for (let x = 0; x <= Math.max(0, maxX); x += step) {
      const candidate = { x, y, width: transform.width, height: transform.height };
      const covered = obstacles.reduce((sum, rect) => sum + overlap(candidate, rect), 0);
      const distance = Math.hypot(x - centre.x, y - centre.y);
      if (covered < best.covered || (covered === best.covered && distance < best.distance)) {
        best = { x, y, covered, distance };
      }
    }
  }
  return { ...transform, x: best.x, y: best.y };
}

export function useThemeDraft(
  saved: ThemeDocument | null,
  persist: (document: ThemeDocument) => Promise<ThemeDocument | null>
): ThemeDraft {
  const [document, setDocument] = useState<ThemeDocument | null>(saved);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [past, setPast] = useState<ThemeDocument[]>([]);
  const [future, setFuture] = useState<ThemeDocument[]>([]);
  const loadedId = useRef<string | null>(saved?.id ?? null);

  /**
   * The draft and its history, mirrored outside React state.
   *
   * These used to be written from inside `setDocument` updaters. An updater has
   * to be pure — React calls it more than once on purpose in development to
   * catch exactly this — so every edit was recorded twice and the first undo
   * restored a duplicate of the state already on screen, which looked like undo
   * doing nothing at all.
   */
  const documentRef = useRef<ThemeDocument | null>(saved);
  const pastRef = useRef<ThemeDocument[]>([]);
  const futureRef = useRef<ThemeDocument[]>([]);

  const applyDocument = useCallback((next: ThemeDocument | null) => {
    documentRef.current = next;
    setDocument(next);
  }, []);

  /**
   * An open gesture: everything from pressing the mouse to releasing it, a run
   * of wheel ticks, or typing into one field. Its edits are one undo step: the
   * first records the state before the gesture, the rest record nothing.
   * Without this a slider drag or a resize on the canvas left dozens of steps.
   */
  const gestureRef = useRef<{ depth: number; recorded: boolean }>({ depth: 0, recorded: false });

  const beginGesture = useCallback(() => {
    const gesture = gestureRef.current;
    if (gesture.depth === 0) gesture.recorded = false;
    gesture.depth += 1;
  }, []);

  const endGesture = useCallback(() => {
    const gesture = gestureRef.current;
    gesture.depth = Math.max(0, gesture.depth - 1);
    if (gesture.depth === 0) gesture.recorded = false;
  }, []);

  const rememberPast = useCallback((entry: ThemeDocument | null) => {
    if (!entry) return;
    const gesture = gestureRef.current;
    if (gesture.depth > 0) {
      if (gesture.recorded) return;
      gesture.recorded = true;
    }
    pastRef.current = [...pastRef.current, entry].slice(-60);
    setPast(pastRef.current);
    futureRef.current = [];
    setFuture(futureRef.current);
  }, []);

  // A different theme replaces the draft; a reload of the same theme must not
  // throw away edits the person has not saved yet.
  useEffect(() => {
    if (!saved) {
      documentRef.current = null;
      setDocument(null);
      loadedId.current = null;
      return;
    }
    if (loadedId.current === saved.id) return;
    loadedId.current = saved.id;
    documentRef.current = saved;
    setDocument(saved);
    setDirty(false);
    pastRef.current = [];
    futureRef.current = [];
    setPast([]);
    setFuture([]);
    setError(null);
  }, [saved]);

  const commit = useCallback(
    (next: ThemeDocument) => {
      rememberPast(documentRef.current);
      applyDocument(next);
      setDirty(true);
    },
    [applyDocument, rememberPast]
  );

  const withLayers = useCallback(
    (change: (layers: ThemeLayer[]) => ThemeLayer[]) => {
      const current = documentRef.current;
      if (!current) return;
      rememberPast(current);
      applyDocument({ ...current, layers: change(current.layers) });
      setDirty(true);
    },
    [applyDocument, rememberPast]
  );

  const patchLayer = useCallback(
    (layerId: string, patch: Partial<ThemeLayer>) => {
      withLayers((layers) => layers.map((layer) => (layer.id === layerId ? { ...layer, ...patch } : layer)));
    },
    [withLayers]
  );

  const patchTransform = useCallback(
    (layerId: string, patch: Partial<ThemeLayer["transform"]>) => {
      withLayers((layers) =>
        layers.map((layer) =>
          layer.id !== layerId
            ? layer
            : {
                ...layer,
                transform: { ...layer.transform, ...patch },
                // A size set by hand is the person's own: the box stops following the text.
                content: layer.content.autoSize === true && (patch.width !== undefined || patch.height !== undefined)
                  ? { ...layer.content, autoSize: false }
                  : layer.content,
              }
        )
      );
    },
    [withLayers]
  );

  const patchContent = useCallback(
    (layerId: string, patch: Record<string, unknown>) => {
      withLayers((layers) =>
        layers.map((layer) => {
          if (layer.id !== layerId) return layer;
          const next = { ...layer, content: { ...layer.content, ...patch } };
          return next.type === "text" && next.content.autoSize === true ? fitToText(next) : next;
        })
      );
    },
    [withLayers]
  );

  const addLayer = useCallback(
    (type: LayerType, seed?: LayerSeed, asset?: ThemeAsset): string | null => {
      const current = documentRef.current;
      if (!current) return null;
      const { document: next, layer } = withNewLayer(current, type, seed, asset);
      commit(next);
      return layer.id;
    },
    [commit]
  );

  const duplicateLayer = useCallback(
    (layerId: string): string | null => {
      if (!document) return null;
      const source = document.layers.find((layer) => layer.id === layerId);
      if (!source) return null;
      const copy: ThemeLayer = {
        ...source,
        id: crypto.randomUUID(),
        name: uniqueLayerName(source.name, document.layers),
        transform: { ...source.transform },
        content: { ...source.content },
      };
      withLayers((layers) => {
        const index = layers.findIndex((layer) => layer.id === layerId);
        const next = [...layers];
        next.splice(index + 1, 0, copy);
        return next;
      });
      return copy.id;
    },
    [document, withLayers]
  );

  const removeLayer = useCallback(
    (layerId: string) => {
      forgetLayerClock(layerId);
      withLayers((layers) => layers.filter((layer) => layer.id !== layerId));
    },
    [withLayers]
  );

  const moveLayer = useCallback(
    (layerId: string, direction: -1 | 1) => {
      withLayers((layers) => {
        const index = layers.findIndex((layer) => layer.id === layerId);
        const target = index + direction;
        if (index < 0 || target < 0 || target >= layers.length) return layers;
        const next = [...layers];
        const [moved] = next.splice(index, 1);
        next.splice(target, 0, moved);
        return next;
      });
    },
    [withLayers]
  );

  const reorderLayer = useCallback(
    (sourceId: string, targetId: string) => {
      if (sourceId === targetId) return;
      withLayers((layers) => {
        const from = layers.findIndex((layer) => layer.id === sourceId);
        const to = layers.findIndex((layer) => layer.id === targetId);
        if (from < 0 || to < 0) return layers;
        const next = [...layers];
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
        return next;
      });
    },
    [withLayers]
  );

  const rename = useCallback(
    (name: string) => {
      const current = documentRef.current;
      if (!current) return;
      applyDocument({ ...current, name });
      setDirty(true);
    },
    [applyDocument]
  );

  const undo = useCallback(() => {
    const history = pastRef.current;
    if (history.length === 0) return;
    const previous = history[history.length - 1];
    const current = documentRef.current;
    pastRef.current = history.slice(0, -1);
    setPast(pastRef.current);
    if (current) {
      futureRef.current = [...futureRef.current, current].slice(-60);
      setFuture(futureRef.current);
    }
    applyDocument(previous);
    setDirty(true);
  }, [applyDocument]);

  const redo = useCallback(() => {
    const forward = futureRef.current;
    if (forward.length === 0) return;
    const next = forward[forward.length - 1];
    const current = documentRef.current;
    futureRef.current = forward.slice(0, -1);
    setFuture(futureRef.current);
    if (current) {
      pastRef.current = [...pastRef.current, current].slice(-60);
      setPast(pastRef.current);
    }
    applyDocument(next);
    setDirty(true);
  }, [applyDocument]);

  const save = useCallback(async () => {
    if (!document) return false;
    setSaving(true);
    setError(null);
    try {
      const stored = await persist(document);
      if (!stored) {
        setError("The theme could not be saved.");
        return false;
      }
      // Edits made while the file was being written are not in it: they stay in
      // the draft, unsaved. So does another theme opened in the meantime.
      if (documentRef.current === document) {
        loadedId.current = stored.id;
        documentRef.current = stored;
        setDocument(stored);
        setDirty(false);
      }
      return true;
    } finally {
      setSaving(false);
    }
  }, [document, persist]);

  const discard = useCallback(() => {
    if (!saved) return;
    documentRef.current = saved;
    setDocument(saved);
    setDirty(false);
    pastRef.current = [];
    futureRef.current = [];
    setPast([]);
    setFuture([]);
  }, [saved]);

  return {
    document,
    dirty,
    saving,
    error,
    canUndo: past.length > 0,
    canRedo: future.length > 0,
    update: commit,
    patchLayer,
    patchTransform,
    patchContent,
    addLayer,
    duplicateLayer,
    removeLayer,
    moveLayer,
    reorderLayer,
    rename,
    undo,
    redo,
    beginGesture,
    endGesture,
    save,
    discard,
  };
}
