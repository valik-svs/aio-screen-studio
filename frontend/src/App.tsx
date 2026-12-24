import { useEffect, useRef, useState } from "react";
import { Toaster, showToast } from "./toasts";
import type { ThemeStarter } from "./useThemes";
import { Copy, Download, Grid2x2, Grid3x3, List, Monitor, Pencil, Plus, Settings, Trash2, Upload, X } from "lucide-react";
import { useDeviceStatus } from "./useDeviceStatus";
import { useThemes } from "./useThemes";
import { useSettings } from "./useSettings";
import { setLanguage, t } from "./i18n";
import { EditorView } from "./editor/EditorView";
import { FontSettings } from "./FontSettings";
import { useGalleryView } from "./galleryView";
import { ThemeTransferNotice, useThemeTransfer } from "./ThemeTransfer";
import { subscribeLiveClock } from "./liveClock";
import { useTelemetry } from "./telemetry";
import { createPacer, themeSensors } from "./themeNeeds";
import { copyVideos } from "./videoCopies";
import { videoLayers } from "./editor/layerTypes";
import { pausePaintTurns } from "./paintTurns";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useAudioLevel } from "./audioLevel";
import { pullCaptureFrame } from "./captureManager";
import { readAnimationConfig, type ThemeDocument } from "./themeDocument";
import { useWindowShown } from "./windowShown";
import { loadThemeFile } from "./themeFiles";

/** Themes tried on one after another are not worth copying. */
const COPY_AFTER_MS = 3000;

export function App() {
  const status = useDeviceStatus();
  const windowShown = useWindowShown();
  useEffect(() => pausePaintTurns(!windowShown), [windowShown]);
  const {
    settings: appSettings,
    update: updateSettings,
    saving: savingSettings,
    error: settingsError,
  } = useSettings();
  // Applied during render so every child translates with the chosen language.
  setLanguage(appSettings.language);

  const themeStore = useThemes(appSettings.language);
  const [galleryView, setGalleryView] = useGalleryView();
  const themeTransfer = useThemeTransfer(themeStore.loadThemes);
  const settingsDialog = useRef<HTMLDialogElement>(null);
  const deleteThemeDialog = useRef<HTMLDialogElement>(null);
  const newThemeDialog = useRef<HTMLDialogElement>(null);
  const [newThemeName, setNewThemeName] = useState("");
  const [newThemeStarter, setNewThemeStarter] = useState<ThemeStarter>("empty");
  const openNewTheme = () => {
    setNewThemeName(t("My theme"));
    setNewThemeStarter("empty");
    newThemeDialog.current?.showModal();
  };
  const leaveDialog = useRef<HTMLDialogElement>(null);
  // Why the dialog asks: leaving the editor, closing the window or quitting.
  const [leaveReason, setLeaveReason] = useState<"editor" | "close" | "quit">("editor");
  const pendingLeave = useRef<(() => void) | null>(null);

  const [selectedThemeId, setSelectedThemeId] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState<"themes" | "editor">("themes");
  const [irlActive, setIrlActive] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [deletingTheme, setDeletingTheme] = useState<{ id: string; name: string } | null>(null);
  // The slider's own value while it is being dragged, so the panel follows the
  // handle without a settings write on every step.
  const [brightnessDraft, setBrightnessDraft] = useState(appSettings.brightness);

  useEffect(() => setBrightnessDraft(appSettings.brightness), [appSettings.brightness]);

  // The device forgets its brightness: the daemon sets 255 whenever it opens the
  // port. Push the stored value back whenever a panel turns up.
  useEffect(() => {
    if (!isTauri() || status !== "Screen connected") return;
    void invoke("set_brightness", { value: appSettings.brightness }).catch(() => {});
  }, [status, appSettings.brightness]);

  useEffect(() => {
    if (selectedThemeId) void themeStore.loadTheme(selectedThemeId);
  }, [selectedThemeId]);

  // Leaving the editor stops the live preview, so the display keeps what was applied.
  /**
   * Keeps an applied theme moving.
   *
   * Applying writes one picture to the panel, which is all a still theme needs.
   * Anything that changes over time — an animation, a clock, a metric — stayed
   * frozen once the editor was closed, because nothing was drawing it. This
   * loop draws it, on the same clock the editor uses, and stands down whenever
   * the editor is mirroring so the two never talk over each other.
   */
  // The document this loop is drawing, kept so the telemetry poll below can see
  // whether it asks for a sensor.
  const [appliedDocument, setAppliedDocument] = useState<ThemeDocument | null>(null);

  // Without this the editor was the only thing polling sensors, so an applied
  // theme with a metric or a {CPU_TEMP} in its text drew "No data" on the panel
  // the moment the editor was closed.
  const appliedSensors = themeSensors(irlActive ? null : appliedDocument);
  useTelemetry(appliedSensors.active, appliedSensors.gpu);
  useAudioLevel(
    (appliedDocument?.layers ?? []).some(
      (layer) => layer.visible && layer.type === "animation" && readAnimationConfig(layer.content).audioSource === "system"
    )
  );

  useEffect(() => {
    const id = themeStore.appliedThemeId;
    const edited = themeStore.selectedTheme;
    // A theme the daemon draws needs nothing from this window.
    if (!isTauri() || !id || irlActive || themeStore.appliedInDaemon) {
      setAppliedDocument(null);
      return;
    }
    let cancelled = false;
    let sending = false;
    let unsubscribe: (() => void) | null = null;
    const copying = new AbortController();

    void (async () => {
      // The open theme is the fresher copy of the same document while it is
      // being edited: reading only from disk meant this loop kept pushing the
      // version from before the last save, over anything Apply had just sent.
      let applied: ThemeDocument;
      if (edited && edited.id === id) {
        applied = edited;
      } else {
        try {
          applied = await loadThemeFile(id);
        } catch {
          return; // the theme is gone; the panel is blanked by the delete itself
        }
      }
      if (cancelled) return;
      setAppliedDocument(applied);
      // Only the editor pulled these, so an applied capture stood still, or
      // black after a restart, as soon as the editor was closed.
      const captures = applied.layers.filter((layer) => layer.visible && layer.type === "capture");
      const due = createPacer();
      unsubscribe = subscribeLiveClock((timestamp) => {
        if (cancelled) return;
        for (const layer of captures) void pullCaptureFrame(layer, timestamp);
        if (sending || !due(applied)) return;
        sending = true;
        void themeStore
          .sendAppliedFrame(applied, appSettings.displayRotation, timestamp)
          .finally(() => {
            sending = false;
          });
      });
      if (videoLayers(applied).length === 0) return;
      // The daemon turned this theme down over a video. Once it has copies it can
      // play them, and this window has nothing left to do.
      await new Promise((resolve) => setTimeout(resolve, COPY_AFTER_MS));
      try {
        copying.signal.throwIfAborted();
        await copyVideos(applied, copying.signal);
        await invoke("hand_to_daemon", { themeId: applied.id });
      } catch {
        // One with transparency, or one that does not play: this window goes on.
      }
    })();

    return () => {
      cancelled = true;
      copying.abort();
      unsubscribe?.();
    };
    // selectedTheme is a dependency on purpose: saving the open theme replaces
    // it, which restarts this loop with the document that was just saved.
  }, [themeStore.appliedThemeId, themeStore.appliedInDaemon, themeStore.selectedTheme, irlActive, appSettings.displayRotation]);

  // Unsaved edits keep the window alive when it is closed to the tray; without
  // them it is closed for real while the daemon draws the panel.
  useEffect(() => {
    if (!isTauri()) return;
    void invoke("set_unsaved_work", { unsaved: workspace === "editor" && editorDirty }).catch(() => {});
  }, [workspace, editorDirty]);

  // Showing edits on the screen needs an open editor: closing the window to
  // the tray turns it off, and it stays off when the window comes back.
  useEffect(() => {
    if (!isTauri()) return;
    const unlisten = listen("main-window-closed", () => setIrlActive(false));
    return () => { void unlisten.then((stop) => stop()); };
  }, []);

  useEffect(() => {
    if (workspace !== "editor" && irlActive) {
      setIrlActive(false);
      void themeStore.stopIrlPreview();
    }
  }, [workspace, irlActive]);

  /** Unsaved work is worth one question, never a silent loss. */
  function leaveEditor(action: () => void, reason: "editor" | "close" | "quit" = "editor") {
    if (workspace === "editor" && editorDirty) {
      setLeaveReason(reason);
      pendingLeave.current = action;
      if (!leaveDialog.current?.open) leaveDialog.current?.showModal();
      return;
    }
    action();
  }

  // The close button and Exit in the tray ask here when the editor holds
  // unsaved changes. Closing never hides an editor with them: there is no
  // way back to it but through this window, so it is a choice to drop them.
  const leaveEditorRef = useRef(leaveEditor);
  leaveEditorRef.current = leaveEditor;
  useEffect(() => {
    if (!isTauri()) return;
    const unlisten = listen<"close" | "quit">("main-close-requested", (event) => {
      const quitting = event.payload === "quit";
      leaveEditorRef.current(() => {
        setWorkspace("themes");
        void invoke(quitting ? "quit_app" : "close_main_window").catch(() => {});
      }, quitting ? "quit" : "close");
    });
    return () => { void unlisten.then((stop) => stop()); };
  }, []);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="wordmark">
          AIO
        </div>
        <nav className="segments" aria-label="Workspace">
          <button
            type="button"
            aria-current={workspace === "themes" ? "page" : undefined}
            onClick={() => leaveEditor(() => setWorkspace("themes"))}
          >
            {t("Themes")}
          </button>
          <button
            type="button"
            aria-current={workspace === "editor" ? "page" : undefined}
            disabled={!themeStore.selectedTheme}
            title={t("Select a theme to open Layer Editor")}
            onClick={() => setWorkspace("editor")}
          >
            {t("Layer Editor")}
          </button>
        </nav>
        {/* The open editor puts the theme name, saving and showing in here. */}
        <div id="editor-bar-slot" />
        <div className="topbar-right">
          <span className="device-pill" role="status" aria-live="polite">
            <span className="status-dot" data-connected={status === "Screen connected"} />
            {t(status)}
          </span>
          <button
            className="icon-button"
            type="button"
            aria-label={t("Settings")}
            title={t("Settings")}
            onClick={() => settingsDialog.current?.showModal()}
          >
            <Settings size={19} aria-hidden="true" />
          </button>
        </div>
      </header>

      <main id="main-content">
        {workspace === "themes" ? (
          <section className="themes-view" aria-labelledby="themes-title">
            <div className="themes-heading">
              <div>
                <h1 id="themes-title">{t("Themes")}</h1>
                <p>{t("Your saved screen compositions.")}</p>
              </div>
              {themeStore.themes.length > 0 && <div className="themes-heading-actions">
                <div className="segmented gallery-views" role="group" aria-label={t("View")}>
                  {([
                    ["grid", "Grid", Grid2x2],
                    ["small", "Small grid", Grid3x3],
                    ["list", "List", List],
                  ] as const).map(([view, label, Icon]) => (
                    <button
                      key={view}
                      type="button"
                      aria-label={t(label)}
                      title={t(label)}
                      aria-pressed={galleryView === view}
                      onClick={() => setGalleryView(view)}
                    >
                      <Icon size={17} aria-hidden="true" />
                    </button>
                  ))}
                </div>
                <button
                  className="secondary-button"
                  type="button"
                  disabled={themeStore.loading || themeStore.catalogBusy || themeTransfer.busy !== null}
                  onClick={() => void themeTransfer.importTheme()}
                >
                  <Download size={16} aria-hidden="true" />
                  {themeTransfer.busy === "import" ? t("Importing…") : t("Import theme")}
                </button>
                <button
                  className="primary-button"
                  type="button"
                  disabled={themeStore.loading || themeStore.creating}
                  onClick={openNewTheme}
                >
                  <Plus size={17} aria-hidden="true" />
                  {themeStore.creating ? t("Creating…") : t("New theme")}
                </button>
              </div>}
            </div>

            {themeStore.loading && <p className="themes-message">{t("Loading themes…")}</p>}

            {themeStore.error && (
              <div className="themes-message themes-error" role="alert">
                <p>{t(themeStore.error)}</p>
                <button className="text-button" type="button" onClick={() => void themeStore.loadThemes()}>
                  {t("Try again")}
                </button>
              </div>
            )}

            {!themeStore.loading && !themeStore.error && themeStore.themes.length === 0 && (
              <div className="empty-state">
                <h2>{t("Your screen starts here.")}</h2>
                <p>{t("Create an empty theme to begin building a composition.")}</p>
                <button
                  className="primary-button"
                  type="button"
                  disabled={themeStore.creating}
                  onClick={openNewTheme}
                >
                  <Plus size={17} aria-hidden="true" />
                  {themeStore.creating ? t("Creating…") : t("New theme")}
                </button>
                <button
                  className="text-button restore-defaults-button"
                  type="button"
                  disabled={themeTransfer.busy !== null}
                  onClick={() => void themeTransfer.importTheme()}
                >
                  {themeTransfer.busy === "import" ? t("Importing…") : t("Import theme")}
                </button>
                <button
                  className="text-button restore-defaults-button"
                  type="button"
                  disabled={themeStore.restoringDefaults}
                  onClick={() => void themeStore.restoreDefaultThemes()}
                >
                  {themeStore.restoringDefaults ? t("Restoring…") : t("Restore the five starter themes")}
                </button>
              </div>
            )}

            {themeStore.themes.length > 0 && (
              <div className="theme-grid" data-view={galleryView} aria-label={t("Themes")}>
                {themeStore.themes.map((theme) => {
                  const isApplied = themeStore.appliedThemeId === theme.id;
                  const thumbnail = themeStore.thumbnails[theme.id];
                  const layers = themeStore.layerCounts[theme.id];
                  return (
                    <article
                      className="theme-card"
                      key={theme.id}
                      data-selected={selectedThemeId === theme.id}
                      data-applied={isApplied}
                    >
                      <button
                        className="theme-card-select"
                        type="button"
                        aria-pressed={selectedThemeId === theme.id}
                        onClick={() => leaveEditor(() => setSelectedThemeId(theme.id))}
                        onDoubleClick={() =>
                          leaveEditor(() => {
                            setSelectedThemeId(theme.id);
                            setWorkspace("editor");
                          })
                        }
                      >
                        <div className="theme-preview" aria-hidden="true">
                          {thumbnail ? <img src={thumbnail} alt="" className="theme-card-thumb" /> : <span />}
                        </div>
                        <div className="theme-card-text">
                          <h2 title={theme.name}>{theme.name}</h2>
                          {/* A space holds the line, so cards do not grow when their themes load. */}
                          <p>{layers === undefined ? "\u00a0" : `${t("layers")}: ${layers}`}</p>
                        </div>
                      </button>
                      <div className="theme-card-actions">
                        {isApplied ? (
                          <span className="on-screen-badge">
                            <span className="badge-dot" /> {t("On screen")}
                          </span>
                        ) : (
                          <button
                            className="text-button apply-btn"
                            type="button"
                            disabled={themeStore.catalogBusy || themeStore.applyingTheme}
                            onClick={async () => {
                              if (await themeStore.applyThemeById(theme.id)) {
                                showToast({ tone: "success", text: t("“{name}” is on the screen now").replace("{name}", theme.name) });
                              }
                            }}
                            title={t("Show on screen")}
                          >
                            <Monitor size={15} aria-hidden="true" />
                            <span>{t("Put on screen")}</span>
                          </button>
                        )}
                        <span className="card-actions-spacer" />
                        <button
                          className="icon-action"
                          type="button"
                          aria-label={`${t("Edit")} ${theme.name}`}
                          title={t("Edit")}
                          disabled={themeStore.catalogBusy}
                          onClick={() =>
                            leaveEditor(() => {
                              setSelectedThemeId(theme.id);
                              setWorkspace("editor");
                            })
                          }
                        >
                          <Pencil size={15} aria-hidden="true" />
                        </button>
                        <button
                          className="icon-action"
                          type="button"
                          aria-label={`${t("Duplicate")} ${theme.name}`}
                          title={t("Duplicate")}
                          disabled={themeStore.catalogBusy}
                          onClick={() => void themeStore.duplicateTheme(theme.id)}
                        >
                          <Copy size={15} aria-hidden="true" />
                        </button>
                        <button
                          className="icon-action"
                          type="button"
                          aria-label={`${t("Export")} ${theme.name}`}
                          title={t("Export to a file")}
                          disabled={themeStore.catalogBusy || themeTransfer.busy !== null}
                          onClick={() => void themeTransfer.exportTheme(theme.id)}
                        >
                          <Upload size={15} aria-hidden="true" />
                        </button>
                        <button
                          className="icon-action icon-action-danger"
                          type="button"
                          aria-label={`${t("Delete")} ${theme.name}`}
                          title={t("Delete")}
                          disabled={themeStore.catalogBusy}
                          onClick={() => {
                            setDeletingTheme(theme);
                            deleteThemeDialog.current?.showModal();
                          }}
                        >
                          <Trash2 size={15} aria-hidden="true" />
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}

            {themeStore.loadingSelectedTheme && <p className="themes-message">{t("Opening selected theme…")}</p>}
            {themeStore.selectedThemeError && (
              <p className="field-error" role="alert">
                {themeStore.selectedThemeError}
              </p>
            )}
          </section>
        ) : themeStore.selectedTheme ? (
          <EditorView
            key={themeStore.selectedTheme.id}
            saved={themeStore.selectedTheme}
            applying={themeStore.applyingTheme}
            irlActive={irlActive}
            onPersist={themeStore.persistTheme}
            onApply={async (document) => {
              const applied = await themeStore.applyTheme(document, appSettings.displayRotation);
              if (applied) showToast({ tone: "success", text: t("“{name}” is saved and on the screen now").replace("{name}", document.name) });
              return applied;
            }}
            onSendLive={(document, timestamp) => themeStore.sendIrlPreview(document, appSettings.displayRotation, timestamp)}
            onIrlChange={(active) => {
              setIrlActive(active);
              if (!active) void themeStore.stopIrlPreview();
            }}
            onImportAsset={themeStore.importAsset}
            onDraftChange={setEditorDirty}
            onManageFonts={() => {
              settingsDialog.current?.showModal();
              document.getElementById("settings-fonts")?.scrollIntoView({ block: "start" });
            }}
          />
        ) : null}
      </main>
      <Toaster />
      <ThemeTransferNotice notice={themeTransfer.notice} onClose={themeTransfer.dismissNotice} />

      <dialog ref={leaveDialog} aria-labelledby="leave-title">
        <div className="dialog-content">
          <h2 id="leave-title">
            {t(leaveReason === "close" ? "Close without saving?" : leaveReason === "quit" ? "Exit without saving?" : "Leave without saving?")}
          </h2>
          <p>{t(leaveReason === "editor" ? "This theme has unsaved changes." : "This theme has unsaved changes. They will be lost.")}</p>
          <div className="confirm-actions">
            <button
              className="secondary-button"
              type="button"
              onClick={() => {
                pendingLeave.current = null;
                leaveDialog.current?.close();
              }}
            >
              {t("Cancel")}
            </button>
            <button
              className="danger-solid-button"
              type="button"
              onClick={() => {
                const action = pendingLeave.current;
                pendingLeave.current = null;
                setEditorDirty(false);
                leaveDialog.current?.close();
                action?.();
              }}
            >
              {t("Don’t save")}
            </button>
          </div>
        </div>
      </dialog>

      <dialog ref={newThemeDialog} aria-labelledby="new-theme-title" className="new-theme-dialog">
        <form
          className="dialog-content"
          method="dialog"
          onSubmit={async (event) => {
            event.preventDefault();
            const id = await themeStore.createEmptyTheme(newThemeName, newThemeStarter);
            if (!id) return;
            newThemeDialog.current?.close();
            leaveEditor(() => {
              setSelectedThemeId(id);
              setWorkspace("editor");
            });
          }}
        >
          <div className="dialog-heading">
            <h2 id="new-theme-title">{t("New theme")}</h2>
            <button className="icon-button" type="button" aria-label={t("Cancel")} onClick={() => newThemeDialog.current?.close()}>
              <X size={20} aria-hidden="true" />
            </button>
          </div>
          <label className="new-theme-field">
            <span>{t("Name")}</span>
            <input
              value={newThemeName}
              maxLength={120}
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setNewThemeName(event.currentTarget.value)}
            />
          </label>
          <fieldset className="new-theme-starters">
            <legend>{t("Start from")}</legend>
            {([
              ["empty", "Empty", "+"],
              ["clock", "Clock", "14:32"],
              ["temperature", "Temperature", "61°"],
              ["photo", "Photo or GIF", "▣"],
            ] as const).map(([value, label, glyph]) => (
              <label key={value} className="new-theme-starter" data-checked={newThemeStarter === value || undefined}>
                <input
                  type="radio"
                  name="starter"
                  value={value}
                  checked={newThemeStarter === value}
                  onChange={() => setNewThemeStarter(value)}
                />
                <span className="new-theme-starter-preview" aria-hidden="true">{glyph}</span>
                <span>{t(label)}</span>
              </label>
            ))}
          </fieldset>
          <div className="confirm-actions">
            <button className="secondary-button" type="button" onClick={() => newThemeDialog.current?.close()}>
              {t("Cancel")}
            </button>
            <button className="primary-button" type="submit" disabled={themeStore.creating || !newThemeName.trim()}>
              {themeStore.creating ? t("Creating…") : t("Create and open")}
            </button>
          </div>
        </form>
      </dialog>

      <dialog ref={deleteThemeDialog} aria-labelledby="delete-theme-title">
        <div className="dialog-content">
          <div className="dialog-heading">
            <h2 id="delete-theme-title">{t("Delete this theme?")}</h2>
            <button
              className="icon-button"
              type="button"
              aria-label={t("Cancel")}
              onClick={() => deleteThemeDialog.current?.close()}
            >
              <X size={20} aria-hidden="true" />
            </button>
          </div>
          <p>
            <strong>{deletingTheme?.name}</strong>
          </p>
          <div className="confirm-actions">
            <button className="secondary-button" type="button" onClick={() => deleteThemeDialog.current?.close()}>
              {t("Cancel")}
            </button>
            <button
              className="danger-solid-button"
              type="button"
              disabled={themeStore.catalogBusy}
              onClick={async () => {
                if (!deletingTheme) return;
                const removed = await themeStore.deleteTheme(deletingTheme.id);
                if (removed) {
                  if (selectedThemeId === deletingTheme.id) {
                    setSelectedThemeId(null);
                    setWorkspace("themes");
                  }
                  setDeletingTheme(null);
                  deleteThemeDialog.current?.close();
                }
              }}
            >
              {themeStore.catalogBusy ? t("Deleting…") : t("Delete permanently")}
            </button>
          </div>
        </div>
      </dialog>

      <dialog
        ref={settingsDialog}
        aria-labelledby="settings-title"
        onClick={(event) => {
          if (event.target === event.currentTarget) settingsDialog.current?.close();
        }}
      >
        <div className="dialog-content">
          <div className="dialog-heading">
            <h2 id="settings-title">{t("Settings")}</h2>
            <button
              className="icon-button"
              type="button"
              aria-label={t("Close settings")}
              onClick={() => settingsDialog.current?.close()}
            >
              <X size={20} aria-hidden="true" />
            </button>
          </div>

          <div className="dialog-body">
          <section className="settings-group">
            <h3>{t("Startup")}</h3>
            <div className="settings-row">
              <label htmlFor="setting-autostart">{t("Start with Windows")}</label>
              <button
                id="setting-autostart"
                type="button"
                role="switch"
                aria-checked={appSettings.autostart}
                className={`switch${appSettings.autostart ? " switch-on" : ""}`}
                disabled={savingSettings}
                onClick={() => void updateSettings({ autostart: !appSettings.autostart })}
              >
                <span className="switch-knob" />
              </button>
            </div>
            <div className="settings-row settings-row-nested">
              <label htmlFor="setting-minimised">{t("Start minimised to tray")}</label>
              <button
                id="setting-minimised"
                type="button"
                role="switch"
                aria-checked={appSettings.startMinimised}
                className={`switch${appSettings.startMinimised ? " switch-on" : ""}`}
                disabled={savingSettings || !appSettings.autostart}
                onClick={() => void updateSettings({ startMinimised: !appSettings.startMinimised })}
              >
                <span className="switch-knob" />
              </button>
            </div>
          </section>

          <section className="settings-group">
            <h3>{t("Language")}</h3>
            <div className="segmented">
              {(
                [
                  { value: "ru" as const, label: "Русский" },
                  { value: "en" as const, label: "English" },
                ]
              ).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={appSettings.language === option.value}
                  disabled={savingSettings}
                  onClick={() => void updateSettings({ language: option.value })}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </section>

          <section className="settings-group">
            <h3>{t("Appearance")}</h3>
            <div className="segmented">
              {(["light", "dark", "system"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={appSettings.appearance === option}
                  disabled={savingSettings}
                  onClick={() => void updateSettings({ appearance: option })}
                >
                  {t(option === "light" ? "Light" : option === "dark" ? "Dark" : "System")}
                </button>
              ))}
            </div>
          </section>

          <section className="settings-group">
            <h3>{t("AIO display")}</h3>
            {/* What the panel is doing right now, before the controls that
                change it. It used to sit at the very bottom of the section,
                under the brightness slider, where it read as a footnote. */}
            <p className="muted device-state">
              <span className="status-dot" data-connected={status === "Screen connected"} />
              {t(status)}
            </p>
            <div className="settings-row">
              <label htmlFor="setting-detect">{t("Detect display automatically")}</label>
              <button
                id="setting-detect"
                type="button"
                role="switch"
                aria-checked={appSettings.deviceAutoDetect}
                className={`switch${appSettings.deviceAutoDetect ? " switch-on" : ""}`}
                disabled={savingSettings}
                onClick={() => void updateSettings({ deviceAutoDetect: !appSettings.deviceAutoDetect })}
              >
                <span className="switch-knob" />
              </button>
            </div>
            <div className="settings-row">
              <span>{t("Display rotation")}</span>
              <div className="segmented">
                {([0, 90, 180, 270] as const).map((angle) => (
                  <button
                    key={angle}
                    type="button"
                    aria-pressed={appSettings.displayRotation === angle}
                    disabled={savingSettings}
                    onClick={() => void updateSettings({ displayRotation: angle })}
                  >
                    {angle}°
                  </button>
                ))}
              </div>
            </div>
            <div className="settings-row">
              <span>{t("Panel brightness")}</span>
              <div className="slider-row">
                <input
                  type="range"
                  min={8}
                  max={255}
                  step={1}
                  value={brightnessDraft}
                  disabled={savingSettings}
                  aria-label={t("Panel brightness")}
                  onChange={(event) => {
                    const value = Number(event.target.value);
                    // The handle follows the draft, not the saved value: bound
                    // to the saved one it could not move until the pointer was
                    // released, which is the one moment it does not need to.
                    // The panel is told at once so the change is felt while
                    // dragging; settings are written on release, to keep from
                    // rewriting the file on every pixel of travel.
                    void invoke("set_brightness", { value }).catch(() => {});
                    setBrightnessDraft(value);
                  }}
                  onPointerUp={() => void updateSettings({ brightness: brightnessDraft })}
                  onKeyUp={() => void updateSettings({ brightness: brightnessDraft })}
                />
                <span className="slider-value">{Math.round((brightnessDraft / 255) * 100)}%</span>
              </div>
            </div>
          </section>

          <FontSettings />

          <section className="settings-group">
            <h3>{t("Default themes")}</h3>
            <div className="settings-row">
              <span>{t("Restore the five starter themes")}</span>
              <button
                className="text-button"
                type="button"
                disabled={themeStore.restoringDefaults || themeStore.catalogBusy}
                onClick={() => void themeStore.restoreDefaultThemes()}
              >
                {themeStore.restoringDefaults ? t("Restoring…") : t("Restore…")}
              </button>
            </div>
          </section>

          <section className="settings-group">
            <details className="disclosure">
              <summary>{t("Not in this version")}</summary>
            <ul className="beta-list">
              <li>
                {t("Integrations")} <span className="badge">{t("beta")}</span>
              </li>
              <li>
                {t("Check for updates")} <span className="badge">{t("beta")}</span>
              </li>
            </ul>
            </details>
          </section>

          {settingsError && (
            <p className="field-error" role="alert">
              {t(settingsError)}
            </p>
          )}
          </div>
        </div>
      </dialog>
    </div>
  );
}
