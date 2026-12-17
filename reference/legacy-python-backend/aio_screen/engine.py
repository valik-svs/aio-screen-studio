"""Streaming engine: owns the device and pumps frames at the right rate."""
import threading
import time

from . import ffmpeg
from .device import Device


class Engine:
    """Turns a Source into a live stream on the screen.

    `show()` is non-blocking (streams on a background thread); use `wait()`
    to block and `stop()` to halt. Exactly one stream runs at a time.
    """

    def __init__(self, device=None):
        self.device = device or Device()
        self._stop = threading.Event()
        self._thread = None

    # -- lifecycle ----------------------------------------------------------

    def open(self, brightness=255):
        if not self.device.is_open:
            self.device.open()
        self.device.init(brightness)

    def close(self):
        self.stop()
        self.device.close()

    def set_brightness(self, value: int):
        self.device.set_brightness(value)

    # -- streaming ----------------------------------------------------------

    def show(self, source, fps=None, duration=0, brightness=None):
        """Start streaming `source`. duration=0 means run until stop()."""
        self.stop()
        self.open(brightness if brightness is not None else 255)
        if brightness is not None:
            self.set_brightness(brightness)
        fps = fps or getattr(source, "fps", 10) or 10
        self._stop.clear()
        if source.is_dynamic:
            target = lambda: self._run_dynamic(source, fps, duration)
        else:
            target = lambda: self._run_static(source.image(), fps, duration)
        self._thread = threading.Thread(target=target, daemon=True)
        self._thread.start()
        return self

    def wait(self):
        if self._thread is not None:
            self._thread.join()

    def stop(self):
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    # -- internals ----------------------------------------------------------

    def _run_static(self, img, fps, duration):
        keyframe = ffmpeg.encode_pil_to_keyframe(img)
        period = 1.0 / fps
        start = time.time()
        while not self._stop.is_set():
            if duration and time.time() - start >= duration:
                break
            self.device.send_frame(keyframe)
            self._stop.wait(period)

    def _run_dynamic(self, source, fps, duration):
        period = 1.0 / fps
        start = time.time()
        nxt = start
        last_kf = None
        for img in source.frames():
            if self._stop.is_set():
                break
            if duration and time.time() - start >= duration:
                break
            last_kf = ffmpeg.encode_pil_to_keyframe(img)
            self.device.send_frame(last_kf)
            nxt += period
            d = nxt - time.time()
            if d > 0:
                self._stop.wait(d)
        # source exhausted (finite video): hold the last frame so the screen
        # does not blank, until stop()/duration.
        while not self._stop.is_set():
            if duration and time.time() - start >= duration:
                break
            if last_kf is not None:
                self.device.send_frame(last_kf)
            self._stop.wait(period)
