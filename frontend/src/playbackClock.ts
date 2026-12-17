/**
 * Playback position per layer.
 *
 * Every animated layer keeps its own clock, so pausing one GIF or slowing it
 * down leaves the others alone. The editor preview and the frames sent to the
 * display both read this module, which is what keeps them in step.
 */
interface LayerClock {
  playing: boolean;
  /** Wall clock reading the layer started from, in `performance.now()` terms. */
  epoch: number;
  /** Position kept while paused, in milliseconds. */
  pausedAt: number;
}

const clocks = new Map<string, LayerClock>();

function clockFor(layerId: string): LayerClock {
  let clock = clocks.get(layerId);
  if (!clock) {
    clock = { playing: true, epoch: performance.now(), pausedAt: 0 };
    clocks.set(layerId, clock);
  }
  return clock;
}

/** Playback position of one layer in milliseconds. */
export function layerTime(layerId: string, now = performance.now()): number {
  const clock = clockFor(layerId);
  return clock.playing ? now - clock.epoch : clock.pausedAt;
}

export function isLayerPlaying(layerId: string): boolean {
  return clockFor(layerId).playing;
}

export function setLayerPlaying(layerId: string, playing: boolean, now = performance.now()): void {
  const clock = clockFor(layerId);
  if (clock.playing === playing) return;
  if (playing) {
    clock.epoch = now - clock.pausedAt;
  } else {
    clock.pausedAt = now - clock.epoch;
  }
  clock.playing = playing;
}

export function restartLayer(layerId: string, now = performance.now()): void {
  const clock = clockFor(layerId);
  clock.epoch = now;
  clock.pausedAt = 0;
}

export function forgetLayerClock(layerId: string): void {
  clocks.delete(layerId);
}
