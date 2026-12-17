"""Audio sources that feed the visualizers.

AudioSource yields `levels()` — a list of band magnitudes in [0, 1] — plus a
scalar `level()`. `SimulatedAudio` needs no hardware and is used for demos and
testing; `LoopbackAudio` captures real system audio (install `soundcard`).
"""
import math

import numpy as np


class AudioSource:
    bands = 24

    def levels(self) -> list:
        raise NotImplementedError

    def level(self) -> float:
        try:
            return float(max(self.levels()))
        except Exception:
            return 0.0

    def close(self):
        pass


class SimulatedAudio(AudioSource):
    """Synthetic beat-driven spectrum — realistic-looking, zero deps beyond numpy."""

    def __init__(self, bpm=120, sr=44100, chunk=2048, bands=24):
        self.bpm = bpm
        self.sr = sr
        self.chunk = chunk
        self.bands = bands
        self._t = 0.0
        self._rng = np.random.default_rng(1)

    def _samples(self):
        dt = self.chunk / self.sr
        t = np.linspace(self._t, self._t + dt, self.chunk, endpoint=False)
        self._t += dt
        beat = 0.5 + 0.5 * np.sin(2 * math.pi * (self.bpm / 60.0) * t)
        x = (np.sin(2 * math.pi * 110 * t) * 0.6
             + np.sin(2 * math.pi * 220 * t) * 0.4
             + np.sin(2 * math.pi * 440 * t) * 0.3
             + np.sin(2 * math.pi * 880 * t) * 0.2
             + np.sin(2 * math.pi * 1760 * t) * 0.1)
        x = x * (0.35 + 0.65 * beat) + 0.08 * self._rng.standard_normal(self.chunk)
        return x

    def levels(self):
        x = self._samples()
        X = np.abs(np.fft.rfft(x))
        freqs = np.fft.rfftfreq(len(x), 1.0 / self.sr)
        edges = np.geomspace(40, 8000, self.bands + 1)
        out = []
        for i in range(self.bands):
            m = (freqs >= edges[i]) & (freqs < edges[i + 1])
            v = float(X[m].mean()) if m.any() else 0.0
            out.append(v)
        mx = max(out) or 1.0
        return [min(1.0, (v / mx) ** 0.5) for v in out]


class LoopbackAudio(AudioSource):
    """Real system-audio capture via WASAPI loopback (requires `soundcard`)."""

    def __init__(self, bands=24, chunk=2048, sr=48000):
        try:
            import soundcard as sc
        except ImportError as e:
            raise RuntimeError(
                "LoopbackAudio needs the 'soundcard' package: "
                "uv pip install --python .venv/Scripts/python.exe soundcard") from e
        self._sc = sc
        self.bands = bands
        self.chunk = chunk
        self.sr = sr
        self._mic = sc.default_speaker().loopback_microphone() if hasattr(
            sc.default_speaker(), "loopback_microphone") else None
        if self._mic is None:
            mics = sc.all_microphones(include_loopback=True)
            if not mics:
                raise RuntimeError("no loopback device found")
            self._mic = mics[0]
        self._window = np.hanning(chunk)

    def levels(self):
        with self._mic.recorder(samplerate=self.sr, channels=1) as rec:
            data = rec.record(numframes=self.chunk)[:, 0]
        x = data * self._window
        X = np.abs(np.fft.rfft(x))
        freqs = np.fft.rfftfreq(len(x), 1.0 / self.sr)
        edges = np.geomspace(40, self.sr / 2, self.bands + 1)
        out = []
        for i in range(self.bands):
            m = (freqs >= edges[i]) & (freqs < edges[i + 1])
            v = float(X[m].mean()) if m.any() else 0.0
            out.append(v)
        mx = max(out) or 1.0
        return [min(1.0, (v / mx) ** 0.5) for v in out]


def create_audio(kind="auto", **kw) -> AudioSource:
    """Factory: 'auto' prefers real loopback, falls back to simulated."""
    if kind in ("auto", "loopback", "real"):
        try:
            return LoopbackAudio(**kw)
        except Exception:
            if kind in ("loopback", "real"):
                raise
    return SimulatedAudio(**kw)
