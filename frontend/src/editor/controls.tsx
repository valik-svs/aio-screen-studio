/**
 * The controls of the properties panel: a number field that can be scrubbed, a
 * slider with an editable value and a way back to its default, a colour field
 * with its own picker, segmented buttons and a folding section.
 *
 * They exist because changing a value was the slow part of making a theme: a
 * `type=number` input applied every keystroke (typing 160 made the layer 1, then
 * 16 wide on the way), sliders showed a value that could not be typed, and
 * `type=color` opened the Windows colour dialog from the nineties.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, MoveHorizontal, UndoDot } from "lucide-react";
import { t } from "../i18n";

/** Opens and closes an undo gesture; see useThemeDraft. */
export const GestureContext = createContext<{ begin: () => void; end: () => void }>({
  begin: () => {},
  end: () => {},
});

/**
 * A run of wheel ticks is one gesture: the first tick opens it and it closes
 * once the wheel has been still for a moment.
 */
function useWheelGesture() {
  const gesture = useContext(GestureContext);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      gesture.end();
    }
  }, [gesture]);
  return () => {
    if (timer.current === null) gesture.begin();
    else window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      gesture.end();
    }, 450);
  };
}

/**
 * Evaluates what was typed into a number field: a number, a sum such as
 * `160/2`, or a change relative to the current value such as `+10` or `*2`.
 * A small parser rather than `eval`, so a field can never run code.
 */
export function evaluateNumber(input: string, current: number): number | null {
  let text = input.replace(/,/g, ".").replace(/\s+/g, "");
  if (text === "") return null;
  // A leading +, * or / works on the current value; a leading minus is a
  // negative number, since -5 is far more often meant than "five less".
  if (/^[+*/]/.test(text)) text = `${current}${text}`;
  let position = 0;
  const peek = () => text[position];
  function expression(): number {
    let value = term();
    while (peek() === "+" || peek() === "-") {
      const operator = text[position++];
      const right = term();
      value = operator === "+" ? value + right : value - right;
    }
    return value;
  }
  function term(): number {
    let value = factor();
    while (peek() === "*" || peek() === "/") {
      const operator = text[position++];
      const right = factor();
      value = operator === "*" ? value * right : value / right;
    }
    return value;
  }
  function factor(): number {
    if (peek() === "-") {
      position++;
      return -factor();
    }
    if (peek() === "+") {
      position++;
      return factor();
    }
    if (peek() === "(") {
      position++;
      const value = expression();
      if (peek() !== ")") throw new Error("unbalanced");
      position++;
      return value;
    }
    const match = /^\d*\.?\d+(e[+-]?\d+)?/i.exec(text.slice(position));
    if (!match) throw new Error("not a number");
    position += match[0].length;
    return Number(match[0]);
  }
  try {
    const value = expression();
    return position === text.length && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function clampTo(value: number, min?: number, max?: number) {
  let next = value;
  if (min !== undefined) next = Math.max(min, next);
  if (max !== undefined) next = Math.min(max, next);
  return next;
}

function roundTo(value: number, decimals: number) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

interface NumberProps {
  /** Full name, for the tooltip and screen readers; shown above the field when there is no `short`. */
  label: string;
  /** A letter or two shown inside the field, over the scrub arrows: X, Y, W, H. */
  short?: string;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  /** Step in stored units; the arrow keys and one pixel of drag move by it. */
  step?: number;
  /** Stored value × scale is what is shown: 0.35 shown as 35 %. */
  scale?: number;
  decimals?: number;
  unit?: string;
  /** Inside a slider row the label is already there. */
  bare?: boolean;
}

/**
 * A number that can be typed, dragged or stepped.
 *
 * Drag the ↔ handle left or right; Shift moves ten times as fast, Alt a tenth.
 * Typing applies on Enter or on leaving the field and accepts sums; Escape puts
 * back what was there. Arrows step, and so does the wheel, but only while the
 * field is being edited: a wheel that changed whatever it passed over turned
 * scrolling the panel into editing it.
 */
export function ScrubField({
  label,
  short,
  value,
  onChange,
  min,
  max,
  step = 1,
  scale = 1,
  decimals = 0,
  unit,
  bare = false,
}: NumberProps) {
  const shown = roundTo(value * scale, decimals);
  const [draft, setDraft] = useState<string | null>(null);
  const wheel = useWheelGesture();
  const drag = useRef<{ pointer: number; lastX: number; carry: number; value: number } | null>(null);
  const [scrubbing, setScrubbing] = useState(false);

  const apply = (displayed: number) => {
    const stored = clampTo(roundTo(displayed, decimals) / scale, min, max);
    if (stored !== value) onChange(stored);
  };

  const commitDraft = () => {
    if (draft === null) return;
    const next = evaluateNumber(draft, shown);
    setDraft(null);
    if (next !== null) apply(next);
  };

  const displayedStep = step * scale;
  const tooltip = `${t(label)}\n${t("Drag the arrows left or right to change.")}\n${t("Shift — ten times faster, Alt — finer.")}\n${t("You can type 160/2 or +10; Esc undoes the typing.")}`;

  const box = (
    <div className={`scrub-box${scrubbing ? " scrub-box-active" : ""}`}>
      <span
        className={`scrub-handle${short ? "" : " scrub-handle-icon"}`}
        title={tooltip}
        aria-hidden="true"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointer: event.pointerId, lastX: event.clientX, carry: 0, value: shown };
          setScrubbing(true);
        }}
        onPointerMove={(event) => {
          const active = drag.current;
          if (!active || active.pointer !== event.pointerId) return;
          const factor = event.shiftKey ? 10 : event.altKey ? 0.1 : 1;
          active.carry += (event.clientX - active.lastX) * factor;
          active.lastX = event.clientX;
          const steps = Math.trunc(active.carry);
          if (steps === 0) return;
          active.carry -= steps;
          active.value = clampTo(active.value + steps * displayedStep, min === undefined ? undefined : min * scale, max === undefined ? undefined : max * scale);
          apply(active.value);
        }}
        onPointerUp={(event) => {
          if (drag.current?.pointer !== event.pointerId) return;
          drag.current = null;
          setScrubbing(false);
        }}
        onPointerCancel={() => {
          drag.current = null;
          setScrubbing(false);
        }}
      >
        {short && <b>{short}</b>}
        <MoveHorizontal size={short ? 10 : 12} strokeWidth={2.25} />
      </span>
      <input
        inputMode="decimal"
        aria-label={t(label)}
        value={draft ?? String(shown)}
        onFocus={(event) => {
          setDraft(String(shown));
          event.currentTarget.select();
        }}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={commitDraft}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            commitDraft();
            event.currentTarget.blur();
          } else if (event.key === "Escape") {
            setDraft(null);
            event.currentTarget.blur();
          } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            const base = draft === null ? shown : evaluateNumber(draft, shown) ?? shown;
            const next = base + (event.key === "ArrowUp" ? 1 : -1) * displayedStep * (event.shiftKey ? 10 : 1);
            apply(next);
            setDraft(String(roundTo(clampTo(next, min === undefined ? undefined : min * scale, max === undefined ? undefined : max * scale), decimals)));
          }
        }}
        onWheel={(event) => {
          if (window.document.activeElement !== event.currentTarget) return;
          wheel();
          const base = draft === null ? shown : evaluateNumber(draft, shown) ?? shown;
          const next = base + (event.deltaY < 0 ? 1 : -1) * displayedStep * (event.shiftKey ? 10 : 1);
          apply(next);
          setDraft(String(roundTo(clampTo(next, min === undefined ? undefined : min * scale, max === undefined ? undefined : max * scale), decimals)));
        }}
      />
      {unit && <em>{unit}</em>}
    </div>
  );

  if (bare || short) return <div className="scrub">{box}</div>;
  return (
    <label className="scrub">
      <span className="scrub-label">{t(label)}</span>
      {box}
    </label>
  );
}

interface SliderProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  /** What the reset button returns to; without one there is no reset. */
  defaultValue?: number;
  scale?: number;
  decimals?: number;
  unit?: string;
}

/**
 * A slider with its value in a field beside it and, while the value differs
 * from the default, a button that takes it back. Double-clicking the slider
 * does the same.
 */
export function SliderField({ label, value, min, max, step, onChange, defaultValue, scale = 1, decimals = 0, unit }: SliderProps) {
  const changed = defaultValue !== undefined && Math.abs(value - defaultValue) > step / 1000;
  const defaultText = defaultValue === undefined ? "" : `${roundTo(defaultValue * scale, decimals)}${unit ?? ""}`;
  return (
    <div className="slider-row">
      <span className="slider-row-label">{t(label)}</span>
      <input
        type="range"
        aria-label={t(label)}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.currentTarget.value))}
        onDoubleClick={() => {
          if (defaultValue !== undefined) onChange(defaultValue);
        }}
      />
      <ScrubField label={label} value={value} onChange={onChange} min={min} max={max} step={step} scale={scale} decimals={decimals} unit={unit} bare />
      <button
        type="button"
        className="reset-button"
        data-visible={changed}
        tabIndex={changed ? 0 : -1}
        aria-label={`${t("Reset to")} ${defaultText}`}
        title={`${t("Reset to")} ${defaultText}`}
        onClick={() => {
          if (defaultValue !== undefined) onChange(defaultValue);
        }}
      >
        <UndoDot size={14} />
      </button>
    </div>
  );
}

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  title?: string;
}

/** A handful of choices shown at once, where a drop-down hid them behind a click. */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: SegmentOption<T>[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="segmented" role="radiogroup" aria-label={t(label)}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          title={option.title ? t(option.title) : undefined}
          onClick={() => {
            if (option.value !== value) onChange(option.value);
          }}
        >
          {option.icon}
          {option.label && <span>{t(option.label)}</span>}
        </button>
      ))}
    </div>
  );
}

/**
 * A titled group. A collapsible one remembers whether it was open, so the
 * panel looks the same on the next layer and after a restart.
 */
export function Section({
  id,
  title,
  summary,
  collapsible = false,
  defaultOpen = true,
  children,
}: {
  id: string;
  title: string;
  summary?: string;
  collapsible?: boolean;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const key = `aio.section.${id}`;
  const [open, setOpen] = useState(() => {
    if (!collapsible) return true;
    const stored = window.localStorage.getItem(key);
    return stored === null ? defaultOpen : stored === "open";
  });
  if (!collapsible) {
    return (
      <div className="properties-group">
        <span className="group-title">{t(title)}</span>
        {children}
      </div>
    );
  }
  return (
    <div className="properties-group" data-open={open}>
      <button
        type="button"
        className="section-toggle"
        aria-expanded={open}
        onClick={() => {
          window.localStorage.setItem(key, open ? "closed" : "open");
          setOpen(!open);
        }}
      >
        <ChevronDown size={14} className="section-chevron" />
        <span className="group-title">{t(title)}</span>
        {!open && summary && <span className="section-summary">{summary}</span>}
      </button>
      {open && children}
    </div>
  );
}

// ---------------------------------------------------------------- colour

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** Reads #rgb, #rrggbb and #rrggbbaa; anything else is white. */
export function parseColor(value: string): Rgba {
  const hex = value.trim().replace(/^#/, "");
  const full = hex.length === 3 || hex.length === 4 ? [...hex].map((c) => c + c).join("") : hex;
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(full)) return { r: 255, g: 255, b: 255, a: 1 };
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
    a: full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1,
  };
}

/** #rrggbb when opaque, so documents without transparency keep their old form. */
export function formatColor({ r, g, b, a }: Rgba): string {
  const two = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, "0");
  return `#${two(r)}${two(g)}${two(b)}${a < 0.998 ? two(a * 255) : ""}`;
}

function toHsv({ r, g, b }: Rgba) {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r / 255) h = ((g - b) / 255 / d) % 6;
    else if (max === g / 255) h = (b - r) / 255 / d + 2;
    else h = (r - g) / 255 / d + 4;
    h = (h * 60 + 360) % 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

function fromHsv(h: number, s: number, v: number) {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return 255 * v * (1 - s * Math.max(0, Math.min(k, 4 - k, 1)));
  };
  return { r: f(5), g: f(3), b: f(1) };
}

const RECENT_KEY = "aio.recentColors";

function readRecent(): string[] {
  try {
    const stored = JSON.parse(window.localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((item) => typeof item === "string").slice(0, 8) : [];
  } catch {
    return [];
  }
}

function rememberRecent(color: string) {
  const next = [color, ...readRecent().filter((item) => item.toLowerCase() !== color.toLowerCase())].slice(0, 8);
  window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
}

const WHEEL = 132;

/** Hue around the circle, saturation out from the centre, at one brightness. */
function ColorWheel({ hsv, onPick }: { hsv: { h: number; s: number; v: number }; onPick: (h: number, s: number) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const dragging = useRef(false);
  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    const ratio = window.devicePixelRatio || 1;
    const size = Math.round(WHEEL * ratio);
    canvas.current!.width = size;
    canvas.current!.height = size;
    const image = ctx.createImageData(size, size);
    const radius = size / 2;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = x - radius + 0.5;
        const dy = y - radius + 0.5;
        const distance = Math.hypot(dx, dy) / radius;
        if (distance > 1) continue;
        const hue = (Math.atan2(dy, dx) * 180) / Math.PI + 360;
        const { r, g, b } = fromHsv(hue % 360, distance, hsv.v);
        const offset = (y * size + x) * 4;
        image.data[offset] = r;
        image.data[offset + 1] = g;
        image.data[offset + 2] = b;
        // Feather the rim over about one pixel.
        image.data[offset + 3] = Math.round(255 * Math.min(1, (1 - distance) * radius));
      }
    }
    ctx.putImageData(image, 0, 0);
  }, [hsv.v]);

  const pick = (event: React.PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const dx = event.clientX - box.left - box.width / 2;
    const dy = event.clientY - box.top - box.height / 2;
    const s = Math.min(1, Math.hypot(dx, dy) / (box.width / 2));
    const h = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
    onPick(h, s);
  };
  const angle = (hsv.h * Math.PI) / 180;
  return (
    <div
      className="color-wheel"
      style={{ width: WHEEL, height: WHEEL }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        dragging.current = true;
        pick(event);
      }}
      onPointerMove={(event) => {
        if (dragging.current) pick(event);
      }}
      onPointerUp={() => {
        dragging.current = false;
      }}
    >
      <canvas ref={canvas} style={{ width: WHEEL, height: WHEEL }} />
      <span
        className="color-wheel-marker"
        style={{
          left: WHEEL / 2 + Math.cos(angle) * hsv.s * (WHEEL / 2),
          top: WHEEL / 2 + Math.sin(angle) * hsv.s * (WHEEL / 2),
        }}
      />
    </div>
  );
}

/**
 * A colour: a swatch and its hex code in the row, and, folded under them, a
 * wheel with brightness, R, G, B and alpha sliders and the colours of the theme
 * and the ones used last.
 */
export function ColorField({
  label,
  value,
  onChange,
  palette = [],
  alpha = true,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** Colours already in the theme, offered first. */
  palette?: string[];
  alpha?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  const rgba = parseColor(value);
  // Hue and saturation are kept apart from the colour: at black or grey they
  // cannot be read back from it, and the wheel would jump to red.
  const [hsv, setHsv] = useState(() => toHsv(rgba));
  const lastEmitted = useRef(value);
  useEffect(() => {
    if (value.toLowerCase() !== lastEmitted.current.toLowerCase()) {
      lastEmitted.current = value;
      setHsv(toHsv(parseColor(value)));
    }
  }, [value]);
  const openedWith = useRef(value);

  const emit = (next: Rgba) => {
    const text = formatColor(alpha ? next : { ...next, a: 1 });
    lastEmitted.current = text;
    if (text.toLowerCase() !== value.toLowerCase()) onChange(text);
  };
  const setFromHsv = (h: number, s: number, v: number) => {
    setHsv({ h, s, v });
    emit({ ...fromHsv(h, s, v), a: rgba.a });
  };
  const setChannel = (channel: keyof Rgba, amount: number) => {
    const next = { ...rgba, [channel]: amount };
    if (channel !== "a") setHsv(toHsv(next));
    emit(next);
  };
  const close = () => {
    if (value.toLowerCase() !== openedWith.current.toLowerCase()) rememberRecent(value);
    setOpen(false);
  };

  const swatches = useMemo(() => {
    const seen = new Set<string>();
    const out: { color: string; recent: boolean }[] = [];
    for (const color of palette) {
      const key = color.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ color, recent: false });
      }
    }
    if (open) {
      for (const color of readRecent()) {
        const key = color.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          out.push({ color, recent: true });
        }
      }
    }
    return out.slice(0, 16);
  }, [palette, open]);

  const hexShown = formatColor(alpha ? rgba : { ...rgba, a: 1 }).slice(1);

  return (
    <div className="color-field">
      <div className="color-row">
        <span className="color-row-label">{t(label)}</span>
        <button
          type="button"
          className="color-swatch"
          aria-label={`${t(label)}: ${t("open the colour picker")}`}
          aria-expanded={open}
          title={t("Open the colour picker")}
          onClick={() => {
            if (open) close();
            else {
              openedWith.current = value;
              setOpen(true);
            }
          }}
        >
          <span style={{ background: value }} />
        </button>
        <div className="scrub-box color-hex">
          <span className="color-hex-hash">#</span>
          <input
            aria-label={`${t(label)} HEX`}
            spellCheck={false}
            maxLength={9}
            value={hexDraft ?? hexShown}
            onFocus={(event) => {
              setHexDraft(hexShown);
              event.currentTarget.select();
            }}
            onChange={(event) => setHexDraft(event.currentTarget.value)}
            onBlur={() => {
              const text = (hexDraft ?? "").replace(/^#/, "");
              setHexDraft(null);
              if (/^([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(text)) {
                const next = parseColor(text);
                setHsv(toHsv(next));
                emit(next);
                rememberRecent(formatColor(next));
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") {
                setHexDraft(null);
                event.currentTarget.blur();
              }
            }}
          />
        </div>
      </div>
      {open && (
        <div className="color-popover">
          <div className="color-popover-top">
            <ColorWheel hsv={hsv} onPick={(h, s) => setFromHsv(h, s, hsv.v)} />
            <div className="color-popover-side">
              <SliderField
                label="Brightness"
                value={roundTo(hsv.v * 100, 0)}
                min={0}
                max={100}
                step={1}
                unit="%"
                onChange={(v) => setFromHsv(hsv.h, hsv.s, v / 100)}
              />
              <span className="color-preview">
                <span style={{ background: openedWith.current }} title={t("Before")} />
                <span style={{ background: value }} title={t("Now")} />
              </span>
            </div>
          </div>
          <div className="color-channels">
            {(["r", "g", "b"] as const).map((channel) => (
              <SliderField
                key={channel}
                label={channel.toUpperCase()}
                value={Math.round(rgba[channel])}
                min={0}
                max={255}
                step={1}
                onChange={(amount) => setChannel(channel, amount)}
              />
            ))}
            {alpha && (
              <SliderField
                label="A"
                value={rgba.a}
                min={0}
                max={1}
                step={0.01}
                scale={100}
                unit="%"
                defaultValue={1}
                onChange={(amount) => setChannel("a", amount)}
              />
            )}
          </div>
          {swatches.length > 0 && (
            <div className="color-swatches">
              {swatches.map(({ color, recent }) => (
                <button
                  key={color}
                  type="button"
                  className="color-swatch color-swatch-small"
                  title={`${color}${recent ? ` · ${t("recent")}` : ` · ${t("in this theme")}`}`}
                  aria-label={color}
                  onClick={() => {
                    const next = parseColor(color);
                    setHsv(toHsv(next));
                    emit(next);
                  }}
                >
                  <span style={{ background: color }} />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
