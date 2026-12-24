import { invoke, isTauri } from "@tauri-apps/api/core";
import type { ThemeLayer } from "./themeDocument";
import { readCaptureConfig } from "./themeDocument";

/**
 * Keeps the newest captured frame per capture layer. The renderer paints
 * synchronously, so frames are decoded here and only read from the cache while
 * a frame is being drawn.
 */
interface CaptureState {
  canvas: HTMLCanvasElement;
  /** False once the source window is gone: the layer then draws nothing. */
  available: boolean;
  lastError: string | null;
}

const states = new Map<string, CaptureState>();
const pending = new Set<string>();
const lastPull = new Map<string, number>();

export function captureFrame(layerId: string): HTMLCanvasElement | null {
  const state = states.get(layerId);
  return state && state.available ? state.canvas : null;
}

export function captureUnavailableReason(layerId: string): string | null {
  const state = states.get(layerId);
  return state && !state.available ? state.lastError : null;
}

export function forgetCapture(layerId: string): void {
  states.delete(layerId);
  lastPull.delete(layerId);
}

function decode(payload: ArrayBuffer): { width: number; height: number; pixels: Uint8ClampedArray } | null {
  if (payload.byteLength < 8) return null;
  const header = new DataView(payload);
  const width = header.getUint32(0, true);
  const height = header.getUint32(4, true);
  const expected = width * height * 4;
  if (width === 0 || height === 0 || payload.byteLength < 8 + expected) return null;
  return { width, height, pixels: new Uint8ClampedArray(payload, 8, expected) };
}

/**
 * Pulls one frame for the layer if its interval has elapsed. Frames are pulled
 * at the layer's own rate: capture is the most expensive layer type, so it
 * starts slow and is raised deliberately.
 */
export async function pullCaptureFrame(layer: ThemeLayer, now: number): Promise<boolean> {
  if (!isTauri()) return false;
  const config = readCaptureConfig(layer.content);
  if (!config.source) return false;
  if (config.source === "window" && !config.windowId) return false;

  const interval = 1000 / Math.max(1, Math.min(30, config.fps));
  // Callers tick thirty times a second: without the slack a pull due a
  // millisecond after a tick would wait for the next one, and 15 a second be 10.
  if (now - (lastPull.get(layer.id) ?? -Infinity) < interval - 5) return false;
  if (pending.has(layer.id)) return false;

  pending.add(layer.id);
  lastPull.set(layer.id, now);
  try {
    const payload = await invoke<ArrayBuffer>("capture_source_frame", {
      request: {
        kind: config.source,
        window_id: config.windowId,
        x: config.x,
        y: config.y,
        width: config.width,
        height: config.height,
        shown_width: layer.transform.width,
        shown_height: layer.transform.height,
        fit: layer.transform.fit,
      },
    });

    const frame = decode(payload);
    if (!frame) return false;

    let state = states.get(layer.id);
    if (!state) {
      state = { canvas: document.createElement("canvas"), available: false, lastError: null };
      states.set(layer.id, state);
    }
    if (state.canvas.width !== frame.width || state.canvas.height !== frame.height) {
      state.canvas.width = frame.width;
      state.canvas.height = frame.height;
    }
    state.canvas.getContext("2d")!.putImageData(new ImageData(frame.pixels, frame.width, frame.height), 0, 0);
    state.available = true;
    state.lastError = null;
    return true;
  } catch (error) {
    const state = states.get(layer.id) ?? {
      canvas: document.createElement("canvas"),
      available: false,
      lastError: null,
    };
    // A closed source is a normal state, not a failure: the layer goes transparent.
    state.available = false;
    state.lastError = typeof error === "string" ? error : "App not started";
    states.set(layer.id, state);
    return false;
  } finally {
    pending.delete(layer.id);
  }
}

export interface CaptureWindow {
  id: string;
  title: string;
}

export async function listCaptureWindows(): Promise<CaptureWindow[]> {
  if (!isTauri()) return [];
  try {
    return await invoke<CaptureWindow[]>("list_capture_windows");
  } catch {
    return [];
  }
}
