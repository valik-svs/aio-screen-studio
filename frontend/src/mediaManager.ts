import { invoke, isTauri } from "@tauri-apps/api/core";
import { parseGIF, decompressFrame } from "gifuct-js";
import type { AssetKind } from "./themeDocument";
import { forgetThemeBakes } from "./layerBaking";
import { forgetMaskConversions } from "./maskConversions";

interface BakedGifFrame {
  canvas: HTMLCanvasElement;
  delay: number;
}

interface BakedGif {
  frames: BakedGifFrame[];
  totalDuration: number;
  /** Wall-clock moment it was last drawn, or loaded. */
  drawnAt: number;
}

const blobUrlCache = new Map<string, Promise<string>>();
const imageElementCache = new Map<string, Promise<HTMLImageElement>>();
const bakedGifCache = new Map<string, Promise<BakedGif>>();

/** Already decoded media, so the synchronous frame renderer can draw without awaiting. */
const readyImages = new Map<string, HTMLImageElement>();
const readyGifs = new Map<string, BakedGif>();

interface VideoPlayer {
  element: HTMLVideoElement;
  /** Layer time it was last drawn at, and the wall-clock moment that time last changed. */
  timestamp: number | null;
  movedAt: number;
  /** Wall-clock moment it was last drawn at all. */
  drawnAt: number;
}

/**
 * One player per layer: the element keeps one position, so two layers sharing
 * it would pull each other back on every frame.
 */
const videoCache = new Map<string, Promise<VideoPlayer>>();
const readyVideos = new Map<string, VideoPlayer>();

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

export function getAssetBlobUrl(themeId: string, assetPath: string): Promise<string> {
  if (!isTauri()) return Promise.resolve("");
  const key = assetKey(themeId, assetPath);
  const existing = blobUrlCache.get(key);
  if (existing) return existing;

  const url = (async () => {
    const bytes = await invoke<ArrayBuffer>("read_theme_asset", { themeId, assetPath });
    let mimeType = "image/png";
    if (assetPath.endsWith(".gif")) mimeType = "image/gif";
    else if (assetPath.endsWith(".jpg") || assetPath.endsWith(".jpeg")) mimeType = "image/jpeg";
    else if (assetPath.endsWith(".webp")) mimeType = "image/webp";
    else if (assetPath.endsWith(".bmp")) mimeType = "image/bmp";
    return URL.createObjectURL(new Blob([bytes], { type: mimeType }));
  })();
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
    return image;
  })();

  imageElementCache.set(key, promise);
  return promise;
}

/** The frames of one GIF together, 128 MB. A longer or larger one is kept smaller. */
const GIF_PIXELS = 32 * 1024 * 1024;
/** But never smaller than the panel. */
const GIF_LEAST_SIDE = 320;

export function loadBakedGif(themeId: string, assetPath: string): Promise<BakedGif> {
  const key = assetKey(themeId, assetPath);
  const cached = bakedGifCache.get(key);
  if (cached) return cached;

  const promise = (async () => {
    if (!isTauri()) {
      return { frames: [], totalDuration: 1000, drawnAt: 0 };
    }

    const parsed = parseGIF(await invoke<ArrayBuffer>("read_theme_asset", { themeId, assetPath }));
    const pictures = parsed.frames.filter((frame) => "image" in frame);
    const { width, height } = parsed.lsd;
    const scale = Math.min(
      1,
      Math.max(Math.sqrt(GIF_PIXELS / (pictures.length * width * height)), GIF_LEAST_SIDE / Math.min(width, height)),
    );

    const frames: BakedGifFrame[] = [];
    let totalDuration = 0;

    // Temporary compositor canvas to composite disposal modes
    const tempCanvas = document.createElement("canvas");
    tempCanvas.width = width;
    tempCanvas.height = height;
    const tempCtx = tempCanvas.getContext("2d")!;
    // What the frame before asks to be done with it before the next is drawn.
    let clearUp = () => {};

    // Unpacked one at a time: all of them at once took as much memory again.
    for (const picture of pictures) {
      const raw = decompressFrame(picture, parsed.gct, true);
      if (!raw) continue;
      const { left, top } = raw.dims;
      clearUp();
      clearUp = () => {};
      if (raw.disposalType === 2) {
        clearUp = () => tempCtx.clearRect(left, top, raw.dims.width, raw.dims.height);
      } else if (raw.disposalType === 3) {
        const before = tempCtx.getImageData(0, 0, width, height);
        clearUp = () => tempCtx.putImageData(before, 0, 0);
      }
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

      tempCtx.drawImage(patchCanvas, left, top);

      // Save composite frame
      const frameCanvas = document.createElement("canvas");
      frameCanvas.width = Math.round(width * scale);
      frameCanvas.height = Math.round(height * scale);
      const frameCtx = frameCanvas.getContext("2d")!;
      frameCtx.imageSmoothingQuality = "high";
      frameCtx.drawImage(tempCanvas, 0, 0, frameCanvas.width, frameCanvas.height);

      frames.push({ canvas: frameCanvas, delay });
    }

    const baked = {
      frames,
      totalDuration: totalDuration || 1000,
      drawnAt: performance.now(),
    };
    readyGifs.set(key, baked);
    mediaSweep ??= setInterval(sweepMedia, 2000);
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

function videoKey(themeId: string, assetPath: string, layerId: string): string {
  return `${assetKey(themeId, assetPath)}::${layerId}`;
}

function loadVideo(themeId: string, assetPath: string, layerId: string): Promise<VideoPlayer> {
  const key = videoKey(themeId, assetPath, layerId);
  const existing = videoCache.get(key);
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
    const now = performance.now();
    const player = { element, timestamp: null, movedAt: now, drawnAt: now };
    readyVideos.set(key, player);
    mediaSweep ??= setInterval(sweepMedia, 2000);
    return player;
  })();

  videoCache.set(key, promise);
  return promise;
}

/** A video that will not open must not hold up the pictures after it. */
const STILL_WAIT_MS = 10_000;

/**
 * One picture out of a video, a moment in: many begin with black. It has an
 * element of its own, so a layer playing the same file is left alone.
 */
export async function videoStill(themeId: string, assetPath: string): Promise<CanvasImageSource | null> {
  const element = document.createElement("video");
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const url = await getAssetBlobUrl(themeId, assetPath);
    const happens = (event: "loadeddata" | "seeked", start: () => void) =>
      new Promise<void>((resolve, reject) => {
        element.addEventListener(event, () => resolve(), { once: true });
        element.addEventListener("error", () => reject(new Error(`Could not decode video ${assetPath}`)), { once: true });
        start();
      });
    const tooLong = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`Video ${assetPath} took too long`)), STILL_WAIT_MS);
    });
    element.muted = true;
    element.preload = "auto";
    await Promise.race([happens("loadeddata", () => void (element.src = url)), tooLong]);
    if (Number.isFinite(element.duration)) {
      await Promise.race([happens("seeked", () => void (element.currentTime = Math.min(1, element.duration / 3))), tooLong]);
    }
    const { videoWidth: width, videoHeight: height } = element;
    if (!width || !height) return null;
    const scale = Math.min(1, 640 / Math.min(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    canvas.getContext("2d")!.drawImage(element, 0, 0, canvas.width, canvas.height);
    return canvas;
  } catch (err) {
    console.warn(`No still picture of ${assetPath}:`, err);
    return null;
  } finally {
    clearTimeout(timeout);
    element.removeAttribute("src");
    element.load();
  }
}

/** A video nobody has drawn for this long stops decoding, and later lets go of its file. */
const VIDEO_PAUSE_MS = 2000;
const MEDIA_RELEASE_MS = 30_000;
let mediaSweep: ReturnType<typeof setInterval> | null = null;

/**
 * Stops the videos of layers that are gone: deleted, hidden, or in a theme that
 * is no longer open, and frees their GIFs. One that is drawn again resumes or
 * loads again.
 */
function sweepMedia(): void {
  const now = performance.now();
  for (const [key, player] of readyVideos) {
    const idle = now - player.drawnAt;
    if (idle > MEDIA_RELEASE_MS) releaseVideo(key, player);
    else if (idle > VIDEO_PAUSE_MS && !player.element.paused) player.element.pause();
  }
  for (const [key, gif] of readyGifs) {
    if (now - gif.drawnAt <= MEDIA_RELEASE_MS) continue;
    readyGifs.delete(key);
    bakedGifCache.delete(key);
  }
  if (readyVideos.size === 0 && readyGifs.size === 0 && mediaSweep !== null) {
    clearInterval(mediaSweep);
    mediaSweep = null;
  }
}

function releaseVideo(key: string, { element }: VideoPlayer): void {
  // It keeps decoding and holding its blob until it is told to let go.
  element.onerror = null;
  element.pause();
  element.removeAttribute("src");
  element.load();
  videoCache.delete(key);
  readyVideos.delete(key);
}

/** How long a layer's time has to stand still before its video is paused. */
const VIDEO_FROZEN_MS = 150;

/**
 * Hands back the video element to draw, after nudging it to match the layer.
 *
 * The element keeps its own time rather than being seeked every frame: seeking
 * 30 times a second is far slower than letting the decoder run. What is applied
 * here is what the layer controls actually mean — speed, looping, and whether
 * the layer is paused, which shows up as a render time that has stopped moving.
 */
function videoFrame(player: VideoPlayer, timestamp: number, speed: number, loop: boolean): CanvasImageSource | null {
  const { element, timestamp: previous } = player;
  const now = performance.now();
  player.drawnAt = now;
  if (!element.videoWidth || !element.videoHeight) return null;

  const rate = Number.isFinite(speed) && speed > 0 ? speed : 1;
  if (element.playbackRate !== rate) element.playbackRate = rate;
  if (element.loop !== loop) element.loop = loop;

  player.timestamp = timestamp;
  if (previous === null || Math.abs(timestamp - previous) >= 1) player.movedAt = now;

  if (previous !== null && timestamp < previous - 50) {
    // The layer clock went backwards: the layer was restarted.
    element.currentTime = 0;
  }

  // The editor and the panel draw the same instant one after the other, so a
  // single repeated time does not mean the layer is paused.
  const frozen = now - player.movedAt > VIDEO_FROZEN_MS;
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
 * Returns what a layer shows of a media file at `timestamp`, or null while the
 * file has not been decoded by `preloadMedia` yet: the frame renderer is
 * synchronous and cannot wait for it.
 */
export function peekMediaDrawable(
  themeId: string,
  assetPath: string,
  kind: string,
  layerId: string,
  timestamp = performance.now(),
  speed = 1,
  loop = true
): CanvasImageSource | null {
  if (isVideo(assetPath, kind)) {
    const key = videoKey(themeId, assetPath, layerId);
    const player = readyVideos.get(key);
    if (player) return videoFrame(player, timestamp, speed, loop);
    // Released while it was off screen: bring it back.
    if (!videoCache.has(key)) void preloadMedia(themeId, assetPath, kind, layerId);
    return null;
  }
  const key = assetKey(themeId, assetPath);
  if (isAnimated(assetPath, kind)) {
    const gif = readyGifs.get(key);
    if (gif) {
      gif.drawnAt = performance.now();
      return gifFrameAt(gif, timestamp, speed, loop);
    }
    // Freed while nobody drew it: bring it back.
    if (!bakedGifCache.has(key)) void preloadMedia(themeId, assetPath, kind, layerId);
    return null;
  }
  return readyImages.get(key) ?? null;
}

/** Whether a still picture has been decoded, so a layer drawn with it is complete. */
export function isImageReady(themeId: string, assetPath: string): boolean {
  return readyImages.has(assetKey(themeId, assetPath));
}

/** Decodes an asset once so later synchronous renders can draw it. */
export async function preloadMedia(themeId: string, assetPath: string, kind: string, layerId: string): Promise<void> {
  try {
    if (isVideo(assetPath, kind)) await loadVideo(themeId, assetPath, layerId);
    else if (isAnimated(assetPath, kind)) await loadBakedGif(themeId, assetPath);
    else await loadStaticImage(themeId, assetPath);
  } catch (err) {
    console.warn(`Could not preload media ${assetPath}:`, err);
  }
}

/** Lets go of everything decoded for a theme, once it is deleted. */
export function forgetThemeMedia(themeId: string): void {
  const prefix = `${themeId}::`;
  for (const [key, player] of [...readyVideos]) if (key.startsWith(prefix)) releaseVideo(key, player);
  for (const [key, url] of blobUrlCache) {
    if (key.startsWith(prefix)) void url.then((address) => URL.revokeObjectURL(address), () => {});
  }
  for (const map of [blobUrlCache, imageElementCache, bakedGifCache, readyImages, readyGifs, videoCache]) {
    for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
  }
  forgetThemeBakes(themeId);
  forgetMaskConversions();
}
