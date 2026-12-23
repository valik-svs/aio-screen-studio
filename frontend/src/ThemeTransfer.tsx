import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { X } from "lucide-react";
import { t } from "./i18n";
import { showToast } from "./toasts";

interface ImportedTheme {
  id: string;
  name: string;
  missingFonts: string[];
}

type Notice =
  | { kind: "error"; title: string; text: string }
  | { kind: "fonts"; name: string; fonts: string[] };

/**
 * Themes as `.aiotheme` files. The app process opens the system dialogs and
 * reads and writes the files itself, so no path and no media passes through
 * the window.
 */
export function useThemeTransfer(onImported: () => Promise<void>) {
  const [busy, setBusy] = useState<"import" | "export" | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const pending = useRef(false);

  async function run(kind: "import" | "export", failed: string, action: () => Promise<void>) {
    if (!isTauri() || pending.current) return;
    pending.current = true;
    setBusy(kind);
    try {
      await action();
    } catch (reason) {
      setNotice({ kind: "error", title: failed, text: typeof reason === "string" ? reason : "Please try again." });
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  const exportTheme = (id: string) =>
    run("export", "The theme was not exported", async () => {
      const file = await invoke<string | null>("export_theme", { id, fileType: t("AIO Screen Studio theme") });
      if (file) showToast({ tone: "success", text: t("Theme saved to “{file}”").replace("{file}", () => file) });
    });

  const importTheme = () =>
    run("import", "The theme was not imported", async () => {
      const theme = await invoke<ImportedTheme | null>("import_theme", { fileType: t("AIO Screen Studio theme") });
      if (!theme) return;
      await onImported();
      if (theme.missingFonts.length > 0) setNotice({ kind: "fonts", name: theme.name, fonts: theme.missingFonts });
      else showToast({ tone: "success", text: t("Theme “{name}” imported").replace("{name}", () => theme.name) });
    });

  return { busy, notice, dismissNotice: () => setNotice(null), exportTheme, importTheme };
}

/** Why an import or export failed, or which fonts an imported theme needs. */
export function ThemeTransferNotice({ notice, onClose }: { notice: Notice | null; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (notice) dialog.current?.showModal();
    else dialog.current?.close();
  }, [notice]);

  return (
    <dialog ref={dialog} aria-labelledby="theme-transfer-title" onClose={onClose}>
      {notice && (
        <div className="dialog-content">
          <div className="dialog-heading">
            <h2 id="theme-transfer-title">
              {notice.kind === "error" ? t(notice.title) : t("Theme “{name}” imported").replace("{name}", () => notice.name)}
            </h2>
            <button className="icon-button" type="button" aria-label={t("Close")} onClick={onClose}>
              <X size={20} aria-hidden="true" />
            </button>
          </div>
          {notice.kind === "error" ? (
            <p role="alert">{t(notice.text)}</p>
          ) : (
            <>
              <p>{t("This computer does not have these fonts. The text uses a fallback until you add them in Settings → Fonts:")}</p>
              <ul>
                {notice.fonts.map((font) => (
                  <li key={font}>{font}</li>
                ))}
              </ul>
            </>
          )}
          <div className="confirm-actions">
            <button className="primary-button" type="button" onClick={onClose}>
              {t("OK")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
