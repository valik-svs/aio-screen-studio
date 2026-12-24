/** What the material animations have in common: the interface, random numbers, noise and colour ramps. */

export interface Material {
  /** Side of the square picture it paints. */
  readonly size: number;
  /** How many times `settle` runs before the first real tick. */
  readonly warm: number;
  settle(knobs: number[], drive: number): void;
  /** Moves the material by `dt` seconds. */
  step(dt: number, knobs: number[], drive: number): void;
  /** Paints RGB into an RGBA buffer whose alpha is already opaque. */
  paint(out: Uint8ClampedArray, knobs: number[], drive: number, look: number): void;
}

export type Rgb = [number, number, number];

/** Materials advance this many seconds at a time. */
export const TICK = 1 / 30;

export const clamp = (v: number, min: number, max: number) => (v < min ? min : v > max ? max : v);
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const smooth = (from: number, to: number, v: number) => {
  const t = clamp((v - from) / (to - from), 0, 1);
  return t * t * (3 - 2 * t);
};

export const rgb = (hex: string): Rgb => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
];

/** 256 RGB entries running evenly through the given colours. */
export function ramp(...hexes: string[]): Float32Array {
  const stops = hexes.map(rgb);
  const last = stops.length - 1;
  const table = new Float32Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const at = (i / 255) * last;
    const from = Math.min(last - 1, at | 0);
    for (let c = 0; c < 3; c++) table[i * 3 + c] = lerp(stops[from][c], stops[from + 1][c], at - from);
  }
  return table;
}

/** A fixed sequence, so a material starts the same way everywhere. */
export function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** 64 × 64 random values: the lattice of `noise`, and grain by itself. */
export const LATTICE = new Float32Array(4096);
{
  const next = random(7);
  for (let i = 0; i < 4096; i++) LATTICE[i] = next();
}

/** Value noise, 0–1, repeating every 64. */
export function noise(x: number, y: number): number {
  const col = Math.floor(x);
  const row = Math.floor(y);
  let fx = x - col;
  let fy = y - row;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const left = col & 63;
  const right = (col + 1) & 63;
  const top = (row & 63) * 64;
  const bottom = ((row + 1) & 63) * 64;
  const a = LATTICE[left + top];
  const b = LATTICE[left + bottom];
  const upper = a + (LATTICE[right + top] - a) * fx;
  return upper + (b + (LATTICE[right + bottom] - b) * fx - upper) * fy;
}
