import { invoke } from "@tauri-apps/api/core";
import { rememberSavedTheme } from "./layerBaking";
import type { ThemeDocument } from "./themeDocument";

/**
 * Reading and writing a theme's document. Everything goes through here, so the
 * layer cache always knows what is stored and never writes unsaved edits.
 */
export async function loadThemeFile(id: string): Promise<ThemeDocument> {
  const theme = await invoke<ThemeDocument>("load_theme", { id });
  rememberSavedTheme(theme);
  return theme;
}

export async function saveThemeFile(document: ThemeDocument): Promise<ThemeDocument> {
  const theme = await invoke<ThemeDocument>("save_theme", { document });
  rememberSavedTheme(theme);
  return theme;
}
