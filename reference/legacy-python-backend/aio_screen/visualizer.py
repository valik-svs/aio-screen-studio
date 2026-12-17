"""Audio-reactive visualizers. Each takes a list of levels in [0, 1] and draws."""
import math

from PIL import Image, ImageDraw

from .render import hex_color, draw_rect, draw_line


def _bands(levels, n):
    """Resample `levels` to `n` bands via nearest interpolation."""
    if not levels:
        return [0.0] * n
    out = []
    for i in range(n):
        j = int(i * len(levels) / n)
        out.append(float(levels[min(j, len(levels) - 1)]))
    return out


def spectrum(img, levels, area=None, color="#00e5ff", mirror=False):
    """Vertical spectrum bars."""
    d = area or (0, 0, img.width, img.height)
    x0, y0, x1, y1 = d
    n = 24
    bands = _bands(levels, n if not mirror else n // 2)
    step = (x1 - x0) / n
    for i, v in enumerate(bands):
        h = max(2, (y1 - y0) * v)
        bx = x0 + i * step
        bw = max(1, step - 2)
        if mirror:
            draw_rect(img, (bx, y1 - h, bx + bw, y1), color=color, radius=2)
            draw_rect(img, (x1 - (bx - x0) - bw, y1 - h, x1 - (bx - x0), y1), color=color, radius=2)
        else:
            draw_rect(img, (bx, y1 - h, bx + bw, y1), color=color, radius=2)


def radial(img, center, levels, radius, color="#22d3ee", bg="#111827", thickness=10):
    """Radial spectrum around `center`."""
    n = 32
    bands = _bands(levels, n)
    cx, cy = center
    r_in = radius - thickness
    step = 360.0 / n
    for i, v in enumerate(bands):
        a0 = math.radians(i * step)
        a1 = math.radians((i + 1) * step)
        r0, r1 = r_in, r_in + (radius - r_in) * v
        pts = [(cx + r0 * math.cos(a0), cy + r0 * math.sin(a0)),
               (cx + r1 * math.cos(a0), cy + r1 * math.sin(a0)),
               (cx + r1 * math.cos(a1), cy + r1 * math.sin(a1)),
               (cx + r0 * math.cos(a1), cy + r0 * math.sin(a1))]
        ImageDraw.Draw(img).polygon(pts, fill=hex_color(color))


def waveform(img, levels, area=None, color="#00e5ff", width=3):
    """Scrolling-style waveform line."""
    x0, y0, x1, y1 = area or (0, 0, img.width, img.height)
    mid = (y0 + y1) / 2
    n = len(levels)
    if n < 2:
        return
    pts = []
    for i in range(n):
        x = x0 + (x1 - x0) * i / (n - 1)
        y = mid + (levels[i] - 0.5) * (y1 - y0)
        pts.append((x, y))
    draw_line(img, pts, color=color, width=width)


def pulsing_ring(img, center, levels, radius, color="#ff2d78", bg="#1c1c1c", thickness=8):
    """A ring that pulses with overall level (for music 'beat' mode)."""
    level = max(levels) if levels else 0.0
    r = radius + level * radius * 0.35
    cx, cy = center
    d = ImageDraw.Draw(img)
    d.ellipse((cx - radius, cy - radius, cx + radius, cy + radius),
              outline=hex_color(bg), width=thickness)
    d.ellipse((cx - r, cy - r, cx + r, cy + r), outline=hex_color(color), width=thickness)
