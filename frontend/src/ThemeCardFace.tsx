import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { drawThemeToCanvas, preloadThemeMedia } from "./frameRenderer";
import { loadThemeFile } from "./themeFiles";
import { materialUsesTelemetry } from "./materials";
import { useTelemetry } from "./telemetry";
import { hasMetricVariables } from "./textVariables";
import { usePaintTurn } from "./paintTurns";
import { layersNeedingWindow, videoLayers } from "./editor/layerTypes";
import { t } from "./i18n";
import type { ThemeDocument } from "./themeDocument";

/** Too heavy or too private to play on a card: see `ThemeCardFace`. */
function staysStill(theme: ThemeDocument): boolean {
  return layersNeedingWindow(theme).length > 0 || videoLayers(theme).length > 0;
}

/** Loads what a card shows of its theme, again whenever the theme is saved. */
function useStoredTheme(id: string, stamp: string | undefined): ThemeDocument | null {
  const [theme, setTheme] = useState<ThemeDocument | null>(null);
  // `stamp` is the thumbnail: it changes when the theme is saved.
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void loadThemeFile(id)
      .then(async (loaded) => {
        if (!staysStill(loaded)) await preloadThemeMedia(loaded);
        if (!cancelled) setTheme(loaded);
      })
      .catch(() => {
        // The thumbnail stays; opening the theme reports what is wrong with it.
      });
    return () => {
      cancelled = true;
    };
  }, [id, stamp]);
  return theme;
}

/**
 * The face of a gallery card: the picture, the name, and what the theme asks of
 * the computer.
 *
 * The picture moves unless the theme has video or screen capture: starting every
 * video at once is a heavy way to show a list, and a capture would put the
 * desktop on it. Those keep the still thumbnail.
 */
export function ThemeCardFace({ id, name, thumbnail, moving }: {
  id: string;
  name: string;
  thumbnail: string | undefined;
  /** False while the window is hidden: nobody sees the card, the thumbnail will do. */
  moving: boolean;
}) {
  const theme = useStoredTheme(id, thumbnail);
  const needsWindow = theme !== null && layersNeedingWindow(theme).length > 0;
  return (
    <>
      <div className="theme-preview" aria-hidden="true">
        {thumbnail ? <img src={thumbnail} alt="" className="theme-card-thumb" /> : <span />}
        {moving && theme && !staysStill(theme) && <LivePicture theme={theme} />}
      </div>
      <h2>{name}</h2>
      {/* A space holds the line, so cards do not grow when their themes load. */}
      <p>{theme ? `${t("layers")}: ${theme.layers.length} · ${t(needsWindow ? "needs the window" : "background")}` : "\u00a0"}</p>
    </>
  );
}

function LivePicture({ theme }: { theme: ThemeDocument }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useTelemetry(
    theme.layers.some(
      (layer) =>
        layer.visible &&
        (layer.type === "metrics" ||
          (layer.type === "animation" && materialUsesTelemetry(layer.content)) ||
          (layer.type === "text" && hasMetricVariables(String(layer.content.text ?? "")))),
    ),
  );
  usePaintTurn(() => {
    const ctx = canvas.current?.getContext("2d");
    if (ctx) drawThemeToCanvas(ctx, theme, performance.now());
  });
  return <canvas ref={canvas} width={320} height={320} className="theme-card-live" />;
}
