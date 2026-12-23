import { useEffect, useRef } from "react";

/**
 * Small live pictures — palette tiles, gallery cards — painted one per screen
 * refresh, in turn. Their total cost stays that of a single picture however
 * many are on screen: more of them move less smoothly instead of slowing the
 * canvas down.
 */
const painters = new Set<() => void>();
let queue: (() => void)[] = [];
let frame = 0;

function next() {
  if (painters.size === 0) {
    frame = 0;
    queue = [];
    return;
  }
  if (queue.length === 0) queue = [...painters];
  const paint = queue.shift()!;
  if (painters.has(paint)) paint();
  frame = requestAnimationFrame(next);
}

/** Calls `paint` whenever this component's turn comes, for as long as it is mounted. */
export function usePaintTurn(paint: () => void): void {
  const latest = useRef(paint);
  latest.current = paint;
  useEffect(() => {
    const run = () => latest.current();
    painters.add(run);
    if (!frame) frame = requestAnimationFrame(next);
    return () => {
      painters.delete(run);
    };
  }, []);
}
