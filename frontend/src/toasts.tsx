import { useEffect, useState } from "react";
import { Check, Trash2 } from "lucide-react";
import { t } from "./i18n";

/**
 * Short confirmations after an action. Testers pressed Save or Apply and could
 * not tell whether anything had happened; every action on the screen or on a
 * file now answers in words. One at a time, bottom centre, gone in 4 s.
 */
export interface Toast {
  id: number;
  text: string;
  tone: "success" | "info";
  icon?: "check" | "trash";
  action?: { label: string; run: () => void };
}

type Listener = (toast: Toast | null) => void;

let current: Toast | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let nextId = 1;
const listeners = new Set<Listener>();

function publish(toast: Toast | null) {
  current = toast;
  for (const listener of listeners) listener(toast);
}

export function showToast(toast: Omit<Toast, "id">, durationMs = 4000) {
  clearTimeout(timer);
  publish({ ...toast, id: nextId++ });
  timer = setTimeout(() => publish(null), durationMs);
}

export function dismissToast() {
  clearTimeout(timer);
  publish(null);
}

export function Toaster() {
  const [toast, setToast] = useState<Toast | null>(current);
  useEffect(() => {
    listeners.add(setToast);
    return () => {
      listeners.delete(setToast);
    };
  }, []);
  if (!toast) return null;
  const Icon = toast.icon === "trash" ? Trash2 : Check;
  return (
    <div className="toast-region" role="status" aria-live="polite">
      <div key={toast.id} className={`toast toast-${toast.tone}`}>
        <Icon size={17} aria-hidden="true" />
        <span className="toast-text">{toast.text}</span>
        {toast.action && (
          <button
            type="button"
            className="toast-action"
            onClick={() => {
              toast.action!.run();
              dismissToast();
            }}
          >
            {t(toast.action.label)}
          </button>
        )}
      </div>
    </div>
  );
}
