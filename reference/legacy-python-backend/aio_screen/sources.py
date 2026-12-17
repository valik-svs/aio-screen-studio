"""Content sources — produce either one static image or a stream of frames."""
from datetime import datetime

from PIL import Image

from . import ffmpeg, render


class Source:
    fps = 10
    is_dynamic = False

    def image(self) -> Image.Image:
        """Single static frame (used when is_dynamic is False)."""
        raise NotImplementedError

    def frames(self):
        """Generator of PIL frames (used when is_dynamic is True)."""
        raise NotImplementedError


class PILSource(Source):
    """A ready-made PIL image shown as a static frame."""

    def __init__(self, img, fps=10):
        self._img = img
        self.fps = fps

    def image(self):
        return self._img


class ImageSource(Source):
    def __init__(self, path, fps=10):
        self.path = path
        self.fps = fps

    def image(self):
        return render.load_image(self.path)


class TextSource(Source):
    def __init__(self, text, size=48, color="#ffffff", bg="#000000", fps=10):
        self.text = text
        self.size = size
        self.color = color
        self.bg = bg
        self.fps = fps

    def image(self):
        img = render.new_canvas(color=render.hex_color(self.bg))
        render.draw_text(img, self.text, (160, 160), size=self.size, color=self.color)
        return img


class MascotSource(Source):
    def __init__(self, pose="idle", scale=1.0, palette=None, bg="#000000", fps=10):
        self.pose = pose
        self.scale = scale
        self.palette = palette
        self.bg = bg
        self.fps = fps

    def image(self):
        from . import mascot
        img = render.new_canvas(color=render.hex_color(self.bg))
        m = mascot.render(self.pose, scale=self.scale, palette=self.palette)
        img.alpha_composite(m, (160 - m.width // 2, 160 - m.height // 2))
        return img


class VideoSource(Source):
    is_dynamic = True

    def __init__(self, path, fps=12, loop=True):
        self.path = path
        self.fps = fps
        self.loop = loop

    def frames(self):
        yield from ffmpeg.iter_video_frames(self.path, fps=self.fps, loop=self.loop)


class ClockSource(Source):
    is_dynamic = True

    def __init__(self, fps=1, accent="#00e5ff", date_fmt="%A, %d %b"):
        self.fps = fps
        self.accent = accent
        self.date_fmt = date_fmt

    def frames(self):
        while True:
            now = datetime.now()
            img = render.new_canvas()
            render.draw_text(img, now.strftime("%H:%M"), (160, 150), size=76, color="#ffffff")
            render.draw_text(img, now.strftime(self.date_fmt), (160, 215),
                             size=22, color=self.accent)
            render.draw_text(img, now.strftime("%S"), (160, 262), size=20, color="#888888")
            yield img


class CallbackSource(Source):
    """Dynamic source driven by a user callable: fn() -> PIL image each tick."""
    is_dynamic = True

    def __init__(self, fn, fps=10):
        self.fn = fn
        self.fps = fps

    def frames(self):
        while True:
            yield self.fn()


class SceneSource(Source):
    """Dynamic scene: re-renders `spec` each tick, substituting `variables`."""
    is_dynamic = True

    def __init__(self, spec, fps=10, variables=None, renderer=None):
        self.spec = spec
        self.fps = fps
        self.variables = variables or {}
        self.renderer = renderer or render.render_scene

    def frames(self):
        while True:
            yield self.renderer(self.spec, self.variables)
