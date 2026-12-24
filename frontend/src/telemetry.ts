import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";

/**
 * Metrics the daemon actually reports. RAM is deliberately absent: the shipped
 * daemon's `TelemetrySnapshot` has no memory field, so a RAM widget could only
 * show an invented value.
 */
export type MetricKey =
  | "cpu_usage"
  | "cpu_freq"
  | "cpu_temp"
  | "gpu_usage"
  | "gpu_freq"
  | "gpu_temp"
  | "gpu_power";

export interface MetricDefinition {
  key: MetricKey;
  label: string;
  unit: string;
  min: number;
  max: number;
  /** Daemon group, used to decide whether the whole source is missing. */
  group: "cpu" | "gpu";
}

export const METRIC_DEFINITIONS: MetricDefinition[] = [
  { key: "cpu_usage", label: "CPU load", unit: "%", min: 0, max: 100, group: "cpu" },
  { key: "cpu_freq", label: "CPU frequency", unit: "MHz", min: 0, max: 6000, group: "cpu" },
  { key: "cpu_temp", label: "CPU temperature", unit: "°C", min: 0, max: 100, group: "cpu" },
  { key: "gpu_usage", label: "GPU load", unit: "%", min: 0, max: 100, group: "gpu" },
  { key: "gpu_freq", label: "GPU frequency", unit: "MHz", min: 0, max: 3000, group: "gpu" },
  { key: "gpu_temp", label: "GPU temperature", unit: "°C", min: 0, max: 100, group: "gpu" },
  { key: "gpu_power", label: "GPU power", unit: "W", min: 0, max: 500, group: "gpu" },
];

export function metricDefinition(key: string): MetricDefinition {
  return METRIC_DEFINITIONS.find((metric) => metric.key === key) ?? METRIC_DEFINITIONS[0];
}

export interface TelemetrySnapshot {
  cpu_usage: number;
  cpu_freq: number;
  cpu_temp: number;
  gpu_usage: number;
  gpu_freq: number;
  gpu_temp: number;
  gpu_power: number;
  active_app: string;
  app_category: string;
}

/**
 * The daemon reports an unavailable sensor as `0`, so a whole group reading
 * exactly zero is treated as "no source" rather than as a real measurement.
 * `cpu_temp` comes from PawnIO (AMD Zen) and is 0 where that driver is absent.
 */
export function metricValue(snapshot: TelemetrySnapshot | null, key: MetricKey): number | null {
  if (!snapshot) return null;
  if (key === "cpu_temp") return snapshot.cpu_temp > 0 ? snapshot.cpu_temp : null;
  if (metricDefinition(key).group === "gpu") {
    const groupSilent =
      snapshot.gpu_usage === 0 && snapshot.gpu_freq === 0 && snapshot.gpu_temp === 0 && snapshot.gpu_power === 0;
    if (groupSilent) return null;
  }
  const value = snapshot[key];
  return Number.isFinite(value) ? value : null;
}

/**
 * Latest snapshot shared with the synchronous frame renderer, which cannot await
 * an IPC round trip while painting a frame.
 */
let latest: TelemetrySnapshot | null = null;

export function getLatestTelemetry(): TelemetrySnapshot | null {
  return latest;
}

/** Recent samples per metric, oldest first. Only the frontend keeps them. */
const history = new Map<MetricKey, (number | null)[]>();

/** One sample a second for two minutes is plenty for a 320 px wide widget. */
export const METRIC_HISTORY_LENGTH = 120;

export function setLatestTelemetry(snapshot: TelemetrySnapshot | null): void {
  latest = snapshot;
  for (const definition of METRIC_DEFINITIONS) {
    const samples = history.get(definition.key) ?? [];
    samples.push(metricValue(snapshot, definition.key));
    if (samples.length > METRIC_HISTORY_LENGTH) samples.splice(0, samples.length - METRIC_HISTORY_LENGTH);
    history.set(definition.key, samples);
  }
}

/** History for one metric, oldest first; empty until the first poll lands. */
export function metricHistory(key: MetricKey): (number | null)[] {
  return history.get(key) ?? [];
}

function parseSnapshot(value: unknown): TelemetrySnapshot | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const numeric = (key: string) => (typeof raw[key] === "number" ? (raw[key] as number) : 0);
  return {
    cpu_usage: numeric("cpu_usage"),
    cpu_freq: numeric("cpu_freq"),
    cpu_temp: numeric("cpu_temp"),
    gpu_usage: numeric("gpu_usage"),
    gpu_freq: numeric("gpu_freq"),
    gpu_temp: numeric("gpu_temp"),
    gpu_power: numeric("gpu_power"),
    active_app: typeof raw.active_app === "string" ? raw.active_app : "",
    app_category: typeof raw.app_category === "string" ? raw.app_category : "idle",
  };
}

/**
 * One poll for the whole window, however many components want readings. Each
 * used to poll by itself and write its own sample into the shared history, so
 * two of them on screen made every graph run at twice its speed.
 */
type Listener = (snapshot: TelemetrySnapshot | null) => void;
/** Who wants readings, and whether those of the graphics card are among them. */
const listeners = new Map<Listener, boolean>();
let timer: ReturnType<typeof setInterval> | null = null;

async function poll(): Promise<void> {
  let next: TelemetrySnapshot | null = null;
  try {
    next = parseSnapshot(await invoke<unknown>("get_telemetry", { gpu: [...listeners.values()].includes(true) }));
  } catch {
    // Daemon unreachable: widgets show their calm "No data" state.
  }
  if (listeners.size === 0) return;
  setLatestTelemetry(next);
  for (const listener of listeners.keys()) listener(next);
}

function subscribe(listener: Listener, gpu: boolean): () => void {
  listeners.set(listener, gpu);
  if (timer === null) {
    timer = setInterval(() => void poll(), 1000);
    void poll();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/**
 * Readings once per second while `active`. An unreachable daemon keeps the
 * snapshot at `null`, which widgets show as a calm `No data` state. Without
 * `gpu` the graphics card is left alone, and its readings may stay empty.
 */
export function useTelemetry(active: boolean, gpu = true): TelemetrySnapshot | null {
  const [snapshot, setSnapshot] = useState<TelemetrySnapshot | null>(() => getLatestTelemetry());

  useEffect(() => {
    if (!active || !isTauri()) return;
    setSnapshot(getLatestTelemetry());
    return subscribe(setSnapshot, gpu);
  }, [active, gpu]);

  return snapshot;
}
