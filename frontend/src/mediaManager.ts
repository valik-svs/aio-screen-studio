import { invoke, isTauri } from "@tauri-apps/api/core";
import { parseGIF, decompressFrames } from "gifuct-js";
import type { AssetKind } from "./themeDocument";
import { forgetBakedLayers } from "./layerBaking";
import { forgetMaskConversions } from "./maskConversions";

interface BakedGifFrame {
  canvas: HTMLCanvasElement;
  delay: number;
}

interface BakedGif {
  frames: BakedGifFrame[];
  totalDuration: number;
}

const blobUrlCache = new Map<string, string>();
const imageElementCache = new Map<string, Promise<HTMLImageElement>>();
const bakedGifCache = new Map<string, Promise<BakedGif>>();

/** Already decoded media, so the synchronous frame renderer can draw without awaiting. */
const readyImages = new Map<string, HTMLImageElement>();
const readyGifs = new Map<string, BakedGif>();
const videoElementCache = new Map<string, Promise<HTMLVideoElement>>();
const readyVideos = new Map<string, HTMLVideoElement>();
/** Last render time seen per video, to tell a paused layer from a playing one. */
const videoLastSeen = new Map<string, number>();

/**
 * Formats the render pipeline can draw into an LCD frame.
 *
 * Video is played by a hidden <video> element rather than decoded by hand: the
 * webview already has the decoder, and a video element is a drawable a canvas
 * accepts directly. Only the containers the webview is sure to play are listed;
 * anything else would import and then quietly show nothing.
 */
const MEDIA_EXTENSIONS: Record<string, AssetKind> = {
  png: "image",
  jpg: "image",
  jpeg: "image",
  webp: "image",
  bmp: "image",
  gif: "animation",
  mp4: "video",
  webm: "video",
  m4v: "video",
};

export const SUPPORTED_MEDIA_ACCEPT = ".png,.jpg,.jpeg,.webp,.bmp,.gif,.mp4,.webm,.m4v";

export function fileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot === -1 ? "" : fileName.slice(dot + 1).toLowerCase();
}

/** Returns the asset kind for a file name, or null when the pipeline cannot render it. */
export function mediaKindForFile(fileName: string): AssetKind | null {
  return MEDIA_EXTENSIONS[fileExtension(fileName)] ?? null;
}

function assetKey(themeId: string, assetPath: string): string {
  return `${themeId}::${assetPath}`;
}

export async function getAssetBlobUrl(themeId: string, assetPath: string): Promise<string> {
  const key = assetKey(themeId, assetPath);
  const existing = blobUrlCache.get(key);
  if (existing) return existing;

  if (!isTauri()) {
    return "";
  }

  const bytes = await invoke<number[]>("read_theme_asset", {
    themeId,
    assetPath,
  });

  const uint8 = new Uint8Array(bytes);
  let mimeType = "image/png";
  if (assetPath.endsWith(".gif")) mimeType = "image/gif";
  else if (assetPath.endsWith(".jpg") || assetPath.endsWith(".jpeg")) mimeType = "image/jpeg";
  else if (assetPath.endsWith(".webp")) mimeType = "image/webp";
  else if (assetPath.endsWith(".bmp")) mimeType = "image/bmp";

  const blob = new Blob([uint8], { type: mimeType });
  const url = URL.createObjectURL(blob);
  blobUrlCache.set(key, url);
  return url;
}

export function loadStaticImage(themeId: string, assetPath: string): Promise<HTMLImageElement> {
  const key = assetKey(themeId, assetPath);
  const cached = imageElementCache.get(key);
  if (cached) return cached;

  const promise = (async () => {
    const url = await getAssetBlobUrl(themeId, assetPath);
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = (e) => reject(e);
      img.src = url;
    });
    readyImages.set(key, image);
    // A frame drawn before this finished had nothing to draw, and a media layer
    // baked from that frame would stay empty for good: its fingerprint says
    // nothing about whether the file had decoded yet.
    forgetBakedLayers();
    return image;
  })();

  imageElementCache.set(key, promise);
  return promise;
}

export function loadBakedGif(themeId: string, assetPath: string): Promise<BakedGif> {
  const key = assetKey(themeId, assetPath);
  const cached = bakedGifCache.get(key);
  if (cached) return cached;

  const promise = (async () => {
    if (!isTauri()) {
      return { frames: [], totalDuration: 1000 };
    }

    const bytes = await invoke<number[]>("read_theme_asset", {
      themeId,
      assetPath,
    });

    const uint8 = new Uint8Array(bytes);
    const parsed = parseGIF(uint8.buffer);
    const rawFrames = decompressFrames(parsed, true);

    const frames: BakedGifFrame[] = [];
    let totalDuration = 0;

    // Temporary compositor canvas to composite disposal modes
    const tempCanvas = document.createElement("canvas");
    tempCanvas.width = parsed.lsd.width;
    tempCanvas.height = parsed.lsd.height;
    const tempCtx = tempCanvas.getContext("2d")!;

    for (const raw of rawFrames) {
      // gifuct already converts the GIF centiseconds to milliseconds.
      const delay = raw.delay > 0 ? raw.delay : 100;
      totalDuration += delay;

      const patchData = tempCtx.createImageData(raw.dims.width, raw.dims.height);
      patchData.data.set(raw.patch);

      // Create patch canvas to draw onto tempCanvas
      const patchCanvas = document.createElement("canvas");
      patchCanvas.width = raw.dims.width;
      patchCanvas.height = raw.dims.height;
      patchCanvas.getContext("2d")!.putImageData(patchData, 0, 0);

      tempCtx.drawImage(patchCanvas, raw.dims.left, raw.dims.top);

      // Save composite frame
      const frameCanvas = document.createElement("canvas");
      frameCanvas.width = parsed.lsd.width;
      frameCanvas.height = parsed.lsd.height;
      frameCanvas.getContext("2d")!.drawImage(tempCanvas, 0, 0);

      frames.push({ canvas: frameCanvas, delay });
    }

    const baked = {
      frames,
      totalDuration: totalDuration || 1000,
    };
    readyGifs.set(key, baked);
    return baked;
  })();

  bakedGifCache.set(key, promise);
  return promise;
}

/** GIFs play frame by frame; every other supported format is a still image. */
export function isAnimated(assetPath: string, kind: string): boolean {
  return kind === "animation" || assetPath.endsWith(".gif");
}

/** Video is played by an element, not baked into frames the way a GIF is. */
export function isVideo(assetPath: string, kind: string): boolean {
  if (kind === "video") return true;
  return MEDIA_EXTENSIONS[fileExtension(assetPath)] === "video";
}

/** True for anything with a timeline, so the UI knows to offer playback controls. */
export function isPlayable(assetPath: string, kind: string): boolean {
  return isAnimated(assetPath, kind) || isVideo(assetPath, kind);
}

async function loadVideo(themeId: string, assetPath: string): Promise<HTMLVideoElement> {
  const key = assetKey(themeId, assetPath);
  const existing = videoElementCache.get(key);
  if (existing) return existing;

  const promise = (async () => {
    const url = await getAssetBlobUrl(themeId, assetPath);
    const element = document.createElement("video");
    element.src = url;
    element.muted = true;       // the panel has no sound, and muted lets it autoplay
    element.loop = true;
    element.playsInline = true;
    element.preload = "auto";
    await new Promise<void>((resolve, reject) => {
      element.onloadeddata = () => resolve();
      element.onerror = () => reject(new Error(`Could not decode video ${assetPath}`));
    });
    // Start it rolling; a paused layer pauses it again on the next render.
    try {
      await element.play();
    } catch {
      // Autoplay was refused: the first render will try again.
    }
    readyVideos.set(key, element);
    forgetBakedLayers();
    return element;
  })();

  videoElementCache.set(key, promise);
  return promise;
}

/**
 * Hands back the video element to draw, after nudging it to match the layer.
 *
 * The element keeps its own time rather than being seeked every frame: seeking
 * 30 times a second is far slower than letting the decoder run. What is applied
 * here is what the layer controls actually mean — speed, looping, and whether
 * the layer is paused, which shows up as a render time that has stopped moving.
 */
function videoFrame(
  key: string,
  element: HTMLVideoElement,
  timestamp: number,
  speed: number,
  loop: boolean
): CanvasImageSource | null {
  if (!element.videoWidth || !element.videoHeight) return null;

  const rate = Number.isFinite(speed) && speed > 0 ? speed : 1;
  if (element.playbackRate !== rate) element.playbackRate = rate;
  if (element.loop !== loop) element.loop = loop;

  const previous = videoLastSeen.get(key);
  videoLastSeen.set(key, timestamp);

  if (previous !== undefined && timestamp < previous - 50) {
    // The layer clock went backwards: the layer was restarted.
    element.currentTime = 0;
  }

  const frozen = previous !== undefined && Math.abs(timestamp - previous) < 1;
  if (frozen && !element.paused) {
    element.pause();
  } else if (!frozen && element.paused && !element.ended) {
    void element.play().catch(() => {});
  }
  return element;
}

function gifFrameAt(
  gif: BakedGif,
  timestamp: number,
  speed: number,
  loop: boolean
): CanvasImageSource | null {
  if (!gif.frames.length) return null;
  const rate = Number.isFinite(speed) && speed > 0 ? speed : 1;
  const elapsed = Math.max(0, timestamp) * rate;
  // Without looping the animation stops on its last frame instead of restarting.
  if (!loop && elapsed >= gif.totalDuration) return gif.frames[gif.frames.length - 1].canvas;
  const offset = elapsed % gif.totalDuration;
  let accumulated = 0;
  for (const frame of gif.frames) {
    accumulated += frame.delay;
    if (offset <= accumulated) return frame.canvas;
  }
  return gif.frames[0].canvas;
}

/**
 * Returns the currently active frame image/canvas for rendering
 */
export async function getMediaDrawable(
  themeId: string,
  assetPath: string,
  kind: string,
  timestamp = performance.now(),
  speed = 1,
  loop = true
): Promise<CanvasImageSource | null> {
  try {
    if (isVideo(assetPath, kind)) {
      const element = await loadVideo(themeId, assetPath);
      return videoFrame(assetKey(themeId, assetPath), element, timestamp, speed, loop);
    }
    if (isAnimated(assetPath, kind)) {
      const gif = await loadBakedGif(themeId, assetPath);
      return gifFrameAt(gif, timestamp, speed, loop);
    }
    return await loadStaticImage(themeId, assetPath);
  } catch (err) {
    console.warn(`Could not load media drawable for ${assetPath}:`, err);
    return null;
  }
}

/**
 * Synchronous counterpart of `getMediaDrawable`: returns a drawable only when the
 * asset has already been decoded by `getMediaDrawable`/`preloadMedia`.
 * The frame renderer must stay synchronous, so callers preload before rendering.
 */
export function peekMediaDrawable(
  themeId: string,
  assetPath: string,
  kind: string,
  timestamp = performance.now(),
  speed = 1,
  loop = true
): CanvasImageSource | null {
  const key = assetKey(themeId, assetPath);
  if (isVideo(assetPath, kind)) {
    const element = readyVideos.get(key);
    return element ? videoFrame(key, element, timestamp, speed, loop) : null;
  }
  if (isAnimated(assetPath, kind)) {
    const gif = readyGifs.get(key);
    return gif ? gifFrameAt(gif, timestamp, speed, loop) : null;
  }
  return readyImages.get(key) ?? null;
}

/** Decodes an asset once so later synchronous renders can draw it. */
export async function preloadMedia(themeId: string, assetPath: string, kind: string): Promise<void> {
  try {
    if (isVideo(assetPath, kind)) await loadVideo(themeId, assetPath);
    else if (isAnimated(assetPath, kind)) await loadBakedGif(themeId, assetPath);
    else await loadStaticImage(themeId, assetPath);
  } catch (err) {
    console.warn(`Could not preload media ${assetPath}:`, err);
  }
}

/** Drops cached decodes and blob URLs for one asset, e.g. after it was replaced. */
export function forgetMedia(themeId: string, assetPath: string): void {
  const key = assetKey(themeId, assetPath);
  const url = blobUrlCache.get(key);
  if (url) URL.revokeObjectURL(url);
  blobUrlCache.delete(key);
  imageElementCache.delete(key);
  bakedGifCache.delete(key);
  readyImages.delete(key);
  readyGifs.delete(key);
  // A replaced video keeps decoding and holding its blob until it is told to let go.
  const video = readyVideos.get(key);
  if (video) {
    video.pause();
    video.removeAttribute("src");
    video.load();
  }
  videoElementCache.delete(key);
  readyVideos.delete(key);
  videoLastSeen.delete(key);
  // A replaced file keeps the same asset path, so a baked layer would look
  // unchanged to the fingerprint and keep showing the old picture.
  forgetBakedLayers();
  forgetMaskConversions();
}
