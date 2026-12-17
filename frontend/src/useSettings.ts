import { useCallback, useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";

export interface AppSettings {
  autostart: boolean;
  startMinimised: boolean;
  language: "ru" | "en";
  appearance: "light" | "dark" | "system";
  deviceAutoDetect: boolean;
  /** Turns the picture for a panel mounted sideways or upside down. */
  displayRotation: 0 | 90 | 180 | 270;
  /** Panel backlight, 8-255. The device forgets it between connections. */
  brightness: number;
}

export const DEFAULT_SETTINGS: AppSettings = {
  autostart: false,
  startMinimised: false,
  language: "en",
  appearance: "system",
  deviceAutoDetect: true,
  displayRotation: 0,
  brightness: 255,
};

function normalise(value: unknown): AppSettings {
  if (!value || typeof value !== "object") return DEFAULT_SETTINGS;
  const raw = value as Record<string, unknown>;
  const language = raw.language === "ru" ? "ru" : "en";
  const appearance =
    raw.appearance === "light" || raw.appearance === "dark" ? raw.appearance : "system";
  return {
    autostart: raw.autostart === true,
    startMinimised: raw.autostart === true && raw.startMinimised === true,
    language,
    appearance,
    deviceAutoDetect: raw.deviceAutoDetect !== false,
    displayRotation:
      raw.displayRotation === 90 || raw.displayRotation === 180 || raw.displayRotation === 270
        ? raw.displayRotation
        : 0,
    brightness:
      typeof raw.brightness === "number" && Number.isFinite(raw.brightness)
        ? Math.min(255, Math.max(8, Math.round(raw.brightness)))
        : 255,
  };
}

/**
 * Settings live in the backend so the tray, autostart and the next launch see
 * the same values. The browser-only harness keeps them in memory.
 */
export function useSettings() {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<unknown>("get_settings")
      .then((value) => {
        if (!cancelled) setSettings(normalise(value));
      })
      .catch(() => {
        if (!cancelled) setError("Settings could not be read; defaults are in use.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // The appearance choice paints the app itself, so it applies immediately.
  useEffect(() => {
    document.documentElement.dataset.appearance = settings.appearance;
  }, [settings.appearance]);

  const update = useCallback(
    async (patch: Partial<AppSettings>) => {
      const next = normalise({ ...settings, ...patch });
      setSettings(next);
      if (!isTauri()) return true;

      setSaving(true);
      setError(null);
      try {
        const saved = await invoke<unknown>("save_settings", { settings: next });
        setSettings(normalise(saved));
        return true;
      } catch (failure) {
        setError(typeof failure === "string" ? failure : "The settings could not be saved.");
        return false;
      } finally {
        setSaving(false);
      }
    },
    [settings]
  );

  return { settings, update, saving, error };
}
