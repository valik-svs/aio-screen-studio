import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { forgetBakedLayers } from "./layerBaking";

/**
 * Fonts every Windows 10 and 11 has, so a theme looks the same on any
 * computer. The value is what a text layer stores as its font family.
 */
export const STANDARD_FONTS: { label: string; value: string }[] = [
  { label: "Segoe UI", value: "Segoe UI, sans-serif" },
  { label: "Bahnschrift", value: "Bahnschrift, sans-serif" },
  { label: "Arial", value: "Arial, sans-serif" },
  { label: "Arial Black", value: "Arial Black, sans-serif" },
  { label: "Calibri", value: "Calibri, sans-serif" },
  { label: "Candara", value: "Candara, sans-serif" },
  { label: "Corbel", value: "Corbel, sans-serif" },
  { label: "Franklin Gothic Medium", value: "Franklin Gothic Medium, sans-serif" },
  { label: "Tahoma", value: "Tahoma, sans-serif" },
  { label: "Trebuchet MS", value: "Trebuchet MS, sans-serif" },
  { label: "Verdana", value: "Verdana, sans-serif" },
  { label: "Impact", value: "Impact, fantasy" },
  { label: "Cambria", value: "Cambria, serif" },
  { label: "Constantia", value: "Constantia, serif" },
  { label: "Georgia", value: "Georgia, serif" },
  { label: "Palatino Linotype", value: "Palatino Linotype, serif" },
  { label: "Times New Roman", value: "Times New Roman, serif" },
  { label: "Consolas", value: "Consolas, monospace" },
  { label: "Courier New", value: "Courier New, monospace" },
  { label: "Lucida Console", value: "Lucida Console, monospace" },
  { label: "Comic Sans MS", value: "Comic Sans MS, cursive" },
  { label: "Ink Free", value: "Ink Free, cursive" },
  { label: "Segoe Print", value: "Segoe Print, cursive" },
  { label: "Segoe Script", value: "Segoe Script, cursive" },
  { label: "Gabriola", value: "Gabriola, serif" },
];

export interface UserFont {
  family: string;
  file: string;
  weight: number;
  italic: boolean;
}

/** The font family value a text layer stores for a font the user added. */
export function userFontValue(family: string): string {
  return `"${family.replace(/"/g, "")}", sans-serif`;
}

/** The first family in a stored value, without quotes: what a list shows. */
export function fontLabel(value: string): string {
  return value.split(",")[0].trim().replace(/^["']|["']$/g, "");
}

let fonts: UserFont[] = [];
const registered = new Map<string, FontFace>();
const listeners = new Set<(fonts: UserFont[]) => void>();
let ready: Promise<void> | null = null;

function publish(next: UserFont[]) {
  fonts = next;
  // Text drawn until now may have used a fallback for a font that just arrived.
  forgetBakedLayers();
  for (const listener of listeners) listener(fonts);
}

async function register(font: UserFont) {
  if (registered.has(font.file)) return;
  const buffer = await invoke<ArrayBuffer>("read_font", { file: font.file });
  const face = new FontFace(font.family, buffer, {
    weight: String(font.weight),
    style: font.italic ? "italic" : "normal",
  });
  await face.load();
  document.fonts.add(face);
  registered.set(font.file, face);
}

/**
 * Reads the fonts folder and registers every font with the page, once. The
 * renderer awaits this before drawing, so a theme never draws its text in the
 * fallback font only because its own font was still loading.
 */
export function userFontsReady(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  if (!ready) {
    ready = (async () => {
      try {
        const listed = await invoke<UserFont[]>("list_fonts");
        await Promise.all(listed.map((font) => register(font).catch(() => {})));
        publish(listed.filter((font) => registered.has(font.file)));
      } catch {
        publish([]);
      }
    })();
  }
  return ready;
}

export async function addUserFont(file: File): Promise<UserFont> {
  const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
  const font = await invoke<UserFont>("import_font", { name: file.name, bytes });
  await register(font);
  if (!fonts.some((known) => known.file === font.file)) {
    publish([...fonts, font].sort((a, b) => a.family.localeCompare(b.family) || a.weight - b.weight));
  }
  return font;
}

export async function removeUserFont(file: string): Promise<void> {
  await invoke("remove_font", { file });
  const face = registered.get(file);
  if (face) document.fonts.delete(face);
  registered.delete(file);
  publish(fonts.filter((font) => font.file !== file));
}

let installed: Promise<string[]> | null = null;

/**
 * Font families installed in Windows. Any of them draws on this computer, in
 * the window and on the screen; the standard ones are also on every other.
 */
export function useInstalledFonts(): string[] {
  const [families, setFamilies] = useState<string[]>([]);
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    installed ??= invoke<string[]>("list_installed_fonts").catch(() => {
      installed = null;
      return [];
    });
    void installed.then((list) => {
      if (alive) setFamilies(list);
    });
    return () => {
      alive = false;
    };
  }, []);
  return families;
}

/** The fonts the user added, kept current as they are added and removed. */
export function useUserFonts(): UserFont[] {
  const [current, setCurrent] = useState(fonts);
  useEffect(() => {
    listeners.add(setCurrent);
    void userFontsReady();
    setCurrent(fonts);
    return () => {
      listeners.delete(setCurrent);
    };
  }, []);
  return current;
}
