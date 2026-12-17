/**
 * Shared audio level in 0–1, written by the audio capture and read by the
 * renderer. It stays at 1 while nothing captures, so animations run steadily
 * instead of freezing at zero.
 */
let level = 1;
let hasSource = false;

export function audioLevel(): number {
  return level;
}

export function audioSourceActive(): boolean {
  return hasSource;
}

export function setAudioLevel(next: number | null): void {
  if (next === null) {
    // A closed program freezes the effect in its lowest state, and nothing else
    // keeps processing it.
    level = 0;
    hasSource = false;
    return;
  }
  level = Math.max(0, Math.min(1, next));
  hasSource = true;
}

export function clearAudioSource(): void {
  level = 1;
  hasSource = false;
}

import { useEffect } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";

interface AudioSnapshot {
  level: number;
  bands: number[];
  active: boolean;
}

let bands: number[] = [];

export function audioBands(): number[] {
  return bands;
}

/**
 * Polls the system audio level while `active`. The first call starts the
 * capture in the backend; when nothing is captured the level falls back to a
 * steady 1 so animations keep running instead of freezing.
 */
export function useAudioLevel(active: boolean): void {
  useEffect(() => {
    if (!active || !isTauri()) {
      clearAudioSource();
      return;
    }
    let cancelled = false;

    const poll = async () => {
      try {
        const snapshot = await invoke<AudioSnapshot>("get_audio_level");
        if (cancelled) return;
        bands = Array.isArray(snapshot.bands) ? snapshot.bands : [];
        setAudioLevel(snapshot.active ? snapshot.level : null);
      } catch {
        if (cancelled) return;
        // No capture: freeze the effect in its lowest state rather than guessing.
        setAudioLevel(null);
      }
    };

    void poll();
    const interval = setInterval(() => void poll(), 60);
    return () => {
      cancelled = true;
      clearInterval(interval);
      clearAudioSource();
    };
  }, [active]);
}
