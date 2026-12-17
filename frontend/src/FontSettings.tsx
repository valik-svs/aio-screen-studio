import { useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { addUserFont, removeUserFont, useUserFonts, userFontValue } from "./fonts";
import { t } from "./i18n";

/** The fonts the user added: each one available to every theme. */
export function FontSettings() {
  const fonts = useUserFonts();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add(files: FileList | null) {
    if (!files || files.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      for (const file of Array.from(files)) await addUserFont(file);
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "The font could not be added.");
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <section className="settings-group" id="settings-fonts">
      <h3>{t("Fonts")}</h3>
      <div className="settings-row">
        <span>{t("Your .ttf and .otf files, for every theme")}</span>
        <button className="text-button" type="button" disabled={busy} onClick={() => input.current?.click()}>
          <Plus size={14} aria-hidden="true" /> {busy ? t("Adding…") : t("Add font")}
        </button>
        <input
          ref={input}
          type="file"
          accept=".ttf,.otf"
          multiple
          hidden
          onChange={(event) => void add(event.currentTarget.files)}
        />
      </div>
      {fonts.map((font) => (
        <div className="settings-row font-row" key={font.file}>
          <span className="font-sample" style={{ fontFamily: userFontValue(font.family), fontWeight: font.weight, fontStyle: font.italic ? "italic" : "normal" }}>
            {font.family}
          </span>
          <span className="font-file">{font.file}</span>
          <button
            className="icon-button"
            type="button"
            aria-label={t("Remove font")}
            title={t("Remove font")}
            onClick={() => void removeUserFont(font.file).catch(() => setError("The font could not be removed."))}
          >
            <Trash2 size={16} aria-hidden="true" />
          </button>
        </div>
      ))}
      {error && (
        <p className="field-error" role="alert">
          {t(error)}
        </p>
      )}
    </section>
  );
}
