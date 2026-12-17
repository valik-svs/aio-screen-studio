"""Preset layout scenes — each composes context signals + mascot + visuals.

Every render function takes a context dict (from collect()) and returns a
320x320 RGBA frame. The 'music' scene also takes an AudioSource for the
audio-reactive visualizer.
"""
from datetime import datetime

from . import audio as audio_mod
from . import context, mascot, render, sources, visualizer

SIZE = render.DEFAULT_SIZE


def collect() -> dict:
    """Gather current system context (cheap, called every tick)."""
    app = context.active_app()
    return {
        "app": app,
        "mode": context.classify_app(app),
        "media": context.now_playing(),
        "cpu": context.cpu_percent(),
        "mem": context.memory_percent(),
        "gpu": context.gpu(),
        "temp": context.cpu_temp(),
        "time": datetime.now(),
    }


def _fit_text(text, size, max_w=300):
    """Shrink font size until `text` fits within max_w pixels."""
    while size > 10:
        if render.load_font(size).getlength(text) <= max_w:
            return size
        size -= 2
    return size


def _truncate(text, n=24):
    text = str(text)
    return text if len(text) <= n else text[:n - 1] + "\u2026"


# --- scenes ----------------------------------------------------------------

def render_clock(ctx=None) -> "Image":
    now = (ctx or {}).get("time") or datetime.now()
    img = render.new_canvas()
    render.draw_text(img, now.strftime("%H:%M"), (160, 140), size=80, color="#ffffff")
    render.draw_text(img, now.strftime("%A"), (160, 200), size=24, color="#00e5ff")
    render.draw_text(img, now.strftime("%d %B %Y"), (160, 232), size=20, color="#bbbbbb")
    m = mascot.render("idle", scale=0.55)
    img.alpha_composite(m, (160 - m.width // 2, 246 - m.height // 2))
    return img


def render_music(ctx=None, audio_src=None, accent="#22d3ee") -> "Image":
    media = (ctx or {}).get("media") or {}
    img = render.new_canvas()
    # audio visualizer occupies the middle band
    levels = audio_src.levels() if audio_src else [0.0] * 24
    visualizer.spectrum(img, levels, area=(10, 40, 310, 200), color=accent, mirror=True)
    visualizer.pulsing_ring(img, (160, 150), levels, 46, color="#ff2d78", thickness=7)
    # now-playing text
    title = _truncate(media.get("title") or "No media detected", 26)
    artist = _truncate(media.get("artist") or "", 26)
    render.draw_text(img, title, (160, 236), size=_fit_text(title, 30), color="#ffffff")
    if artist:
        render.draw_text(img, artist, (160, 268), size=_fit_text(artist, 20), color="#9aa0a6")
    render.draw_text(img, "MUSIC", (10, 12), size=16, color=accent, anchor="lt")
    m = mascot.render("music", scale=0.5, palette="neon")
    img.alpha_composite(m, (160 - m.width // 2, 120 - m.height // 2))
    return img


def render_game(ctx=None, accent="#ff2d78") -> "Image":
    app = (ctx or {}).get("app") or {}
    img = render.new_canvas(color=(8, 8, 16, 255))
    # neon grid backdrop
    for i in range(0, 320, 40):
        render.draw_line(img, [(0, i), (320, i)], color="#1a1a2e", width=1)
        render.draw_line(img, [(i, 0), (i, 320)], color="#1a1a2e", width=1)
    render.draw_text(img, "GAME MODE", (160, 20), size=18, color=accent, anchor="mt")
    m = mascot.render("gun", scale=0.95, palette="neon")
    img.alpha_composite(m, (160 - m.width // 2, 150 - m.height // 2))
    title = _truncate(app.get("title") or app.get("name") or "Game", 30)
    render.draw_text(img, title, (160, 290), size=_fit_text(title, 22), color="#e8e8f0")
    return img


def render_coding(ctx=None, accent="#4ade80") -> "Image":
    app = (ctx or {}).get("app") or {}
    img = render.new_canvas(color=(13, 17, 23, 255))
    # fake editor gutter + code lines
    code = ["def main():", "    ctx = collect()", "    frame = render(ctx)",
            "    stream(frame)", "", "if __name__ == '__main__':", "    main()"]
    y = 30
    for i, line in enumerate(code):
        render.draw_text(img, str(i + 1), (24, y), size=15, color="#3a3f4b", anchor="lm")
        render.draw_text(img, line, (44, y), size=16, color="#c9d1d9", anchor="lm")
        y += 26
    render.draw_text(img, "CODING", (10, 8), size=14, color=accent, anchor="lt")
    m = mascot.render("coding", scale=0.6, palette="default")
    img.alpha_composite(m, (160 - m.width // 2, 200 - m.height // 2))
    editor = _truncate(app.get("name") or "editor", 18)
    render.draw_text(img, editor, (310, 290), size=18, color=accent, anchor="rm")
    return img


def render_sensors(ctx=None) -> "Image":
    ctx = ctx or {}
    gpu = ctx.get("gpu") or {}
    img = render.new_canvas()
    # CPU gauge (left), GPU (right), MEM bar (bottom)
    render.draw_gauge(img, (80, 90), 52, ctx.get("cpu", 0), label="CPU", color="#22d3ee")
    gpu_v = gpu.get("util", 0)
    render.draw_gauge(img, (240, 90), 52, gpu_v, label="GPU", color="#a78bfa")
    render.draw_bar(img, (30, 210, 290, 226), ctx.get("mem", 0), label="MEM",
                    color="#4ade80", text_size=14)
    if ctx.get("temp") is not None:
        render.draw_text(img, f"TEMP {ctx['temp']:.0f}\u00b0C", (160, 250),
                         size=20, color="#f59e0b")
    m = mascot.render("idle", scale=0.5, palette="warm")
    img.alpha_composite(m, (160 - m.width // 2, 268 - m.height // 2))
    return img


SCENES = {
    "clock": render_clock,
    "music": render_music,
    "game": render_game,
    "coding": render_coding,
    "sensors": render_sensors,
}


def scene_source(name, **kw) -> sources.CallbackSource:
    """Build a streaming source for a preset scene."""
    name = name.lower()
    if name not in SCENES:
        raise KeyError(f"unknown scene '{name}' (available: {', '.join(SCENES)})")

    fps = kw.pop("fps", None)
    if name == "music":
        audio_src = kw.pop("audio", None)
        audio_src = audio_src or audio_mod.create_audio(kw.pop("audio_kind", "auto"))
        fn = lambda: render_music(collect(), audio_src, **kw)
        return sources.CallbackSource(fn, fps=int(fps) if fps else 16)
    if name == "clock":
        return sources.CallbackSource(lambda: render_clock(collect()),
                                      fps=int(fps) if fps else 1)
    if name == "sensors":
        return sources.CallbackSource(lambda: render_sensors(collect()),
                                      fps=int(fps) if fps else 2)
    fn = SCENES[name]
    return sources.CallbackSource(lambda: fn(collect(), **kw), fps=int(fps) if fps else 10)
