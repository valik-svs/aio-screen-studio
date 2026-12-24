import { useEffect, useRef } from "react";

/**
 * Small live pictures — palette tiles, gallery cards — painted one at a time, in
 * turn. Their total cost stays that of a single picture however many are on
 * screen: more of them move less smoothly instead of slowing the canvas down.
 */
interface Painter {
  paint: () => void;
  /** Whether there is anything new to paint; one that has not lets the next go. */
  due: () => boolean;
}

/** One turn per refresh of an ordinary monitor. A faster one must not cost more. */
const TURN_MS = 1000 / 60;
/** How long to rest when nothing on screen has anything new. */
const REST_MS = 200;

const painters = new Set<Painter>();
let queue: Painter[] = [];
let paused = false;
let cancel: (() => void) | null = null;
let lastTurn = 0;

function onNextRefresh() {
  const frame = requestAnimationFrame(next);
  cancel = () => cancelAnimationFrame(frame);
}

function next(now: number) {
  cancel = null;
  if (painters.size === 0 || paused) {
    queue = [];
    return;
  }
  // Refreshes come unevenly: without the slack a 60 Hz monitor would lose some.
  if (now - lastTurn < TURN_MS - 4) return onNextRefresh();
  for (let left = painters.size; left > 0; left--) {
    if (queue.length === 0) queue = [...painters];
    const painter = queue.shift()!;
    if (!painters.has(painter) || !painter.due()) continue;
    lastTurn = now;
    painter.paint();
    return onNextRefresh();
  }
  const rest = setTimeout(onNextRefresh, REST_MS);
  cancel = () => clearTimeout(rest);
}

/** Stops every picture while the window is hidden and there is nobody to see them. */
export function pausePaintTurns(value: boolean): void {
  paused = value;
  if (!paused && !cancel && painters.size > 0) onNextRefresh();
}

const always = () => true;

/** Calls `paint` whenever this component's turn comes and it is `due`, for as long as it is mounted. */
export function usePaintTurn(paint: () => void, due: () => boolean = always): void {
  const latest = useRef({ paint, due });
  latest.current = { paint, due };
  useEffect(() => {
    const painter = { paint: () => latest.current.paint(), due: () => latest.current.due() };
    painters.add(painter);
    // Not at the end of a rest: a new picture shows at once.
    if (!paused) {
      cancel?.();
      onNextRefresh();
    }
    return () => {
      painters.delete(painter);
    };
  }, []);
}
