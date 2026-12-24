/** The right panel while there is no single layer to set up. */

import { Cpu, Trash2 } from "lucide-react";
import type { ThemeDocument, ThemeLayer } from "../themeDocument";
import { t } from "../i18n";
import { layerTypeIcon, unfinishedReason, videoLayers } from "./layerTypes";

interface Props {
  document: ThemeDocument;
  selectedIds: string[];
  onSelect: (ids: string[]) => void;
  onRemove: (ids: string[]) => void;
}

export function ThemePanel({ document: theme, selectedIds, onSelect, onRemove }: Props) {
  if (selectedIds.length > 1) {
    return (
      <section className="properties" aria-label={t("Properties")}>
        <div className="properties-body">
          <h3 className="panel-title">
            {t("Layers selected")}: {selectedIds.length}
          </h3>
          <p className="hint">{t("Drag any of them on the canvas and they move together. The arrow keys move them too.")}</p>
          <button type="button" className="wide-button danger-button" onClick={() => onRemove(selectedIds)}>
            <Trash2 size={15} aria-hidden="true" /> {t("Delete selected")}
          </button>
        </div>
      </section>
    );
  }

  const unfinished = theme.layers
    .map((layer) => ({ layer, reason: unfinishedReason(theme, layer) }))
    .filter((entry) => entry.reason);

  const row = (layer: ThemeLayer, note?: string | null) => {
    const Icon = layerTypeIcon(layer.type);
    return (
      <button key={layer.id} type="button" className="theme-row" data-kind={layer.type} onClick={() => onSelect([layer.id])}>
        <Icon size={15} aria-hidden="true" />
        <span>{layer.name}</span>
        {note && <small>{note}</small>}
      </button>
    );
  };

  return (
    <section className="properties" aria-label={t("Properties")}>
      <div className="properties-body">
        <h3 className="panel-title">{t("Theme as a whole")}</h3>
        <div className="drawn-by">
          <Cpu size={20} aria-hidden="true" />
          <div>
            <b>{t("Drawn by the background process")}</b>
            <p>{t("The window can be closed: it is unloaded from memory and the screen keeps going.")}</p>
          </div>
        </div>
        {videoLayers(theme).length > 0 && (
          <p className="hint">
            {t("If Windows has no decoder for a video, the app window draws the theme until it has made a copy the background process can play. One with transparency keeps the window in memory.")}
          </p>
        )}
        {unfinished.length > 0 && (
          <>
            <h3 className="panel-title">{t("Needs finishing")}</h3>
            <div className="theme-rows">{unfinished.map(({ layer, reason }) => row(layer, reason))}</div>
          </>
        )}
        <p className="hint">
          {t(
            "Select a layer in the list or on the canvas to change it. Dragging always moves the active layer; Alt + click picks the one underneath.",
          )}
        </p>
      </div>
    </section>
  );
}
