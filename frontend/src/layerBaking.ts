/**
 * Baking: draw a layer that cannot change once, then reuse the picture.
 *
 * A frame is rebuilt thirty times a second, and most of that work is usually
 * spent redrawing things that are identical to last time — a photograph being
 * scaled, a mask decoded from a file, a colour filter applied over
 * both. None of that depends on the clock, so it is done once and kept.
 *
 * What is deliberately never baked is anything with a live input: metrics,
 * screen capture, animation presets, text holding a variable, and media with a
 * timeline. Baking those would freeze exactly the thing the user wants moving.
 *
 * The cache is keyed by a fingerprint of everything that affects how the layer
 * draws, so editing a layer invalidates it by construction rather than by
 * anyone remembering to clear it.
 */

import { invoke, isTauri } from "@tauri-apps/api/core";
import { hasDynamicVariables } from "./textVariables";
import { isImageReady, isPlayable } from "./mediaManager";
import { readEffect, type ThemeDocument, type ThemeLayer } from "./themeDocument";

interface Baked {
  fingerprint: string;
  canvas: HTMLCanvasElement;
}

/** By theme and layer: a duplicated theme keeps the layer ids of its original. */
const cache = new Map<string, Baked>();

/**
 * How each layer looks in the saved theme, and which picture of it is on disk,
 * by the same key. Only a saved layer is worth a file: while one is dragged or
 * typed into, every frame is a new picture, and storing those wrote to the disk
 * thirty times a second and threw away the picture the saved theme needs.
 */
const saved = new Map<string, string>();
const onDisk = new Map<string, string>();

function memoryKey(themeId: string, layer: ThemeLayer): string {
  return `${themeId}/${layer.id}`;
}

/** Layer ids drawn from cache during the last frame, for the editor's status line. */
let lastServed = new Set<string>();
let served = new Set<string>();

/** The layer being tried out from the palette. It is gone in a moment, so nothing of it is stored. */
export const TRIAL_LAYER_ID = "trial";

/**
 * True when nothing about this layer's own drawing depends on the clock.
 *
 * Masks and corrections are absent on purpose: they are not drawn on a surface
 * of their own, they reach into the surfaces of other layers, and their scope
 * can name layers anywhere in the document. Baking them would mean baking a
 * whole chain, which is only safe when the chain owns everything its masks
 * touch — so they are left to run each frame.
 */
export function isStaticLayer(layer: ThemeLayer): boolean {
  if (layer.id === TRIAL_LAYER_ID) return false;
  switch (layer.type) {
    case "metrics":
    case "capture":
    case "animation":
      return false;
    case "text": {
      const text = typeof layer.content.text === "string" ? layer.content.text : "";
      return !hasDynamicVariables(text);
    }
    case "media": {
      const assetPath = typeof layer.content.assetPath === "string" ? layer.content.assetPath : "";
      const kind = typeof layer.content.kind === "string" ? layer.content.kind : "image";
      // The slices of a glitch jump about, whatever they are cut from.
      return !isPlayable(assetPath, kind) && !readEffect(layer.content, "glitch").enabled;
    }
    default:
      return false;
  }
}

/** Everything that changes how the layer draws. Anything else must not matter. */
function fingerprint(layer: ThemeLayer): string {
  return JSON.stringify([layer.type, layer.transform, layer.content, layer.visible]);
}

/**
 * A short, stable name for a fingerprint, so it can be part of a filename.
 *
 * Not a security hash — a collision costs one wrong picture until the layer is
 * touched again, and the strings being hashed are this app's own.
 */
function digest(value: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < value.length; i++) {
    a = Math.imul(a ^ value.charCodeAt(i), 0x01000193) >>> 0;
    b = Math.imul(b + value.charCodeAt(i) + i, 0x85ebca6b) >>> 0;
  }
  return (a.toString(36) + b.toString(36)).slice(0, 13);
}

function cacheKey(layer: ThemeLayer): string {
  // The layer id leads, because storage removes stale entries by that prefix.
  return `${layer.id}-${digest(fingerprint(layer))}`;
}

/**
 * Keeps the picture on disk as well, beside the theme.
 *
 * Only the first frame after a restart is at stake: the cache in memory already
 * removes the cost from the second frame onwards. Storing is fire and forget —
 * a cache that fails to save is a slower frame, not an error worth showing.
 */
async function persist(themeId: string, layer: ThemeLayer, canvas: HTMLCanvasElement): Promise<void> {
  if (!isTauri() || !themeId) return;
  const id = memoryKey(themeId, layer);
  const key = cacheKey(layer);
  if (saved.get(id) !== fingerprint(layer) || onDisk.get(id) === key) return;
  onDisk.set(id, key);
  try {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) return;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // Saved again or deleted while the picture was being compressed.
    if (onDisk.get(id) !== key) return;
    await invoke("write_baked_layer", bytes, { headers: { "theme-id": themeId, "layer-id": layer.id, key } });
  } catch {
    // Not worth reporting: the picture is still in memory for this run.
  }
}

/**
 * Tells the cache what is stored for a theme: call it with every document that
 * was read from the disk or written to it. Pictures already drawn for it are
 * stored now, the rest when they are first drawn.
 */
export function rememberSavedTheme(theme: ThemeDocument): void {
  for (const layer of theme.layers) {
    if (!isStaticLayer(layer)) continue;
    const id = memoryKey(theme.id, layer);
    const print = fingerprint(layer);
    saved.set(id, print);
    const entry = cache.get(id);
    if (entry?.fingerprint === print) void persist(theme.id, layer, entry.canvas);
  }
}

/**
 * Loads what was stored for a theme's static layers, before the first frame.
 *
 * Call this alongside preloading media: the renderer is synchronous and cannot
 * wait for a file while painting.
 */
export async function primeBakedLayers(themeId: string, layers: ThemeLayer[]): Promise<void> {
  if (!isTauri() || !themeId) return;
  await Promise.all(
    layers
      .filter((layer) => layer.visible && isStaticLayer(layer))
      .filter((layer) => {
        const id = memoryKey(themeId, layer);
        const print = fingerprint(layer);
        // An unsaved layer has no picture on disk to look for.
        return saved.get(id) === print && cache.get(id)?.fingerprint !== print;
      })
      .map(async (layer) => {
        try {
          const bytes = await invoke<ArrayBuffer>("read_baked_layer", {
            themeId,
            key: cacheKey(layer),
          });
          if (bytes.byteLength === 0) return;
          const blob = new Blob([bytes], { type: "image/png" });
          const bitmap = await createImageBitmap(blob);
          const canvas = document.createElement("canvas");
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
          bitmap.close();
          const id = memoryKey(themeId, layer);
          // The layer was saved again while its old picture was being read.
          if (saved.get(id) !== fingerprint(layer)) return;
          cache.set(id, { fingerprint: fingerprint(layer), canvas });
          onDisk.set(id, cacheKey(layer));
        } catch {
          // No cached copy, or it could not be decoded: it will be drawn once.
        }
      })
  );
}

/**
 * Hands back the stored picture for a layer, or null when it has to be drawn.
 *
 * The caller must not draw into what it gets back: the cache would be painted
 * over by the masks and corrections that run later in the frame.
 */
export function takeBakedLayer(layer: ThemeLayer, themeId = ""): HTMLCanvasElement | null {
  if (!isStaticLayer(layer)) return null;
  const entry = cache.get(memoryKey(themeId, layer));
  if (!entry || entry.fingerprint !== fingerprint(layer)) return null;
  served.add(layer.id);
  return entry.canvas;
}

/** Stores a freshly drawn layer, if it is one that can be reused at all. */
export function bakeLayer(layer: ThemeLayer, source: HTMLCanvasElement, themeId = ""): void {
  if (!isStaticLayer(layer)) return;
  // Drawn before its file had decoded, the layer is empty. Its fingerprint says
  // nothing about that, so the empty picture would stay for good.
  if (layer.type === "media" && layer.content.assetPath && !isImageReady(themeId, String(layer.content.assetPath))) return;
  const canvas = document.createElement("canvas");
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.drawImage(source, 0, 0);
  cache.set(memoryKey(themeId, layer), { fingerprint: fingerprint(layer), canvas });
  void persist(themeId, layer, canvas);
}

/** Called once a frame, so the status line describes the frame just drawn. */
export function endBakingFrame(): void {
  lastServed = served;
  served = new Set();
}

/** How many layers the last frame took from cache, for the editor to show. */
export function bakedLayerIds(): ReadonlySet<string> {
  return lastServed;
}

/** Drops the pictures of one theme, once it is deleted. */
export function forgetThemeBakes(themeId: string): void {
  for (const map of [cache, saved, onDisk]) {
    for (const key of map.keys()) if (key.startsWith(`${themeId}/`)) map.delete(key);
  }
}

/** Drops every picture, for when what they were drawn with has changed. */
export function forgetBakedLayers(): void {
  cache.clear();
  onDisk.clear();
  lastServed = new Set();
  served = new Set();
}
