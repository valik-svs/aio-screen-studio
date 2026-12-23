import { LCD_CANVAS_SIZE, type ThemeLayer } from "../themeDocument";
import { readTextEffects } from "../textEffects";
import { calendarNames, resolveDynamicText } from "../textVariables";

/** The widest reading each variable can show, so the box does not have to grow while the theme runs. */
const WIDEST: Record<string, string> = {
  CPU: "100",
  GPU: "100",
  CPU_TEMP: "100",
  GPU_TEMP: "100",
  CPU_FREQ: "8888",
  GPU_FREQ: "8888",
  GPU_POWER: "888",
};

/** The renderer's own padding inside a text layer. */
const PADDING = 6;
/** The daemon measures the same font a hair differently; without this a line could wrap there. */
const SLACK = 4;

let measure: CanvasRenderingContext2D | null = null;

function textBox(content: Record<string, unknown>): { width: number; height: number } {
  measure ??= document.createElement("canvas").getContext("2d")!;
  const ctx = measure;
  const fontSize = typeof content.fontSize === "number" ? content.fontSize : 22;
  const family = typeof content.fontFamily === "string" ? content.fontFamily : "Segoe UI, sans-serif";
  ctx.font = `${content.italic ? "italic " : ""}${content.bold ? "bold " : ""}${fontSize}px ${family}`;

  const width = (text: string) => ctx.measureText(text).width;
  const longest = (names: string[]) => names.reduce((best, name) => (width(name) > width(best) ? name : best), "");
  const names = calendarNames();
  const sample = String(content.text ?? "").replace(/\{([A-Z_]+)\}/gi, (token, key: string) => {
    const name = key.toUpperCase();
    if (name === "DAY") return longest(names.days);
    if (name === "MONTH") return longest(names.months);
    return WIDEST[name] ?? token;
  });
  // Eight is among the widest digits: a clock keeps its box from 1:11 to 18:58.
  const text = resolveDynamicText(sample).replace(/\d/g, "8");

  const fx = readTextEffects(content);
  const margin = Math.max(
    (fx.stroke.enabled ? fx.stroke.width : 0) + (fx.background.enabled ? fx.background.padding : 0),
    fx.shadow.enabled ? fx.shadow.blur + Math.max(Math.abs(fx.shadow.offsetX), Math.abs(fx.shadow.offsetY)) : 0,
  );

  // Lines are broken where the renderer breaks them in a box as wide as the screen.
  const available = LCD_CANVAS_SIZE - PADDING * 2;
  let widest = 0;
  let lines = 0;
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      const longer = line ? `${line} ${word}` : word;
      if (line && width(longer) > available) {
        lines += 1;
        widest = Math.max(widest, width(line));
        line = word;
      } else {
        line = longer;
      }
    }
    lines += 1;
    widest = Math.max(widest, width(line));
  }

  return {
    width: Math.round(Math.max(fontSize, Math.min(LCD_CANVAS_SIZE, widest + PADDING * 2 + SLACK + margin * 2))),
    height: Math.round(lines * fontSize * 1.25 + PADDING * 2 + margin * 2),
  };
}

/**
 * Shrinks or grows a text layer's box to its text. The edge the text is aligned
 * to stays put, so a longer word grows away from it.
 */
export function fitToText(layer: ThemeLayer): ThemeLayer {
  const { width, height } = textBox(layer.content);
  const { transform } = layer;
  const align = layer.content.align ?? "center";
  const anchor = align === "left" ? 0 : align === "right" ? 1 : 0.5;
  return {
    ...layer,
    transform: {
      ...transform,
      width,
      height,
      x: Math.round(transform.x + (transform.width - width) * anchor),
      y: Math.round(transform.y + (transform.height - height) / 2),
    },
  };
}
