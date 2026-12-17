import type { ThemeLayer } from "./themeDocument";

export interface LayerPosition { id: string; x: number; y: number }
export interface Bounds { left: number; top: number; right: number; bottom: number }

export function bounds(layer: ThemeLayer): Bounds {
  const t = layer.transform;
  const radians = t.rotation * Math.PI / 180;
  const width = Math.abs(t.width * Math.cos(radians)) + Math.abs(t.height * Math.sin(radians));
  const height = Math.abs(t.width * Math.sin(radians)) + Math.abs(t.height * Math.cos(radians));
  return { left: t.x + (t.width - width) / 2, top: t.y + (t.height - height) / 2,
    right: t.x + (t.width + width) / 2, bottom: t.y + (t.height + height) / 2 };
}

export function moveWithGuides(layers: ThemeLayer[], ids: string[], dx: number, dy: number, threshold: number) {
  const moving = layers.filter(layer => ids.includes(layer.id) && !layer.locked);
  if (!moving.length) return { positions: [] as LayerPosition[], guides: [] as { axis: 'x' | 'y'; value: number }[] };
  const boxes = moving.map(bounds);
  const left = Math.min(...boxes.map(b => b.left)), right = Math.max(...boxes.map(b => b.right));
  const top = Math.min(...boxes.map(b => b.top)), bottom = Math.max(...boxes.map(b => b.bottom));
  const xTargets = [0, 160, 320], yTargets = [0, 160, 320];
  for (const layer of layers.filter(layer => layer.visible && !ids.includes(layer.id))) {
    const b = bounds(layer);
    xTargets.push(b.left, (b.left + b.right) / 2, b.right);
    yTargets.push(b.top, (b.top + b.bottom) / 2, b.bottom);
  }
  const snap = (edges: number[], targets: number[], delta: number) => {
    let offset = threshold + 1, guide: number | undefined;
    for (const edge of edges) for (const target of targets) {
      const distance = target - edge - delta;
      if (Math.abs(distance) <= threshold && Math.abs(distance) < Math.abs(offset)) { offset = distance; guide = target; }
    }
    return { delta: delta + (guide === undefined ? 0 : offset), guide };
  };
  const x = snap([left, (left + right) / 2, right], xTargets, dx);
  const y = snap([top, (top + bottom) / 2, bottom], yTargets, dy);
  return {
    positions: moving.map(layer => ({ id: layer.id, x: Math.round((layer.transform.x + x.delta) * 100) / 100,
      y: Math.round((layer.transform.y + y.delta) * 100) / 100 })),
    guides: [...(x.guide === undefined ? [] : [{ axis: 'x' as const, value: x.guide }]),
      ...(y.guide === undefined ? [] : [{ axis: 'y' as const, value: y.guide }])],
  };
}
