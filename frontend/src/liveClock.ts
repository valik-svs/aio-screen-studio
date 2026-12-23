/**
 * One clock for the live picture.
 *
 * The editor preview and the frame sent to the panel used to run on separate
 * timers: the preview on `requestAnimationFrame`, so at the monitor's refresh
 * rate, and the sender on its own `setInterval`. Each also read its own
 * `performance.now()`, so the two drew *different* moments of the same
 * animation, and the panel looked like it stuttered against the screen.
 *
 * Everything that paints live now subscribes here and is handed the tick's
 * timestamp, so one moment in time is rendered once, in both places.
 */

/** Frames a second for everything that draws live.
 *
 * Thirty, just under the panel's own rate of about 32 a second. Sending more
 * does not show more: the panel queues the excess and the delay grows without
 * limit — at 60 it reached 17 seconds. */
export const LIVE_FPS = 30;

export type LiveTick = (timestamp: number) => void;

const listeners = new Set<LiveTick>();
let timer: ReturnType<typeof setTimeout> | null = null;
let rate = 30;
let origin = 0;
let ticks = 0;

/** The most recent tick's timestamp, for a first paint before any tick lands. */
let latest = 0;

function fire() {
  ticks += 1;
  latest = performance.now();
  for (const listener of [...listeners]) {
    try {
      listener(latest);
    } catch {
      // A failing subscriber must not stop the clock for the others.
    }
  }
  schedule();
}

function schedule() {
  if (timer === null && listeners.size === 0) return;
  // Aim at a fixed grid rather than sleeping a period after the work, so the
  // time each tick takes does not slowly push the rate below the target.
  const now = performance.now();
  let due = origin + (ticks * 1000) / rate;
  if (now - due > 1000 / rate) {
    // Far behind: the computer slept, or a tick ran long. Start a new grid
    // here; catching up would fire every missed tick in one burst.
    origin = now;
    ticks = 0;
    due = now;
  }
  const wait = Math.max(0, due - now);
  timer = setTimeout(fire, wait);
}

export function startLiveClock(fps: number): void {
  const next = Math.max(1, Math.round(fps));
  if (timer !== null && next === rate) return;
  stopLiveClock();
  rate = next;
  origin = performance.now();
  latest = origin;
  ticks = 0;
  timer = setTimeout(fire, 0);
}

export function stopLiveClock(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

export function isLiveClockRunning(): boolean {
  return timer !== null;
}

/** Timestamp of the last tick, so a late subscriber paints the current moment. */
export function liveClockNow(): number {
  return latest || performance.now();
}

export function subscribeLiveClock(listener: LiveTick): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
