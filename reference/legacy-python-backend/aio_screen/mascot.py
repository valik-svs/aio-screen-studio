"""Procedural mascot — a small robot with context-driven poses.

Poses: idle, glasses, gun (neon shooter), coding, music, happy, alert.
No external art assets required; everything is drawn with PIL shapes.
"""
from PIL import Image, ImageDraw

from .render import hex_color, draw_ellipse, draw_rect, draw_line

_W, _H = 240, 240  # internal canvas

PALETTES = {
    "default": {"body": "#3b82f6", "head": "#2563eb", "eye": "#ffffff", "accent": "#00e5ff",
                "arm": "#1e40af", "outline": "#0b1a3a"},
    "neon": {"body": "#111827", "head": "#1f2937", "eye": "#22d3ee", "accent": "#ff2d78",
             "arm": "#111827", "outline": "#22d3ee"},
    "warm": {"body": "#f97316", "head": "#ea580c", "eye": "#ffffff", "accent": "#fde047",
             "arm": "#9a3412", "outline": "#431407"},
}


def _pal(palette):
    if isinstance(palette, dict):
        return {**PALETTES["default"], **palette}
    return PALETTES.get(palette, PALETTES["default"])


def _base(pose, p):
    """Draw head + body + limbs common to every pose."""
    img = Image.new("RGBA", (_W, _H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # antenna
    draw_line(img, [(120, 58), (120, 34)], color=p["accent"], width=4)
    draw_ellipse(img, (114, 22, 126, 34), color=p["accent"])
    # head
    draw_rect(img, (72, 52, 168, 148), color=p["head"], radius=22)
    draw_rect(img, (72, 52, 168, 148), color=p["outline"], width=3, radius=22)
    # eyes (overridden per pose)
    draw_ellipse(img, (96, 92, 118, 114), color=p["eye"])
    draw_ellipse(img, (122, 92, 144, 114), color=p["eye"])
    # body
    draw_rect(img, (84, 156, 156, 224), color=p["body"], radius=18)
    draw_rect(img, (84, 156, 156, 224), color=p["outline"], width=3, radius=18)
    # chest light
    draw_ellipse(img, (112, 172, 128, 188), color=p["accent"])
    # arms
    draw_rect(img, (52, 160, 84, 206), color=p["arm"], radius=12)
    draw_rect(img, (156, 160, 188, 206), color=p["arm"], radius=12)
    # legs
    draw_rect(img, (96, 224, 124, 240), color=p["arm"])
    draw_rect(img, (132, 224, 160, 240), color=p["arm"])
    return img, d


def _draw_eyes(img, p, style="dot"):
    if style == "happy":
        draw_rect(img, (96, 96, 118, 102), color=p["eye"], radius=3)
        draw_rect(img, (122, 96, 144, 102), color=p["eye"], radius=3)
    elif style == "angry":
        draw_line(img, [(92, 104), (120, 100)], color=p["eye"], width=5)
        draw_line(img, [(148, 104), (120, 100)], color=p["eye"], width=5)
    elif style == "wide":
        draw_ellipse(img, (94, 88, 120, 118), color=p["eye"])
        draw_ellipse(img, (120, 88, 146, 118), color=p["eye"])
        draw_ellipse(img, (104, 96, 112, 104), color=p["outline"])
        draw_ellipse(img, (128, 96, 136, 104), color=p["outline"])
    else:  # dot
        draw_ellipse(img, (98, 92, 116, 110), color=p["eye"])
        draw_ellipse(img, (124, 92, 142, 110), color=p["eye"])


def _glasses(img, p):
    """Neon sunglasses across both eyes."""
    draw_rect(img, (88, 92, 152, 112), color=p["accent"], radius=6)
    draw_line(img, [(88, 100), (80, 98)], color=p["accent"], width=4)
    draw_line(img, [(152, 100), (160, 98)], color=p["accent"], width=4)


def _gun(img, p, side="right"):
    """A little blaster in one hand."""
    if side == "right":
        x = 156
        draw_rect(img, (x, 196, x + 46, 208), color=p["outline"], radius=4)
        draw_rect(img, (x + 40, 190, x + 48, 214), color=p["outline"], radius=3)
        draw_ellipse(img, (x + 44, 196, x + 56, 208), color=p["accent"])
    else:
        x = 84
        draw_rect(img, (x - 46, 196, x, 208), color=p["outline"], radius=4)
        draw_rect(img, (x - 48, 190, x - 40, 214), color=p["outline"], radius=3)
        draw_ellipse(img, (x - 56, 196, x - 44, 208), color=p["accent"])


def _headphones(img, p):
    draw_rect(img, (62, 74, 178, 84), color=p["outline"], radius=6)
    draw_ellipse(img, (58, 78, 76, 96), color=p["accent"])
    draw_ellipse(img, (164, 78, 182, 96), color=p["accent"])


def _laptop(img, p):
    """A laptop the mascot 'works on' in coding pose."""
    d = ImageDraw.Draw(img)
    # screen
    d.polygon([(96, 196), (156, 196), (168, 224), (84, 224)], fill=p["accent"])
    draw_rect(img, (100, 200, 152, 220), color=p["head"], radius=3)
    # keyboard base
    draw_rect(img, (78, 224, 178, 232), color=p["outline"], radius=3)


def render(pose="idle", scale=1.0, palette=None) -> Image.Image:
    p = _pal(palette)
    img, d = _base(pose, p)

    eye_style = "dot"
    if pose == "happy":
        eye_style = "happy"
    elif pose == "alert":
        eye_style = "wide"
    elif pose == "angry":
        eye_style = "angry"

    # wipe default eyes, redraw with chosen style
    draw_rect(img, (94, 88, 146, 116), color=p["head"], radius=8)
    _draw_eyes(img, p, eye_style)

    if pose in ("glasses", "coding"):
        _glasses(img, p)
    if pose == "gun":
        _gun(img, p)
    if pose == "music":
        _headphones(img, p)
    if pose == "coding":
        _laptop(img, p)

    if scale != 1.0:
        img = img.resize((round(_W * scale), round(_H * scale)), Image.LANCZOS)
    return img
