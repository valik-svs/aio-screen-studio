/**
 * Small copies of the videos the daemon cannot read.
 *
 * Windows has no decoder for some videos that this window plays, WebM above all,
 * and a theme with one used to keep the window in memory for good. So the window
 * plays such a video through once and sends the pictures, at the size the layer
 * shows them, to the daemon. That makes the same copy of them as of any other
 * video, and plays the theme by itself from then on.
 */
import { invoke } from "@tauri-apps/api/core";
import { videoLayers } from "./editor/layerTypes";
import { getAssetBlobUrl } from "./mediaManager";
import type { ThemeDocument, ThemeLayer } from "./themeDocument";

/** What the daemon wants to be sent; null when it needs nothing. */
interface Wanted {
  id: number;
  width: number;
  height: number;
}

/** Pictures come no closer than this: a copy holds thirty a second. */
const APART_MS = 1000 / 30 - 4;
/** A video that shows nothing new for this long is given up. */
const STALLED_MS = 10_000;

/** Played slower on a computer that cannot keep up: a copy is made once and has to be smooth. */
const RATES = [1, 0.5, 0.25, 0.125];
/** So many pictures lost out of a hundred mean that it cannot. */
const LOST_OF_100 = 5;

/** Makes the copies a theme lacks. Fails when one of them cannot be made. */
export async function copyVideos(theme: ThemeDocument, signal: AbortSignal): Promise<void> {
  for (const layer of videoLayers(theme)) await copyVideo(theme.id, layer, signal);
}

async function copyVideo(themeId: string, layer: ThemeLayer, signal: AbortSignal): Promise<void> {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  try {
    const ready = new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error("The video could not be decoded"));
    });
    video.src = await getAssetBlobUrl(themeId, String(layer.content.assetPath));
    await ready;
    signal.throwIfAborted();
    const size = { width: video.videoWidth, height: video.videoHeight };
    for (const rate of RATES) {
      const wanted = await invoke<Wanted | null>("begin_video_copy", { themeId, layerId: layer.id, ...size });
      if (!wanted) return;
      if (video.currentTime > 0) {
        const back = new Promise((resolve) => video.addEventListener("seeked", resolve, { once: true }));
        video.currentTime = 0;
        await back;
      }
      video.playbackRate = rate;
      const complete = await sendPictures(video, wanted, rate === RATES[RATES.length - 1], signal);
      if (!complete) continue;
      await invoke("finish_video_copy", { id: wanted.id, duration: video.duration * 1000 });
      return;
    }
  } finally {
    video.onerror = null;
    video.pause();
    video.removeAttribute("src");
    video.load();
  }
}

/**
 * Plays the video to its end and sends what it shows on the way. False when too
 * many pictures were lost, unless `settle` says to take what there is.
 */
function sendPictures(video: HTMLVideoElement, wanted: Wanted, settle: boolean, signal: AbortSignal): Promise<boolean> {
  const canvas = document.createElement("canvas");
  canvas.width = wanted.width;
  canvas.height = wanted.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = "high";
  // The number of the copy and the time of the picture, then its pixels.
  const packet = new Uint8Array(12 + wanted.width * wanted.height * 4);
  const head = new DataView(packet.buffer);
  head.setUint32(0, wanted.id, true);

  return new Promise<boolean>((resolve, reject) => {
    let sent = 0;
    let lost = 0;
    let over = false;
    let sentAt = -Infinity;
    let ended = false;
    let sending = false;
    let stalled = setTimeout(giveUp, STALLED_MS);

    function done(error?: unknown, complete = true) {
      // A picture of an attempt given up may still be on its way.
      if (over) return;
      over = true;
      video.pause();
      clearTimeout(stalled);
      signal.removeEventListener("abort", aborted);
      video.onended = null;
      if (error) reject(error);
      else resolve(complete);
    }
    function giveUp() {
      done(new Error("The video stopped playing"));
    }
    function aborted() {
      done(signal.reason);
    }

    async function send(time: number) {
      sending = true;
      sentAt = time;
      try {
        ctx.drawImage(video, 0, 0, wanted.width, wanted.height);
        head.setFloat64(4, time, true);
        packet.set(ctx.getImageData(0, 0, wanted.width, wanted.height).data, 12);
        await invoke("add_video_frame", packet);
        sent += 1;
      } catch (error) {
        return done(error);
      }
      sending = false;
      if (ended) done();
    }

    function shown(_now: number, { mediaTime }: VideoFrameCallbackMetadata) {
      if (over) return;
      clearTimeout(stalled);
      stalled = setTimeout(giveUp, STALLED_MS);
      const time = mediaTime * 1000;
      if (time - sentAt >= APART_MS) {
        if (!sending) void send(time);
        else if (++lost > 2 && lost * 100 > (sent + lost) * LOST_OF_100 && !settle) return done(undefined, false);
      }
      video.requestVideoFrameCallback(shown);
    }

    signal.addEventListener("abort", aborted);
    video.onended = () => {
      ended = true;
      if (!sending) done();
    };
    video.requestVideoFrameCallback(shown);
    video.play().catch(done);
  });
}
