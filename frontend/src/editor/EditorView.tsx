import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Copy, Eye, EyeOff, GripVertical, Lock, Redo2, Trash2, Tv, Undo2, Unlock, X } from "lucide-react";
import { LCD_CANVAS_SIZE, type ThemeAsset, type ThemeDocument } from "../themeDocument";
import { useThemeDraft, withNewLayer } from "./useThemeDraft";
import { CanvasStage } from "./CanvasStage";
import { LayerProperties } from "./LayerProperties";
import { LayerPalette, type FileUse, type LayerChoice } from "./LayerPalette";
import { ThemePanel } from "./ThemePanel";
import { bracketPart, layerSummary, layerTargets, layerTypeIcon } from "./layerTypes";
import { mediaKindForFile } from "../mediaManager";
import { guessFit, guessMaskChannel } from "../mediaInspect";
import { TRIAL_LAYER_ID } from "../layerBaking";
import { t } from "../i18n";
import { subscribeLiveClock } from "../liveClock";
import { createPacer } from "../themeNeeds";
import { GestureContext } from "./controls";
import { showToast } from "../toasts";

/** Fields whose typing is one undo step per visit, not one per keystroke. */
function isTypingField(target: EventTarget): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  return target instanceof HTMLInputElement && (target.type === "text" || target.type === "search");
}

/** Controls that use the arrow keys themselves. */
function usesArrowKeys(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && Boolean(target.closest("input, select, textarea, [role='radiogroup']"));
}

interface Props {
  saved: ThemeDocument;
  applying: boolean;
  irlActive: boolean;
  /** Writes the document to disk and returns what was stored. */
  onPersist: (document: ThemeDocument) => Promise<ThemeDocument | null>;
  onApply: (document: ThemeDocument) => Promise<boolean>;
  onSendLive: (document: ThemeDocument, timestamp: number) => Promise<boolean>;
  onIrlChange: (active: boolean) => void;
  onImportAsset: (themeId: string, file: File, kind: string) => Promise<ThemeAsset | null>;
  onDraftChange: (dirty: boolean) => void;
  /** Opens the settings at the fonts the user added. */
  onManageFonts: () => void;
}


export function EditorView({
  saved,
  applying,
  irlActive,
  onPersist,
  onApply,
  onSendLive,
  onIrlChange,
  onImportAsset,
  onDraftChange,
  onManageFonts,
}: Props) {
  const draft = useThemeDraft(saved, onPersist);
  const [pickedIds, setSelectedIds] = useState<string[]>([]);
  // Undo can take away a layer that is still picked; it must not count as selected.
  const layers = draft.document?.layers;
  const selectedIds = useMemo(
    () => pickedIds.filter((id) => layers?.some((layer) => layer.id === id)),
    [pickedIds, layers],
  );
  const [error, setError] = useState<string | null>(null);
  const documentRef = useRef<ThemeDocument | null>(draft.document);
  documentRef.current = draft.document;
  const sending = useRef(false);
  // The choice the pointer is on in the palette, shown on the canvas only.
  const [trial, setTrial] = useState<LayerChoice | null>(null);
  const [layersOpen, setLayersOpen] = useState(true);
  const [propertiesOpen, setPropertiesOpen] = useState(true);
  // The row a dragged layer would land on, so the list says where it is going.
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  // The layer whose name is being edited in its own row (double-click or F2).
  const [renamingId, setRenamingId] = useState<string | null>(null);

  useEffect(() => onDraftChange(draft.dirty), [draft.dirty, onDraftChange]);

  /**
   * Gestures, so that one action is one undo step: a press of the mouse up to
   * its release (a slider drag, a resize on the canvas, a drag on the colour
   * wheel), and the typing done in one visit to a text field. A press closes an
   * open typing gesture first, or the next drag would be folded into it.
   */
  const pointerGesture = useRef(false);
  const typingGesture = useRef(false);
  const { beginGesture, endGesture } = draft;
  useEffect(() => {
    const release = () => {
      if (!pointerGesture.current) return;
      pointerGesture.current = false;
      endGesture();
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("blur", release);
    };
  }, [endGesture]);
  const gestureHandlers = {
    onPointerDownCapture: () => {
      if (typingGesture.current) {
        typingGesture.current = false;
        endGesture();
      }
      if (pointerGesture.current) return;
      pointerGesture.current = true;
      beginGesture();
    },
    onFocusCapture: (event: React.FocusEvent) => {
      if (!isTypingField(event.target) || typingGesture.current) return;
      typingGesture.current = true;
      beginGesture();
    },
    onBlurCapture: (event: React.FocusEvent) => {
      if (!isTypingField(event.target) || !typingGesture.current) return;
      typingGesture.current = false;
      endGesture();
    },
  };
  const gestureApi = { begin: beginGesture, end: endGesture };
  useEffect(() => setSelectedIds([]), [saved.id]);

  /**
   * Editor shortcuts. A text field keeps its own keys (its Ctrl+Z undoes the
   * typing, Delete deletes a character); everywhere else — the canvas, the
   * layer list, a slider, a button that still has focus after a click — they
   * act on the theme. Refs keep one listener for the editor's lifetime.
   */
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const selectedRef = useRef(selectedIds);
  selectedRef.current = selectedIds;
  /** Save, then say so, with a way to put it on the screen straight away. */
  const saveAndTell = async () => {
    const current = draftRef.current;
    if (!(await current.save())) return;
    showToast({
      tone: "info",
      text: t("Saved"),
      action: { label: "Show on screen", run: () => void onApplyRef.current(documentRef.current!) },
    });
  };
  /** Remove layers in one undo step and offer that step back. */
  const removeAndTell = (ids: string[]) => {
    const current = draftRef.current;
    const names = ids.map((id) => current.document?.layers.find((layer) => layer.id === id)?.name ?? "");
    current.beginGesture();
    for (const id of ids) current.removeLayer(id);
    current.endGesture();
    setSelectedIds((selected) => selected.filter((id) => !ids.includes(id)));
    showToast({
      tone: "info",
      icon: "trash",
      text: ids.length === 1 ? t("Layer “{name}” deleted").replace("{name}", names[0]) : t("Layers deleted: {count}").replace("{count}", String(ids.length)),
      action: { label: "Undo", run: () => draftRef.current.undo() },
    }, 6000);
  };
  const onApplyRef = useRef(onApply);
  onApplyRef.current = onApply;
  const saveAndTellRef = useRef(saveAndTell);
  saveAndTellRef.current = saveAndTell;
  const removeAndTellRef = useRef(removeAndTell);
  removeAndTellRef.current = removeAndTell;

  useEffect(() => {
    // Holding an arrow down is one move, so it is one undo step too.
    let nudging = false;
    const endNudge = () => {
      if (!nudging) return;
      nudging = false;
      draftRef.current.endGesture();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key.startsWith("Arrow")) endNudge();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.target && isTypingField(event.target))) return;
      if (event.target instanceof HTMLElement && event.target.closest("[role='dialog']")) return;
      const current = draftRef.current;
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && key === "z" && !event.shiftKey) {
        event.preventDefault();
        current.undo();
      } else if (mod && (key === "y" || (key === "z" && event.shiftKey))) {
        event.preventDefault();
        current.redo();
      } else if (mod && key === "s") {
        event.preventDefault();
        if (current.dirty) void saveAndTellRef.current();
      } else if (mod && key === "d" && selectedRef.current.length === 1) {
        event.preventDefault();
        const id = current.duplicateLayer(selectedRef.current[0]);
        if (id) setSelectedIds([id]);
      } else if (!mod && !event.altKey && event.key.startsWith("Arrow") && selectedRef.current.length > 0 && !usesArrowKeys(event.target)) {
        const movable = (current.document?.layers ?? []).filter(
          (layer) => selectedRef.current.includes(layer.id) && !layer.locked && layer.type !== "correction",
        );
        if (movable.length === 0) return;
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1;
        const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
        const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
        if (!nudging) {
          nudging = true;
          current.beginGesture();
        }
        for (const layer of movable) {
          current.patchTransform(layer.id, { x: layer.transform.x + dx, y: layer.transform.y + dy });
        }
      } else if (!mod && (event.key === "Delete" || event.key === "Backspace") && selectedRef.current.length > 0) {
        // A locked layer is one the user protected: a stray key leaves it be.
        const removable = selectedRef.current.filter(
          (id) => !current.document?.layers.find((layer) => layer.id === id)?.locked,
        );
        if (removable.length === 0) return;
        event.preventDefault();
        removeAndTellRef.current(removable);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", endNudge);
    return () => {
      endNudge();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", endNudge);
    };
  }, []);

  // A file let go beside the canvas would otherwise be opened by the web view
  // in place of the whole editor, unsaved work included.
  useEffect(() => {
    const ignoreFiles = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    };
    window.addEventListener("dragover", ignoreFiles);
    window.addEventListener("drop", ignoreFiles);
    return () => {
      window.removeEventListener("dragover", ignoreFiles);
      window.removeEventListener("drop", ignoreFiles);
    };
  }, []);

  /**
   * One live sender, driven by the shared clock that also paints the preview,
   * so both render the same instant. It never overlaps itself: queuing frames
   * behind a slow one is what made the picture stutter. A tick that is skipped
   * because the previous frame is still in flight leaves the panel holding the
   * picture it already has.
   */
  useEffect(() => {
    if (!irlActive) return;
    let cancelled = false;
    const due = createPacer();
    const unsubscribe = subscribeLiveClock((timestamp) => {
      const current = documentRef.current;
      if (!current || sending.current || cancelled || !due(current)) return;
      sending.current = true;
      void onSendLive(current, timestamp).finally(() => {
        sending.current = false;
      });
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [irlActive, onSendLive]);

  const document = draft.document;
  const tried = useMemo(() => {
    if (!document || !trial) return null;
    const { document: next, layer } = withNewLayer(document, trial.type, trial.seed);
    const shown = { ...layer, id: TRIAL_LAYER_ID };
    return { document: { ...next, layers: next.layers.map((item) => (item === layer ? shown : item)) }, layer: shown };
  }, [document, trial]);
  if (!document) return null;

  const selectedLayer = selectedIds.length === 1
    ? document.layers.find((layer) => layer.id === selectedIds[0]) ?? null
    : null;

  // The list reads top-down: the first row is the layer drawn last, on top.
  const listed = [...document.layers].reverse();

  /**
   * Gives a layer the file just imported for it. Built on the draft as it is
   * now: the import takes a while, and edits made meanwhile must stay.
   */
  function giveImported(layerId: string, asset: ThemeAsset, content: Record<string, unknown>) {
    const current = documentRef.current;
    if (!current?.layers.some((layer) => layer.id === layerId)) return;
    draftRef.current.update({
      ...current,
      assets: [...current.assets, asset],
      layers: current.layers.map((layer) =>
        layer.id === layerId ? { ...layer, content: { ...layer.content, ...content } } : layer
      ),
    });
  }

  async function importMedia(file: File) {
    const kind = mediaKindForFile(file.name);
    if (!kind || !selectedLayer) {
      setError(t("Unsupported media format"));
      return;
    }
    const asset = await onImportAsset(document!.id, file, kind);
    if (!asset) {
      setError(t("The file could not be imported."));
      return;
    }
    setError(null);
    giveImported(selectedLayer.id, asset, { assetId: asset.id, assetPath: asset.path, kind });
  }

  async function importMask(file: File) {
    if (!mediaKindForFile(file.name) || !selectedLayer) {
      setError(t("Unsupported media format"));
      return;
    }
    const asset = await onImportAsset(document!.id, file, "mask");
    if (!asset) {
      setError(t("The file could not be imported."));
      return;
    }
    setError(null);
    giveImported(selectedLayer.id, asset, {
      source: "file",
      assetPath: asset.path,
      // The kind decides how the frame is fetched later: a GIF is baked into
      // frames, a video plays in an element, everything else is one still picture.
      assetKind: mediaKindForFile(file.name) ?? "image",
    });
  }

  function addChoice({ type, seed }: LayerChoice) {
    const id = draftRef.current.addLayer(type, seed);
    if (id) setSelectedIds([id]);
  }

  /** A file from the palette or dropped on the canvas becomes a layer of its own. */
  async function addFile(file: File, use: FileUse) {
    const refuse = (reason: string) =>
      setError(`${file.name}: ${t(reason)} ${t("PNG, JPG, WEBP, BMP, GIF, MP4 or WEBM up to 32 MB")}`);
    const kind = mediaKindForFile(file.name);
    if (!kind) return refuse("This format is not supported.");
    const asset = await onImportAsset(document!.id, file, use === "mask" ? "mask" : kind);
    if (!asset) return refuse("The file could not be imported.");
    setError(null);
    const name = file.name.replace(/\.[^.]+$/, "").slice(0, 60);
    const id = use === "mask"
      ? draftRef.current.addLayer(
          "mask",
          {
            name,
            content: { source: "file", assetPath: asset.path, assetKind: kind, channel: await guessMaskChannel(file, kind) },
            transform: { x: 0, y: 0, width: LCD_CANVAS_SIZE, height: LCD_CANVAS_SIZE },
          },
          asset,
        )
      : draftRef.current.addLayer(
          "media",
          {
            name,
            content: { assetId: asset.id, assetPath: asset.path, kind },
            transform: { fit: await guessFit(file, kind) },
          },
          asset,
        );
    if (id) setSelectedIds([id]);
  }

  // Masks and corrections with something to act on: each gets its own bracket.
  const reaching = document.layers
    .map((layer) => ({ layer, targets: layerTargets(document, layer).map((target) => target.id) }))
    .filter((entry) => entry.targets.length > 0);

  // The top bar belongs to the shell; the editor fills the middle of it.
  const barSlot = window.document.getElementById("editor-bar-slot");
  const bar = (
      <header className="editor-bar">
        <label className="theme-name">
          <span className="visually-hidden">{t("Theme name")}</span>
          <input
            className="theme-name-field"
            value={document.name}
            maxLength={120}
            onChange={(event) => draft.rename(event.currentTarget.value)}
          />
        </label>
        {/* Words, not a lone yellow dot nobody could read. */}
        {draft.dirty && (
          <span className="dirty-chip">
            <span className="dirty-dot" aria-hidden="true" />
            {t("Unsaved changes")}
          </span>
        )}
        <span className="editor-bar-spacer" />

        <button
          type="button"
          className={`irl-toggle${irlActive ? " irl-on" : ""}`}
          aria-pressed={irlActive}
          title={irlActive ? t("Live LCD preview is active") : t("Enable live LCD preview while editing")}
          onClick={() => onIrlChange(!irlActive)}
        >
          <span className="irl-dot" />
          {t("Show edits on the screen as I go")}
          <span className="irl-state">{t(irlActive ? "On" : "Off")}</span>
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={!draft.dirty || draft.saving}
          onClick={() => void saveAndTell()}
        >
          {draft.saving ? t("Saving…") : t("Save")}
        </button>
        <button
          type="button"
          className="primary-button"
          disabled={applying || draft.saving}
          onClick={async () => {
            // Apply shows what is on screen now, so unsaved work is stored first.
            if (draft.dirty && !(await draft.save())) return;
            await onApply(documentRef.current ?? document);
          }}
        >
          <Tv size={16} aria-hidden="true" />
          {applying ? t("Applying…") : t(draft.dirty ? "Save and show on screen" : "Show on screen")}
        </button>
      </header>
  );

  return (
    <section className="editor" aria-label={t("Layer Editor")}>
      {barSlot ? createPortal(bar, barSlot) : bar}

      <GestureContext.Provider value={gestureApi}>
      <div
        className="editor-grid"
        data-layers-open={layersOpen}
        data-properties-open={propertiesOpen}
        {...gestureHandlers}
      >
        <button
          type="button"
          className="panel-edge-button panel-edge-button-left"
          aria-label={t(layersOpen ? "Hide layers" : "Show layers")}
          title={t(layersOpen ? "Hide layers" : "Show layers")}
          onClick={() => setLayersOpen((open) => !open)}
        >
          {layersOpen ? <ChevronLeft size={16} /> : <ChevronRight size={16} />}
        </button>
        <button
          type="button"
          className="panel-edge-button panel-edge-button-right"
          aria-label={t(propertiesOpen ? "Hide properties" : "Show properties")}
          title={t(propertiesOpen ? "Hide properties" : "Show properties")}
          onClick={() => setPropertiesOpen((open) => !open)}
          >
          {propertiesOpen ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
        </button>
        {layersOpen && (
        <aside className="layers-column" aria-label={t("Layers")}>
          <LayerPalette onTry={setTrial} onAdd={addChoice} onAddFile={(file, use) => void addFile(file, use)} />
          <div className="column-head">
            <span>{t("Layers")}</span>
            {/* Undo and redo sat below as plain words, reading as neither
                buttons nor a heading. They act on the layer list, so they live
                in its header, next to the one other action it has. */}
            <div className="column-head-actions">
              <button
                type="button"
                className="icon-action"
                aria-label={t("Undo")}
                title={`${t("Undo")} (Ctrl+Z)`}
                disabled={!draft.canUndo}
                onClick={draft.undo}
              >
                <Undo2 size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-action"
                aria-label={t("Redo")}
                title={`${t("Redo")} (Ctrl+Y)`}
                disabled={!draft.canRedo}
                onClick={draft.redo}
              >
                <Redo2 size={15} aria-hidden="true" />
              </button>
            </div>
          </div>
          {listed.length === 0 ? (
            <p className="hint layers-none">{t("Pick a type above, or drop a picture, GIF or video on the canvas.")}</p>
          ) : (
            <ol className="layer-rows">
              {listed.map((layer) => {
                return (
                <li
                  key={layer.id}
                  // The row is one object: the card, not the name button inside
                  // it, carries the border, the hover and the selected state, so
                  // a layer no longer looks like a label with loose buttons
                  // floating beside it.
                  className="layer-row"
                  data-kind={layer.type}
                  data-hidden={!layer.visible || undefined}
                  data-selected={selectedIds.includes(layer.id) || undefined}
                  data-drop-target={dropTarget === layer.id || undefined}
                  // Reordering is a drag, and a drag is no use from a keyboard.
                  // The arrows that used to do it took the room the layer's own
                  // name needed, so the keys do it instead.
                  // The whole card selects, not only the name: a click on the
                  // row's padding used to do nothing, which read as "the first
                  // click did not take".
                  onClick={(event) => {
                    if ((event.target as HTMLElement).closest("button, input, .layer-grip")) return;
                    setSelectedIds([layer.id]);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "F2" && renamingId !== layer.id) {
                      event.preventDefault();
                      setSelectedIds([layer.id]);
                      setRenamingId(layer.id);
                      return;
                    }
                    if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
                    event.preventDefault();
                    draft.moveLayer(layer.id, event.key === "ArrowUp" ? 1 : -1);
                  }}
                  onDragOver={(event) => {
                    event.preventDefault();
                    if (dropTarget !== layer.id) setDropTarget(layer.id);
                  }}
                  onDragLeave={(event) => {
                    // Only when the pointer has left the row itself, not moved
                    // between the name and the buttons inside it.
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                      setDropTarget((current) => (current === layer.id ? null : current));
                    }
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    setDropTarget(null);
                    draft.reorderLayer(event.dataTransfer.getData("text/plain"), layer.id);
                  }}
                >
                  <span className="reach" aria-hidden="true">
                    {reaching.map((entry) => (
                      <i
                        key={entry.layer.id}
                        data-kind={entry.layer.type}
                        data-part={bracketPart(document.layers, entry.layer.id, layer.id, entry.targets)}
                      />
                    ))}
                  </span>
                  {/* Somewhere to take hold of. Dragging used to start on the
                      name button, which gave no sign that it could be dragged. */}
                  <span
                    className="layer-grip"
                    draggable
                    aria-hidden="true"
                    title={t("Drag to reorder · Alt + ↑ ↓")}
                    onDragStart={(event) => {
                      event.dataTransfer.setData("text/plain", layer.id);
                      event.dataTransfer.effectAllowed = "move";
                    }}
                    onDragEnd={() => setDropTarget(null)}
                  >
                    <GripVertical size={14} />
                  </span>
                  {renamingId === layer.id ? (
                    <span className="layer-select layer-renaming">
                      {(() => {
                        const Icon = layerTypeIcon(layer.type);
                        return <Icon className="layer-kind" size={14} aria-hidden="true" />;
                      })()}
                      <input
                        type="text"
                        className="layer-rename"
                        aria-label={t("Layer name")}
                        defaultValue={layer.name}
                        autoFocus
                        onFocus={(event) => event.currentTarget.select()}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") event.currentTarget.blur();
                          if (event.key === "Escape") {
                            event.currentTarget.value = layer.name;
                            event.currentTarget.blur();
                          }
                        }}
                        onBlur={(event) => {
                          const name = event.currentTarget.value.trim();
                          if (name && name !== layer.name) draft.patchLayer(layer.id, { name });
                          setRenamingId(null);
                        }}
                      />
                    </span>
                  ) : (
                  <button
                    type="button"
                    className="layer-select"
                    aria-pressed={selectedIds.includes(layer.id)}
                    title={`${layer.name} · ${t(layer.type)} · ${t("Double-click or F2 to rename")}`}
                    onDoubleClick={() => {
                      setSelectedIds([layer.id]);
                      setRenamingId(layer.id);
                    }}
                    onClick={(event) => {
                      if (event.ctrlKey || event.shiftKey) {
                        setSelectedIds((ids) =>
                          ids.includes(layer.id) ? ids.filter((id) => id !== layer.id) : [...ids, layer.id]
                        );
                      } else {
                        setSelectedIds([layer.id]);
                      }
                    }}
                  >
                    {/* The type as an icon rather than a word: spelling it out
                        beside four buttons left the name a few characters wide. */}
                    {(() => {
                      const Icon = layerTypeIcon(layer.type);
                      return <Icon className="layer-kind" size={14} aria-hidden="true" />;
                    })()}
                    <span className="layer-text">
                      <span className="layer-title">{layer.name}</span>
                      <span className="layer-summary">{layerSummary(document, layer)}</span>
                    </span>
                  </button>
                  )}
                  <button
                    type="button"
                    className={`layer-state-button${layer.visible ? "" : " layer-state-off"}`}
                    aria-label={layer.visible ? `${t("Visible · Hide")} ${layer.name}` : `${t("Hidden · Show")} ${layer.name}`}
                    onClick={() => draft.patchLayer(layer.id, { visible: !layer.visible })}
                  >
                    {layer.visible ? <Eye size={15} aria-hidden="true" /> : <EyeOff size={15} aria-hidden="true" />}
                  </button>
                  <button
                    type="button"
                    className={`layer-state-button${layer.locked ? " layer-state-off" : ""}`}
                    aria-label={`${t("Lock")} ${layer.name}`}
                    onClick={() => draft.patchLayer(layer.id, { locked: !layer.locked })}
                  >
                    {layer.locked ? <Lock size={15} aria-hidden="true" /> : <Unlock size={15} aria-hidden="true" />}
                  </button>
                  {/* These used to live only in the properties panel, which meant
                      acting on a layer took selecting it first. They belong with
                      the layer they act on — but six buttons plus a name do not
                      fit a 250px column, so only visibility and lock stay put
                      and the rest appear on the row being used. */}
                  <span className="layer-actions">
                  <button
                    type="button"
                    className="layer-state-button"
                    aria-label={`${t("Duplicate")} ${layer.name}`}
                    title={t("Duplicate")}
                    onClick={() => {
                      const id = draft.duplicateLayer(layer.id);
                      if (id) setSelectedIds([id]);
                    }}
                  >
                    <Copy size={15} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="layer-state-button layer-state-danger"
                    aria-label={`${t("Delete")} ${layer.name}`}
                    title={t("Delete")}
                    onClick={() => removeAndTell([layer.id])}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                  </button>
                  </span>
                </li>
                );
              })}
            </ol>
          )}
          {listed.length > 0 && (
            <p className="hint layer-hint">{t("F2 — rename · Del — delete · Ctrl+D — copy · arrows — move by 1 px, with Shift by 10")}</p>
          )}
        </aside>
        )}

        <CanvasStage
          document={tried?.document ?? document}
          trial={tried?.layer.name ?? null}
          selectedIds={tried ? [tried.layer.id] : selectedIds}
          onDropFiles={async (files, use) => {
            // One by one, so the layers keep the order the files came in.
            for (const file of files) await addFile(file, use);
          }}
          onSelect={setSelectedIds}
          onMove={(positions) => {
            for (const position of positions) {
              draft.patchTransform(position.id, { x: position.x, y: position.y });
            }
          }}
          onResize={(layerId, transform) => draft.patchTransform(layerId, transform)}
          onRotate={(layerId, rotation) => draft.patchTransform(layerId, { rotation })}
        />

        {!selectedLayer && propertiesOpen && (
          <ThemePanel document={document} selectedIds={selectedIds} onSelect={setSelectedIds} onRemove={removeAndTell} />
        )}
        {selectedLayer && propertiesOpen && (
          <LayerProperties
            document={document}
            layer={selectedLayer}
            onPatchLayer={(patch) => draft.patchLayer(selectedLayer.id, patch)}
            onPatchTransform={(patch) => draft.patchTransform(selectedLayer.id, patch)}
            onPatchContent={(patch) => draft.patchContent(selectedLayer.id, patch)}
            onImportMedia={(file) => void importMedia(file)}
            onImportMask={(file) => void importMask(file)}
            onManageFonts={onManageFonts}
          />
        )}
      </div>
      </GestureContext.Provider>

      {(error || draft.error) && (
        <p className="editor-error" role="alert">
          <span>{error ?? t(draft.error ?? "")}</span>
          {error && (
            <button type="button" className="icon-action" aria-label={t("Close")} onClick={() => setError(null)}>
              <X size={15} aria-hidden="true" />
            </button>
          )}
        </p>
      )}
    </section>
  );
}
