import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/**
 * Whether the main window is on screen.
 *
 * A window closed to the tray stays loaded while it draws a theme the daemon
 * cannot. WebView2 is not told that it is hidden, so the page keeps refreshing
 * at the monitor's rate: what is only worth drawing for somebody looking has to
 * ask here. The page's own `document.hidden` stays false.
 */
export function useWindowShown(): boolean {
  const [shown, setShown] = useState(true);
  useEffect(() => {
    if (!isTauri()) return;
    let current = true;
    // An event that comes while the question is under way is the newer answer.
    let told = false;
    const take = (value: boolean) => {
      told = true;
      if (current) setShown(value);
    };
    const listeners = [
      listen("main-window-closed", () => take(false)),
      listen("main-window-shown", () => take(true)),
    ];
    void Promise.all(listeners)
      .then(() => invoke<boolean>("main_window_shown"))
      .then((value) => {
        if (current && !told) setShown(value !== false);
      })
      .catch(() => {});
    // Only a window on screen gets the focus.
    const focused = () => take(true);
    window.addEventListener("focus", focused);
    return () => {
      current = false;
      window.removeEventListener("focus", focused);
      for (const listener of listeners) void listener.then((stop) => stop());
    };
  }, []);
  return shown;
}
