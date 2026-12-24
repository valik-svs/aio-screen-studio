import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  createAnimationLayer,
  createCaptureLayer,
  createCorrectionLayer,
  createMaskLayer,
  createMediaLayer,
  createMetricsLayer,
  createTextLayer,
  LCD_CANVAS_SIZE,
  nextMediaLayerNumber,
  nextLayerNumber,
  nextMetricsLayerNumber,
  nextTextLayerNumber,
  readColorFilter,
  readEffect,
  type FitMode,
  type LayerColorFilter,
  type LayerEffects,
  type LayerType,
  type ThemeAsset,
  type ThemeDocument,
} from "./themeDocument";
import type { LayerPosition } from "./canvasGeometry";
import { preloadThemeMedia, renderThemeToRgba, renderThemeThumbnail } from "./frameRenderer";
import { fileExtension, forgetThemeMedia, mediaKindForFile } from "./mediaManager";
import { loadThemeFile, saveThemeFile } from "./themeFiles";
import { t } from "./i18n";
import { DEFAULT_THEMES, materialise, matchesDefault } from "./defaultThemes";

type PlaybackStatus = { themeId: string | null; daemon: boolean; paused: boolean };

/** Keeps one import inside what the local IPC channel can carry comfortably. */
const MAX_ASSET_BYTES = 32 * 1024 * 1024;

/** Layer types the editor can copy and delete today. */
const DUPLICABLE_TYPES: LayerType[] = ["text", "media", "metrics", "mask", "correction", "animation", "capture"];

export interface ThemeSummary {
  id: string;
  name: string;
  version: number;
}

export type ThemeStarter = "empty" | "clock" | "temperature" | "photo";

/** The first layers of a theme made from a starter in the New theme dialog. */
function starterLayers(starter: ThemeStarter): ThemeDocument["layers"] {
  const id = () => crypto.randomUUID();
  switch (starter) {
    case "clock": {
      const layer = createTextLayer(id(), 1);
      return [{
        ...layer,
        name: t("Clock"),
        transform: { ...layer.transform, x: 10, y: 110, width: 300, height: 100 },
        content: { text: "{HH:MM}", fontSize: 72, fontFamily: "Segoe UI, sans-serif", color: "#ffffff", align: "center" },
      }];
    }
    case "temperature": {
      const layer = createMetricsLayer(id(), 1, "cpu_temp");
      return [{ ...layer, name: t("CPU temperature") }];
    }
    case "photo":
      return [createMediaLayer(id(), 1, "", "")];
    default:
      return [];
  }
}

/** Compares two RGBA frames a pixel at a time. */
function samePixels(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  const x = new Uint32Array(a.buffer, a.byteOffset, a.length / 4);
  const y = new Uint32Array(b.buffer, b.byteOffset, b.length / 4);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

export function useThemes() {
  const [themes, setThemes] = useState<ThemeSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedTheme, setSelectedTheme] = useState<ThemeDocument | null>(null);
  const [loadingSelectedTheme, setLoadingSelectedTheme] = useState(false);
  const [selectedThemeError, setSelectedThemeError] = useState<string | null>(null);
  const [addingTextLayer, setAddingTextLayer] = useState(false);
  const [addingMediaLayer, setAddingMediaLayer] = useState(false);
  const [addingMetricsLayer, setAddingMetricsLayer] = useState(false);
  const [addingShapeLayer, setAddingShapeLayer] = useState(false);
  const [restoringDefaults, setRestoringDefaults] = useState(false);
  const [savingLayer, setSavingLayer] = useState(false);
  const [pastDocuments, setPastDocuments] = useState<ThemeDocument[]>([]);
  const [futureDocuments, setFutureDocuments] = useState<ThemeDocument[]>([]);
  const selectedRequest = useRef(0);
  const [catalogBusy, setCatalogBusy] = useState(false);
  const catalogPending = useRef(false);
  const [appliedThemeId, setAppliedThemeId] = useState<string | null>(null);
  // The daemon draws the applied theme by itself; the window then draws nothing.
  const [appliedInDaemon, setAppliedInDaemon] = useState(false);
  const [applyingTheme, setApplyingTheme] = useState(false);
  const lastAppliedFrame = useRef<{ rgba: Uint8Array; at: number } | null>(null);
  const thumbnailRequest = useRef(0);
  const [thumbnails, setThumbnails] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith("aio_thumb_")) {
          const id = key.replace("aio_thumb_", "");
          const val = localStorage.getItem(key);
          if (val) initial[id] = val;
        }
      }
    } catch {
      // ignore
    }
    return initial;
  });

  /**
   * Restores the starter themes.
   *
   * `recreate` keeps a modified starter under "NAME-modified N" and writes the
   * original beside it; `replace` overwrites the modified one. A starter that
   * still matches its original is left alone either way.
   */
  async function restoreDefaultThemes(mode: "recreate" | "replace" = "recreate") {
    if (!isTauri() || restoringDefaults || catalogPending.current) return false;
    setRestoringDefaults(true);
    setError(null);

    try {
      const summaries = await invoke<ThemeSummary[]>("list_themes");
      const taken = new Set(summaries.map((theme) => theme.name));

      for (const starter of DEFAULT_THEMES) {
        const existing = summaries.find((theme) => theme.name === starter.name);

        if (existing) {
          const document = await loadThemeFile(existing.id);
          if (matchesDefault(document, starter)) continue;

          if (mode === "replace") {
            await saveThemeFile(materialise(starter, existing.id));
            continue;
          }

          // Keep the user's version under a free name before restoring.
          let counter = 1;
          let keptName = `${starter.name}-modified ${counter}`;
          while (taken.has(keptName)) {
            counter += 1;
            keptName = `${starter.name}-modified ${counter}`;
          }
          taken.add(keptName);
          await saveThemeFile({ ...document, name: keptName });
        }

        const created = await invoke<ThemeDocument>("create_empty_theme", { name: starter.name });
        await saveThemeFile(materialise(starter, created.id));
        taken.add(starter.name);
      }

      await loadThemes();
      return true;
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "The starter themes could not be restored.");
      return false;
    } finally {
      setRestoringDefaults(false);
    }
  }

  async function duplicateTheme(id: string) {
    if (!isTauri() || catalogPending.current || savingLayer) return;
    catalogPending.current = true; setCatalogBusy(true); setError(null);
    try {
      const copy = await invoke<ThemeDocument>("duplicate_theme", { id });
      setThemes(current => [...current, { id: copy.id, name: copy.name, version: copy.version }]);
    } catch { setError("Could not duplicate the theme."); }
    finally { catalogPending.current = false; setCatalogBusy(false); }
  }

  async function deleteTheme(id: string) {
    if (!isTauri() || catalogPending.current || savingLayer) return false;
    catalogPending.current = true; setCatalogBusy(true); setError(null);
    try {
      await invoke("delete_theme", { id, confirmed: true });
      forgetThemeMedia(id);
      setThemes(current => current.filter(theme => theme.id !== id));
      try {
        localStorage.removeItem(`aio_thumb_${id}`);
      } catch {}
      setThumbnails(prev => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      if (appliedThemeId === id) {
        setAppliedThemeId(null);
        // The panel is holding a picture from a theme that no longer exists.
        await invoke("clear_screen").catch(() => {});
      }
      if (selectedTheme?.id === id) {
        ++selectedRequest.current;
        setSelectedTheme(null); setPastDocuments([]); setFutureDocuments([]);
      }
      return true;
    } catch { setError("Could not delete the theme. Your theme has been kept."); return false; }
    finally { catalogPending.current = false; setCatalogBusy(false); }
  }

  async function renameTheme(name: string) {
    if (!selectedTheme || savingLayer || !name.trim() || name.trim().length > 120) return false;
    setSelectedThemeError(null);
    return saveLayerDocument({ ...selectedTheme, name: name.trim() }, ++selectedRequest.current, "Could not save the theme name.");
  }

  async function saveEditedDocument(document: ThemeDocument) {
    if (!selectedTheme || savingLayer || document.id !== selectedTheme.id) return false;
    setSelectedThemeError(null);
    return saveLayerDocument(document, ++selectedRequest.current, "Could not save the changes. Check the fields and try again.");
  }

  async function loadThemes() {
    if (!isTauri()) {
      setError("Theme storage is available in the desktop app.");
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const [listed, appliedId] = await Promise.all([
        invoke<ThemeSummary[]>("list_themes"),
        invoke<string | null>("applied_theme_id").catch(() => null),
      ]);
      setThemes(listed);
      setAppliedThemeId(appliedId);
      const request = ++thumbnailRequest.current;
      // Summaries do not contain artwork. Fill the gallery in the background,
      // including themes that have never been selected on this computer.
      void (async () => {
        for (const summary of listed) {
          if (request !== thumbnailRequest.current) return;
          try {
            const document = await loadThemeFile(summary.id);
            await preloadThemeMedia(document);
            if (request !== thumbnailRequest.current) return;
            const thumb = renderThemeThumbnail(document);
            setThumbnails((current) => ({ ...current, [summary.id]: thumb }));
            try { localStorage.setItem(`aio_thumb_${summary.id}`, thumb); } catch {}
          } catch {
            // One missing or damaged theme should not blank the other cards.
          }
        }
      })();
    } catch {
      setError("Themes are unavailable right now.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadThemes();
    return () => { thumbnailRequest.current++; };
  }, []);

  // Apply, the tray, the editor's live preview and startup all change who
  // draws the panel; the app process announces each change.
  useEffect(() => {
    if (!isTauri()) return;
    const take = (status: PlaybackStatus) => {
      setAppliedThemeId(status.themeId);
      setAppliedInDaemon(status.daemon);
    };
    void invoke<PlaybackStatus>("playback_status").then(take).catch(() => {});
    const unlisten = listen<PlaybackStatus>("playback-changed", (event) => take(event.payload));
    return () => { void unlisten.then((stop) => stop()); };
  }, []);

  /**
   * Makes a theme and returns its id. The name is asked for up front, and a
   * starter gives a first layer, so a new theme is not a blank "Untitled theme"
   * that people then had to find the rename field for.
   */
  async function createEmptyTheme(name?: string, starter: ThemeStarter = "empty"): Promise<string | null> {
    if (!isTauri()) return null;

    setCreating(true);
    setError(null);
    try {
      let created = await invoke<ThemeDocument>("create_empty_theme", { name: name?.trim() || null });
      const layers = starterLayers(starter);
      if (layers.length > 0) {
        created = await saveThemeFile({ ...created, layers });
      }
      setThemes((current) => [
        ...current,
        { id: created.id, name: created.name, version: created.version },
      ]);
      try {
        const thumb = renderThemeThumbnail(created);
        setThumbnails(prev => ({ ...prev, [created.id]: thumb }));
        localStorage.setItem(`aio_thumb_${created.id}`, thumb);
      } catch {}
      return created.id;
    } catch {
      setError("Could not create a theme. Please try again.");
      return null;
    } finally {
      setCreating(false);
    }
  }

  async function loadTheme(id: string) {
    if (!isTauri()) return;

    const request = ++selectedRequest.current;
    setLoadingSelectedTheme(true);
    setSavingLayer(false);
    setAddingTextLayer(false);
    setSelectedTheme(null);
    setSelectedThemeError(null);
    setPastDocuments([]);
    setFutureDocuments([]);
    try {
      const theme = await loadThemeFile(id);
      if (request === selectedRequest.current) {
        setSelectedTheme(theme);
        try {
          const thumb = renderThemeThumbnail(theme);
          setThumbnails(prev => ({ ...prev, [theme.id]: thumb }));
          localStorage.setItem(`aio_thumb_${theme.id}`, thumb);
        } catch {}
      }
    } catch {
      if (request === selectedRequest.current) {
        setSelectedThemeError("Could not open the selected theme.");
      }
    } finally {
      if (request === selectedRequest.current) setLoadingSelectedTheme(false);
    }
  }

  async function addTextLayer() {
    if (!isTauri() || !selectedTheme || addingTextLayer || savingLayer) return;

    const request = ++selectedRequest.current;
    const nextIndex = nextTextLayerNumber(selectedTheme.layers);
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: [...selectedTheme.layers, createTextLayer(crypto.randomUUID(), nextIndex)],
    };

    setAddingTextLayer(true);
    setSelectedThemeError(null);
    try {
      await saveLayerDocument(document, request, "Could not add a text layer. Please try again.");
    } finally {
      if (request === selectedRequest.current) setAddingTextLayer(false);
    }
  }

  /**
   * Imports a picked file into the theme's own assets directory and adds a media layer
   * pointing at it. Unsupported formats are rejected before anything is written.
   */
  async function addMediaLayer(file: File) {
    if (!isTauri() || !selectedTheme || addingMediaLayer || savingLayer) return false;

    const kind = mediaKindForFile(file.name);
    if (!kind) {
      setSelectedThemeError(`${file.name} is not a supported media format (PNG, JPG, WEBP, BMP or GIF).`);
      return false;
    }
    if (file.size === 0 || file.size > MAX_ASSET_BYTES) {
      setSelectedThemeError("Media files must be larger than 0 bytes and at most 32 MB.");
      return false;
    }

    const theme = selectedTheme;
    setAddingMediaLayer(true);
    setSelectedThemeError(null);
    try {
      const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
      const assetId = crypto.randomUUID();
      const asset = await invoke<ThemeAsset>("save_theme_asset", {
        themeId: theme.id,
        assetId,
        kind,
        ext: fileExtension(file.name),
        bytes,
      });

      const request = ++selectedRequest.current;
      const document: ThemeDocument = {
        ...theme,
        layers: [
          ...theme.layers,
          createMediaLayer(
            crypto.randomUUID(),
            nextMediaLayerNumber(theme.layers),
            asset.id,
            asset.path,
            kind
          ),
        ],
        assets: [...theme.assets, asset],
      };
      return await saveLayerDocument(document, request, "Could not add the media layer. Please try again.");
    } catch (err) {
      setSelectedThemeError(typeof err === "string" ? err : "Could not import the media file.");
      return false;
    } finally {
      setAddingMediaLayer(false);
    }
  }

  /** Adds a metrics widget bound to one daemon-reported value. */
  async function addMetricsLayer() {
    if (!isTauri() || !selectedTheme || addingMetricsLayer || savingLayer) return false;

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: [
        ...selectedTheme.layers,
        createMetricsLayer(crypto.randomUUID(), nextMetricsLayerNumber(selectedTheme.layers)),
      ],
    };

    setAddingMetricsLayer(true);
    setSelectedThemeError(null);
    try {
      return await saveLayerDocument(document, request, "Could not add the metrics layer. Please try again.");
    } finally {
      if (request === selectedRequest.current) setAddingMetricsLayer(false);
    }
  }

  /** Writes media playback settings: loop on or off and the playback speed. */
  async function updateMediaPlayback(layerId: string, playback: { loop?: boolean; speed?: number }) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;
    const layer = selectedTheme.layers.find((item) => item.id === layerId);
    if (!layer || layer.type !== "media") return false;
    if (playback.speed !== undefined && (!Number.isFinite(playback.speed) || playback.speed <= 0)) return false;

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((item) => item.id === layerId
        ? { ...item, content: { ...item.content, ...playback } }
        : item),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not save the playback settings. Please try again.");
  }

  /** Adds a mask layer. Its source is chosen afterwards, in the properties panel. */
  async function addMaskLayer() {
    if (!isTauri() || !selectedTheme || addingShapeLayer || savingLayer) return false;
    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: [
        ...selectedTheme.layers,
        createMaskLayer(crypto.randomUUID(), nextLayerNumber(selectedTheme.layers, "mask", "Mask")),
      ],
    };
    setAddingShapeLayer(true);
    setSelectedThemeError(null);
    try {
      return await saveLayerDocument(document, request, "Could not add the mask layer. Please try again.");
    } finally {
      if (request === selectedRequest.current) setAddingShapeLayer(false);
    }
  }

  /** Adds a colour correction layer, which works on a scope like a mask does. */
  async function addCorrectionLayer() {
    if (!isTauri() || !selectedTheme || addingShapeLayer || savingLayer) return false;
    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: [
        ...selectedTheme.layers,
        createCorrectionLayer(crypto.randomUUID(), nextLayerNumber(selectedTheme.layers, "correction", "Correction")),
      ],
    };
    setAddingShapeLayer(true);
    setSelectedThemeError(null);
    try {
      return await saveLayerDocument(document, request, "Could not add the correction layer. Please try again.");
    } finally {
      if (request === selectedRequest.current) setAddingShapeLayer(false);
    }
  }

  /** Adds a ready-made animation layer (Matrix today). */
  async function addAnimationLayer() {
    if (!isTauri() || !selectedTheme || addingShapeLayer || savingLayer) return false;
    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: [
        ...selectedTheme.layers,
        createAnimationLayer(crypto.randomUUID(), nextLayerNumber(selectedTheme.layers, "animation", "Animation")),
      ],
    };
    setAddingShapeLayer(true);
    setSelectedThemeError(null);
    try {
      return await saveLayerDocument(document, request, "Could not add the animation layer. Please try again.");
    } finally {
      if (request === selectedRequest.current) setAddingShapeLayer(false);
    }
  }

  /** Adds a capture layer; its source is chosen in the properties panel. */
  async function addCaptureLayer() {
    if (!isTauri() || !selectedTheme || addingShapeLayer || savingLayer) return false;
    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: [
        ...selectedTheme.layers,
        createCaptureLayer(crypto.randomUUID(), nextLayerNumber(selectedTheme.layers, "capture", "Capture")),
      ],
    };
    setAddingShapeLayer(true);
    setSelectedThemeError(null);
    try {
      return await saveLayerDocument(document, request, "Could not add the capture layer. Please try again.");
    } finally {
      if (request === selectedRequest.current) setAddingShapeLayer(false);
    }
  }

  /** Writes mask or correction settings; both keep everything in `content`. */
  async function updateLayerContent(layerId: string, patch: Record<string, unknown>, errorMessage: string) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;
    const layer = selectedTheme.layers.find((item) => item.id === layerId);
    if (!layer) return false;

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((item) => item.id === layerId
        ? { ...item, content: { ...item.content, ...patch } }
        : item),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, errorMessage);
  }

  /** Imports the image a file mask uses, into the theme's own assets folder. */
  async function importMaskAsset(layerId: string, file: File) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;
    const kind = mediaKindForFile(file.name);
    if (!kind) {
      setSelectedThemeError(`${file.name} is not a supported mask image (PNG, JPG, WEBP, BMP or GIF).`);
      return false;
    }
    if (file.size === 0 || file.size > MAX_ASSET_BYTES) {
      setSelectedThemeError("Mask images must be larger than 0 bytes and at most 32 MB.");
      return false;
    }

    const theme = selectedTheme;
    setSelectedThemeError(null);
    try {
      const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
      const asset = await invoke<ThemeAsset>("save_theme_asset", {
        themeId: theme.id,
        assetId: crypto.randomUUID(),
        kind: "mask",
        ext: fileExtension(file.name),
        bytes,
      });

      const request = ++selectedRequest.current;
      const document: ThemeDocument = {
        ...theme,
        layers: theme.layers.map((item) => item.id === layerId
          ? { ...item, content: { ...item.content, source: "file", assetPath: asset.path, assetKind: kind } }
          : item),
        assets: [...theme.assets, asset],
      };
      return await saveLayerDocument(document, request, "Could not import the mask image. Please try again.");
    } catch (err) {
      setSelectedThemeError(typeof err === "string" ? err : "Could not import the mask image.");
      return false;
    }
  }

  /** Writes the layer colour filter: on or off, its tint and its strength. */
  async function updateColorFilter(layerId: string, patch: Partial<LayerColorFilter>) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;
    const layer = selectedTheme.layers.find((item) => item.id === layerId);
    if (!layer) return false;

    const next = { ...readColorFilter(layer.content), ...patch };
    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((item) => item.id === layerId
        ? { ...item, content: { ...item.content, colorFilter: next } }
        : item),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not save the colour filter. Please try again.");
  }

  /** Writes one effect entry by id, leaving every other effect untouched. */
  async function updateLayerEffect(layerId: string, id: string, patch: { enabled?: boolean; amount?: number }) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;
    const layer = selectedTheme.layers.find((item) => item.id === layerId);
    if (!layer) return false;

    const current = readEffect(layer.content, id);
    const effects = (layer.content.effects && typeof layer.content.effects === "object"
      ? layer.content.effects
      : {}) as LayerEffects;
    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((item) => item.id === layerId
        ? {
            ...item,
            content: {
              ...item.content,
              effects: { ...effects, [id]: { ...current, ...patch } },
            },
          }
        : item),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not save the effect. Please try again.");
  }

  /** Writes metrics widget settings (source, style, range, colours, thickness). */
  async function updateMetricsContent(layerId: string, content: Record<string, unknown>) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;
    const layer = selectedTheme.layers.find((item) => item.id === layerId);
    if (!layer || layer.type !== "metrics") return false;

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((item) => item.id === layerId
        ? { ...item, content: { ...item.content, ...content } }
        : item),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not save the metrics settings. Please try again.");
  }

  async function updateTextLayer(layerId: string, text: string) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;
    if (!text.trim() || text.length > 1_000) return false;

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((layer) => layer.id === layerId
        ? { ...layer, content: { ...layer.content, text } }
        : layer),
    };

    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not save the text. Please try again.");
  }

  async function updateLayerName(layerId: string, name: string) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;
    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.length > 120) return false;

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((layer) => layer.id === layerId
        ? { ...layer, name: trimmedName }
        : layer),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not rename the layer. Please try again.");
  }

  async function updateLayerVisibility(layerId: string, visible: boolean) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((layer) => layer.id === layerId
        ? { ...layer, visible }
        : layer),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not update layer visibility. Please try again.");
  }

  async function updateLayerLock(layerId: string, locked: boolean) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((layer) => layer.id === layerId
        ? { ...layer, locked }
        : layer),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not update layer lock. Please try again.");
  }

  async function updateLayerPosition(layerId: string, x: number, y: number) {
    if (!isTauri() || !selectedTheme || savingLayer || !Number.isFinite(x) || !Number.isFinite(y)) {
      return false;
    }

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((layer) => layer.id === layerId
        ? { ...layer, transform: { ...layer.transform, x, y } }
        : layer),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not save the layer position. Please try again.");
  }

  /** Puts the layer in the middle of the 320 × 320 canvas without touching its size. */
  async function centreLayer(layerId: string) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;
    const layer = selectedTheme.layers.find((item) => item.id === layerId);
    if (!layer || layer.locked) return false;

    const x = Math.round((LCD_CANVAS_SIZE - layer.transform.width) / 2);
    const y = Math.round((LCD_CANVAS_SIZE - layer.transform.height) / 2);
    if (x === layer.transform.x && y === layer.transform.y) return true;
    return updateLayerPosition(layerId, x, y);
  }

  async function moveCanvasLayers(positions: LayerPosition[]) {
    if (!isTauri() || !selectedTheme || savingLayer || addingTextLayer || !positions.length) return false;
    if (positions.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y) ||
      !selectedTheme.layers.some(layer => layer.id === p.id && !layer.locked))) return false;
    const request = ++selectedRequest.current;
    const document: ThemeDocument = { ...selectedTheme, layers: selectedTheme.layers.map(layer => {
      const position = positions.find(p => p.id === layer.id);
      return position ? { ...layer, transform: { ...layer.transform, x: position.x, y: position.y } } : layer;
    }) };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not save the layer position. Please try again.");
  }

  async function reorderLayer(sourceId: string, targetId: string) {
    if (!isTauri() || !selectedTheme || savingLayer || addingTextLayer || sourceId === targetId) return false;
    const layers = [...selectedTheme.layers];
    const source = layers.findIndex(layer => layer.id === sourceId), target = layers.findIndex(layer => layer.id === targetId);
    if (source < 0 || target < 0) return false;
    layers.splice(target, 0, layers.splice(source, 1)[0]);
    return saveLayerDocument({ ...selectedTheme, layers }, ++selectedRequest.current, "Could not reorder the layers.");
  }

  async function updateLayerSize(layerId: string, width: number, height: number) {
    if (!isTauri() || !selectedTheme || savingLayer || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return false;
    }

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((layer) => layer.id === layerId
        ? { ...layer, transform: { ...layer.transform, width, height } }
        : layer),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not save the layer size. Please try again.");
  }

  async function updateLayerRotation(layerId: string, rotation: number) {
    if (!isTauri() || !selectedTheme || savingLayer || !Number.isFinite(rotation)) return false;

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((layer) => layer.id === layerId
        ? { ...layer, transform: { ...layer.transform, rotation } }
        : layer),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not save the layer rotation. Please try again.");
  }

  async function updateLayerOpacity(layerId: string, opacity: number) {
    if (!isTauri() || !selectedTheme || savingLayer || !Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
      return false;
    }

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((layer) => layer.id === layerId
        ? { ...layer, transform: { ...layer.transform, opacity } }
        : layer),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not save the layer opacity. Please try again.");
  }

  async function updateLayerFit(layerId: string, fit: FitMode) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.map((layer) => layer.id === layerId
        ? { ...layer, transform: { ...layer.transform, fit } }
        : layer),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not save the layer fit mode. Please try again.");
  }

  async function moveLayer(layerId: string, direction: -1 | 1) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;
    const currentIndex = selectedTheme.layers.findIndex((layer) => layer.id === layerId);
    const targetIndex = currentIndex + direction;
    if (currentIndex < 0 || targetIndex < 0 || targetIndex >= selectedTheme.layers.length) return false;

    const layers = [...selectedTheme.layers];
    [layers[currentIndex], layers[targetIndex]] = [layers[targetIndex], layers[currentIndex]];
    const request = ++selectedRequest.current;
    const document: ThemeDocument = { ...selectedTheme, layers };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not reorder the layer. Please try again.");
  }

  async function deleteLayer(layerId: string) {
    if (!isTauri() || !selectedTheme || savingLayer) return false;
    const layer = selectedTheme.layers.find((item) => item.id === layerId);
    if (!layer || !DUPLICABLE_TYPES.includes(layer.type)) return false;

    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: selectedTheme.layers.filter((item) => item.id !== layerId),
    };
    setSelectedThemeError(null);
    return saveLayerDocument(document, request, "Could not delete the layer. Please try again.");
  }

  /** The copy reuses the same asset, but gets its own transform and content values. */
  async function duplicateLayer(layerId: string) {
    if (!isTauri() || !selectedTheme || savingLayer) return null;
    const source = selectedTheme.layers.find((layer) => layer.id === layerId);
    if (!source || !DUPLICABLE_TYPES.includes(source.type)) return null;

    const duplicateId = crypto.randomUUID();
    const duplicate = {
      ...source,
      id: duplicateId,
      name: source.type === "media"
        ? `Media #${nextMediaLayerNumber(selectedTheme.layers)}`
        : source.type === "metrics"
          ? `Metric #${nextMetricsLayerNumber(selectedTheme.layers)}`
          : `Text #${nextTextLayerNumber(selectedTheme.layers)}`,
      content: { ...source.content },
      transform: { ...source.transform },
    };
    const request = ++selectedRequest.current;
    const document: ThemeDocument = {
      ...selectedTheme,
      layers: [...selectedTheme.layers, duplicate],
    };

    setSelectedThemeError(null);
    setSavingLayer(true);
    try {
      const saved = await saveLayerDocument(document, request, "Could not duplicate the layer. Please try again.");
      return saved ? duplicateId : null;
    } finally {
      if (request === selectedRequest.current) setSavingLayer(false);
    }
  }

  async function saveLayerDocument(document: ThemeDocument, request: number, errorMessage: string) {
    setSavingLayer(true);
    try {
      const saved = await saveThemeFile(document);
      if (request === selectedRequest.current) {
        if (selectedTheme) setPastDocuments((past) => [...past, selectedTheme].slice(-50));
        setFutureDocuments([]);
        setSelectedTheme(saved);
        setThemes(current => current.map(theme => theme.id === saved.id ? { id: saved.id, name: saved.name, version: saved.version } : theme));
        try {
          await preloadThemeMedia(saved);
          const thumb = renderThemeThumbnail(saved);
          setThumbnails(prev => ({ ...prev, [saved.id]: thumb }));
          localStorage.setItem(`aio_thumb_${saved.id}`, thumb);
        } catch {}
      }
      return true;
    } catch {
      if (request === selectedRequest.current) setSelectedThemeError(errorMessage);
      return false;
    } finally {
      if (request === selectedRequest.current) setSavingLayer(false);
    }
  }

  async function applyTheme(theme: ThemeDocument, rotation: 0 | 90 | 180 | 270 = 0): Promise<boolean> {
    if (!isTauri() || applyingTheme) return false;
    setApplyingTheme(true);
    setSelectedThemeError(null);
    try {
      await preloadThemeMedia(theme);
      const rgba = renderThemeToRgba(theme, performance.now(), rotation);
      await invoke("apply_theme_frame", { id: theme.id, rgba: Array.from(rgba) });
      setAppliedThemeId(theme.id);
      try {
        const thumb = renderThemeThumbnail(theme);
        setThumbnails((prev) => ({ ...prev, [theme.id]: thumb }));
        localStorage.setItem(`aio_thumb_${theme.id}`, thumb);
      } catch {}
      return true;
    } catch (err) {
      setSelectedThemeError(typeof err === "string" ? err : "Could not apply theme to screen.");
      return false;
    } finally {
      setApplyingTheme(false);
    }
  }

  /** Writes the edited document to disk and refreshes the catalogue entry. */
  async function persistTheme(document: ThemeDocument): Promise<ThemeDocument | null> {
    if (!isTauri()) return null;
    try {
      const saved = await saveThemeFile(document);
      setSelectedTheme(saved);
      setThemes((current) =>
        current.map((theme) =>
          theme.id === saved.id ? { id: saved.id, name: saved.name, version: saved.version } : theme
        )
      );
      try {
        await preloadThemeMedia(saved);
        const thumb = renderThemeThumbnail(saved);
        setThumbnails((previous) => ({ ...previous, [saved.id]: thumb }));
        localStorage.setItem(`aio_thumb_${saved.id}`, thumb);
      } catch {}
      return saved;
    } catch (error) {
      setSelectedThemeError(typeof error === "string" ? error : "The theme could not be saved.");
      return null;
    }
  }

  /** Copies one file into the theme's own assets folder. */
  async function importAsset(themeId: string, file: File, kind: string): Promise<ThemeAsset | null> {
    if (!isTauri()) return null;
    if (file.size === 0 || file.size > MAX_ASSET_BYTES) {
      setSelectedThemeError("Media files must be larger than 0 bytes and at most 32 MB.");
      return null;
    }
    try {
      const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
      return await invoke<ThemeAsset>("save_theme_asset", {
        themeId,
        assetId: crypto.randomUUID(),
        kind,
        ext: fileExtension(file.name),
        bytes,
      });
    } catch (error) {
      setSelectedThemeError(typeof error === "string" ? error : "The file could not be imported.");
      return null;
    }
  }

  async function applyThemeById(id: string): Promise<boolean> {
    if (!isTauri() || applyingTheme) return false;
    if (selectedTheme?.id === id) {
      return applyTheme(selectedTheme);
    }
    setApplyingTheme(true);
    try {
      const theme = await loadThemeFile(id);
      return await applyTheme(theme);
    } catch (err) {
      setError(typeof err === "string" ? err : "Could not load theme to apply.");
      return false;
    } finally {
      setApplyingTheme(false);
    }
  }

  /**
   * Pushes one live frame while IRL is on. The frame travels as a raw body:
   * animated media sends ~12 a second, and a JSON array of 409,600 numbers per
   * frame cannot keep up with that.
   */
  async function sendIrlPreview(
    theme: ThemeDocument,
    rotation: 0 | 90 | 180 | 270 = 0,
    timestamp = performance.now()
  ): Promise<boolean> {
    if (!isTauri()) return false;
    try {
      await preloadThemeMedia(theme);
      const rgba = renderThemeToRgba(theme, timestamp, rotation);
      await invoke("preview_theme_frame_raw", rgba);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Pushes one frame of the applied theme. Same rendering as the live preview,
   * a different destination: this one leaves the applied theme applied, so an
   * animation or a clock keeps moving with the editor closed.
   *
   * A picture that has not changed is not sent: the daemon holds the last one.
   * Once a second it goes anyway, as in the daemon's own player, so a panel that
   * was lost, or showed something else in between, gets it back.
   */
  async function sendAppliedFrame(
    theme: ThemeDocument,
    rotation: 0 | 90 | 180 | 270 = 0,
    timestamp = performance.now()
  ): Promise<boolean> {
    if (!isTauri()) return false;
    try {
      await preloadThemeMedia(theme);
      const rgba = renderThemeToRgba(theme, timestamp, rotation);
      const now = performance.now();
      const last = lastAppliedFrame.current;
      if (last && now - last.at < 1000 && samePixels(last.rgba, rgba)) return true;
      lastAppliedFrame.current = { rgba, at: now };
      await invoke("applied_theme_frame_raw", rgba);
      return true;
    } catch {
      lastAppliedFrame.current = null;
      return false;
    }
  }

  async function stopIrlPreview(): Promise<void> {
    if (!isTauri()) return;
    try {
      await invoke("end_theme_preview");
    } catch {}
  }

  async function undo() {
    if (!isTauri() || !selectedTheme || savingLayer || pastDocuments.length === 0) return;
    const previous = pastDocuments[pastDocuments.length - 1];
    const request = ++selectedRequest.current;
    setSavingLayer(true);
    setSelectedThemeError(null);
    try {
      const saved = await saveThemeFile(previous);
      if (request === selectedRequest.current) {
        setPastDocuments((past) => past.slice(0, -1));
        setFutureDocuments((future) => [...future, selectedTheme].slice(-50));
        setSelectedTheme(saved);
      }
    } catch {
      if (request === selectedRequest.current) setSelectedThemeError("Undo could not be saved.");
    } finally {
      if (request === selectedRequest.current) setSavingLayer(false);
    }
  }

  async function redo() {
    if (!isTauri() || !selectedTheme || savingLayer || futureDocuments.length === 0) return;
    const next = futureDocuments[futureDocuments.length - 1];
    const request = ++selectedRequest.current;
    setSavingLayer(true);
    setSelectedThemeError(null);
    try {
      const saved = await saveThemeFile(next);
      if (request === selectedRequest.current) {
        setFutureDocuments((future) => future.slice(0, -1));
        setPastDocuments((past) => [...past, selectedTheme].slice(-50));
        setSelectedTheme(saved);
      }
    } catch {
      if (request === selectedRequest.current) setSelectedThemeError("Redo could not be saved.");
    } finally {
      if (request === selectedRequest.current) setSavingLayer(false);
    }
  }

  return {
    themes,
    catalogBusy,
    restoringDefaults,
    restoreDefaultThemes,
    appliedThemeId,
    appliedInDaemon,
    applyingTheme,
    thumbnails,
    applyTheme,
    applyThemeById,
    persistTheme,
    importAsset,
    sendIrlPreview,
    sendAppliedFrame,
    stopIrlPreview,
    duplicateTheme,
    deleteTheme,
    renameTheme,
    saveEditedDocument,
    loading,
    creating,
    error,
    selectedTheme,
    loadingSelectedTheme,
    selectedThemeError,
    addingTextLayer,
    addingMediaLayer,
    addingMetricsLayer,
    savingLayer,
    canUndo: pastDocuments.length > 0,
    canRedo: futureDocuments.length > 0,
    loadThemes,
    createEmptyTheme,
    loadTheme,
    addTextLayer,
    addMediaLayer,
    addMetricsLayer,
    addMaskLayer,
    addCorrectionLayer,
    addAnimationLayer,
    addCaptureLayer,
    addingShapeLayer,
    updateLayerContent,
    importMaskAsset,
    updateMetricsContent,
    updateMediaPlayback,
    updateColorFilter,
    updateLayerEffect,
    updateTextLayer,
    updateLayerName,
    updateLayerVisibility,
    updateLayerLock,
    updateLayerPosition,
    centreLayer,
    moveCanvasLayers,
    reorderLayer,
    updateLayerSize,
    updateLayerRotation,
    updateLayerOpacity,
    updateLayerFit,
    moveLayer,
    deleteLayer,
    duplicateLayer,
    undo,
    redo,
  };
}
