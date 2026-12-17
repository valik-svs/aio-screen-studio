"""PIL rendering primitives: canvas, text, shapes, gauges, masks, scene compositor."""
import os
from PIL import Image, ImageDraw, ImageFont

DEFAULT_SIZE = (320, 320)

_FONT_PATHS = [
    r"C:\Windows\Fonts\segoeui.ttf",
    r"C:\Windows\Fonts\seguisb.ttf",
    r"C:\Windows\Fonts\segoeuib.ttf",
    r"C:\Windows\Fonts\arialbd.ttf",
    r"C:\Windows\Fonts\arial.ttf",
    r"C:\Windows\Fonts\consolab.ttf",
    r"C:\Windows\Fonts\consola.ttf",
]
_font_cache = {}


def load_font(size: int) -> ImageFont.FreeTypeFont:
    size = max(1, int(size))
    if size in _font_cache:
        return _font_cache[size]
    for path in _FONT_PATHS:
        if os.path.exists(path):
            try:
                f = ImageFont.truetype(path, size)
                _font_cache[size] = f
                return f
            except Exception:
                continue
    f = ImageFont.load_default()
    _font_cache[size] = f
    return f


def hex_color(value, default=(255, 255, 255, 255)):
    if isinstance(value, (tuple, list)):
        return tuple(value)
    s = str(value).lstrip("#")
    try:
        if len(s) == 6:
            return int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16), 255
        if len(s) == 8:
            return int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16), int(s[6:8], 16)
    except ValueError:
        pass
    return default


def new_canvas(size=DEFAULT_SIZE, color=(0, 0, 0, 255)) -> Image.Image:
    return Image.new("RGBA", size, color)


def draw_text(img, text, xy, size=24, color="#ffffff", anchor="mm",
              stroke_width=0, stroke_fill="#000000", align="center"):
    ImageDraw.Draw(img).text(
        xy, str(text), font=load_font(size), fill=hex_color(color), anchor=anchor,
        stroke_width=stroke_width, stroke_fill=hex_color(stroke_fill), align=align)


def draw_rect(img, xy, color="#ffffff", width=0, radius=0):
    d = ImageDraw.Draw(img)
    if radius:
        d.rounded_rectangle(xy, radius=radius, fill=hex_color(color) if width == 0 else None,
                            outline=None if width == 0 else hex_color(color), width=width)
    else:
        d.rectangle(xy, fill=hex_color(color) if width == 0 else None,
                    outline=None if width == 0 else hex_color(color), width=width)


def draw_ellipse(img, xy, color="#ffffff", width=0):
    d = ImageDraw.Draw(img)
    d.ellipse(xy, fill=hex_color(color) if width == 0 else None,
              outline=None if width == 0 else hex_color(color), width=width)


def draw_line(img, xy, color="#ffffff", width=2):
    ImageDraw.Draw(img).line(xy, fill=hex_color(color), width=width)


def _draw_arc(d, box, start, end, color, width):
    d.arc(box, start, end, fill=color, width=width)


def draw_gauge(img, center, radius, value, vmax=100, color="#00ff88", bg="#1c1c1c",
               thickness=14, start_angle=-210, end_angle=30, label=None,
               value_text=None, text_color="#ffffff", label_size=20, value_size=34):
    """Circular gauge. Angles in degrees, 0 = 3 o'clock, clockwise positive."""
    d = ImageDraw.Draw(img)
    cx, cy = center
    box = (cx - radius, cy - radius, cx + radius, cy + radius)
    _draw_arc(d, box, start_angle, end_angle, hex_color(bg), thickness)
    frac = max(0.0, min(1.0, value / vmax if vmax else 0.0))
    if frac > 0:
        _draw_arc(d, box, start_angle, start_angle + frac * (end_angle - start_angle),
                  hex_color(color), thickness)
    if value_text is None:
        value_text = str(int(value))
    draw_text(img, value_text, (cx, cy - 2), size=value_size, color=text_color, anchor="mm")
    if label is not None:
        draw_text(img, label, (cx, cy + radius * 0.55), size=label_size,
                  color=hex_color(color), anchor="mm")


def draw_bar(img, xy, value, vmax=100, color="#00ff88", bg="#1c1c1c", height=14,
             radius=7, label=None, text_color="#ffffff", text_size=14):
    """Horizontal progress bar."""
    x0, y0, x1, y1 = xy
    draw_rect(img, (x0, y0, x1, y1), color=bg, radius=radius)
    frac = max(0.0, min(1.0, value / vmax if vmax else 0.0))
    if frac > 0:
        draw_rect(img, (x0, y0, x0 + (x1 - x0) * frac, y1), color=color, radius=radius)
    if label is not None:
        draw_text(img, label, (x0, y0 - height * 0.6), size=text_size, color=text_color, anchor="lm")


def load_image(path, size=DEFAULT_SIZE, mode="cover", bg=(0, 0, 0, 255)) -> Image.Image:
    """Load an image, resized to `size` (cover crops, contain letterboxes)."""
    im = Image.open(path).convert("RGBA")
    w, h = size
    ratio = max(w / im.width, h / im.height) if mode == "cover" else min(w / im.width, h / im.height)
    im = im.resize((round(im.width * ratio), round(im.height * ratio)), Image.LANCZOS)
    canvas = new_canvas(size, bg)
    canvas.paste(im, ((w - im.width) // 2, (h - im.height) // 2), im)
    return canvas


def apply_mask(base: Image.Image, mask: Image.Image) -> Image.Image:
    """Composite `mask` (RGBA) over `base`; base shows through transparent holes."""
    return Image.alpha_composite(base.convert("RGBA"), mask.convert("RGBA"))


def _eval(text, variables):
    s = str(text)
    for k, v in (variables or {}).items():
        s = s.replace("{" + k + "}", str(v))
    return s


def render_scene(spec: dict, variables=None) -> Image.Image:
    """Render a scene spec (layered composition) into a 320x320 frame.

    spec = {
      "background": {"type": "color"|"image", "value"|"path": ...},
      "layers": [
        {"type": "image"|"mask", "path": ...},
        {"type": "text", "text": "...", "x","y","size","color","anchor"},
        {"type": "gauge", "x","y","radius","value","vmax","color","label"},
        {"type": "bar",   "x","y","w","h","value","vmax","color","label"},
        {"type": "rect"|"ellipse"|"line", ...},
        {"type": "mascot", "pose": "...", "x","y","scale"}
      ]
    }
    """
    from . import mascot  # late import to avoid circulars

    bg = spec.get("background", {"type": "color", "value": "#000000"})
    if bg.get("type") == "image":
        img = load_image(bg["path"], DEFAULT_SIZE)
    else:
        img = new_canvas(color=hex_color(bg.get("value", "#000000")))

    for layer in spec.get("layers", []):
        t = layer.get("type")
        if t in ("image", "mask"):
            overlay = load_image(layer["path"], DEFAULT_SIZE,
                                 mode=layer.get("mode", "cover"))
            img = apply_mask(img, overlay) if t == "mask" else Image.alpha_composite(img, overlay)
        elif t == "text":
            draw_text(img, _eval(layer.get("text", ""), variables),
                      (layer.get("x", 160), layer.get("y", 160)),
                      size=layer.get("size", 24), color=layer.get("color", "#ffffff"),
                      anchor=layer.get("anchor", "mm"),
                      stroke_width=layer.get("stroke", 0),
                      stroke_fill=layer.get("stroke_fill", "#000000"))
        elif t == "gauge":
            draw_gauge(img, (layer.get("x", 160), layer.get("y", 160)),
                       layer.get("radius", 80),
                       float(_eval(layer.get("value", 0), variables)),
                       vmax=layer.get("vmax", 100), color=layer.get("color", "#00ff88"),
                       thickness=layer.get("thickness", 14), label=layer.get("label"))
        elif t == "bar":
            x, y = layer.get("x", 20), layer.get("y", 20)
            draw_bar(img, (x, y, x + layer.get("w", 280), y + layer.get("h", 14)),
                     float(_eval(layer.get("value", 0), variables)),
                     vmax=layer.get("vmax", 100), color=layer.get("color", "#00ff88"),
                     height=layer.get("h", 14), label=layer.get("label"))
        elif t == "rect":
            draw_rect(img, (layer.get("x", 0), layer.get("y", 0),
                            layer.get("x", 0) + layer.get("w", 100),
                            layer.get("y", 0) + layer.get("h", 100)),
                      color=layer.get("color", "#ffffff"), width=layer.get("width", 0),
                      radius=layer.get("radius", 0))
        elif t == "ellipse":
            draw_ellipse(img, (layer.get("x", 0), layer.get("y", 0),
                               layer.get("x", 0) + layer.get("w", 100),
                               layer.get("y", 0) + layer.get("h", 100)),
                         color=layer.get("color", "#ffffff"), width=layer.get("width", 0))
        elif t == "line":
            draw_line(img, [(layer.get("x0", 0), layer.get("y0", 0)),
                            (layer.get("x1", 320), layer.get("y1", 320))],
                      color=layer.get("color", "#ffffff"), width=layer.get("width", 2))
        elif t == "mascot":
            m = mascot.render(layer.get("pose", "idle"), scale=layer.get("scale", 1.0),
                              palette=layer.get("palette"))
            x, y = layer.get("x", 160), layer.get("y", 160)
            img.alpha_composite(m, (int(x - m.width / 2), int(y - m.height / 2)))
    # Software display rotation: the device has NO hardware rotate command, so we
    # rotate the composed frame before it is H.264-encoded. spec["rotate"] = 0/90/180/270.
    rot = int(spec.get("rotate", 0) or 0) % 360
    if rot in (90, 180, 270):
        img = img.transpose({90: Image.ROTATE_90, 180: Image.ROTATE_180, 270: Image.ROTATE_270}[rot])
    return img
