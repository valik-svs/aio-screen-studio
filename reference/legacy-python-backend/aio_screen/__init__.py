"""AIO Screen — middleware/aggregator for the Raidmax LM240 AIO cooler LCD.

A layered toolkit:
  protocol   — wire protocol + H.264 access-unit parsing
  ffmpeg     — H.264 encoding (static keyframes + all-intra streaming)
  device     — serial transport (USB CDC ACM)
  render     — PIL compositor: text, shapes, gauges, masks, scenes
  mascot     — procedural robot mascot with context-driven poses
  visualizer — audio-reactive visuals (spectrum/radial/waveform)
  context    — system signals: active app, CPU/GPU/mem, now-playing
  audio      — audio sources (simulated + loopback)
  sources    — content sources (image/video/text/clock/scene)
  engine     — streaming engine (owns the device)
  scenes     — preset layouts (music/coding/game/sensors/clock)
  server     — local TCP middleware for external programs
"""
from .device import Device, find_port
from .engine import Engine
from . import protocol, ffmpeg, render, mascot, visualizer, context, audio, sources

__version__ = "0.2.0"
__all__ = ["Device", "find_port", "Engine", "protocol", "ffmpeg", "render",
           "mascot", "visualizer", "context", "audio", "sources"]
