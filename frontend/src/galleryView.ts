import { useState } from "react";

/** How the gallery lays its themes out. */
export type GalleryView = "grid" | "small" | "list";

const KEY = "aio.gallery.view";

function stored(): GalleryView {
  try {
    const value = localStorage.getItem(KEY);
    return value === "small" || value === "list" ? value : "grid";
  } catch {
    return "grid";
  }
}

/** The chosen layout, kept for the next start. */
export function useGalleryView(): [GalleryView, (view: GalleryView) => void] {
  const [view, setView] = useState(stored);
  return [
    view,
    (next) => {
      setView(next);
      try {
        localStorage.setItem(KEY, next);
      } catch {
        // It still holds until the window is closed.
      }
    },
  ];
}
