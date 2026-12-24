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
 * timestamp, so one moment in time is rendered once, in both places. The clock
 * runs for as long as somebody is subscribed.
 */

/** Frames a second for everything that draws live.
 *
 * Thirty, just under the panel's own rate of about 32 a second. Sending more
 * does not show more: the panel queues the excess and the delay grows without
 * limit — at 60 it reached 17 seconds. */
export const LIVE_FPS = 30;

export type LiveTick = (timestamp: number) => void;

const PERIOD = 1000 / LIVE_FPS;
const listeners = new Set<LiveTick>();
let timer: ReturnType<typeof setTimeout> | null = null;
/** When the next tick is due. */
let due = 0;

function fire() {
  timer = null;
  const now = performance.now();
  for (const listener of [...listeners]) {
    try {
      listener(now);
    } catch {
      // A failing subscriber must not stop the clock for the others.
    }
  }
  if (listeners.size === 0) return;
  // Aim at a fixed grid rather than sleeping a period after the work, so the
  // time each tick takes does not slowly push the rate below the target.
  due += PERIOD;
  const after = performance.now();
  // Far behind: the computer slept, or a tick ran long. Start a new grid here;
  // catching up would fire every missed tick in one burst.
  if (after - due > PERIOD) due = after;
  timer = setTimeout(fire, Math.max(0, due - after));
}

/** Calls `listener` on every tick until the returned function is called. */
export function subscribeLiveClock(listener: LiveTick): () => void {
  listeners.add(listener);
  if (timer === null) {
    due = performance.now();
    timer = setTimeout(fire, 0);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
