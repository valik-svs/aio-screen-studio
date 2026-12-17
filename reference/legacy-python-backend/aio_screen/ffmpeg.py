"""ffmpeg discovery and H.264 keyframe encoding helpers.

The screen wants one keyframe (SPS+PPS+IDR) per 0x85 packet, so we encode
frames individually with `-frames:v 1` and read the complete output — no
streaming, no buffering pitfalls.
"""
import io
import os
import shutil
import subprocess

from . import protocol as _p

DEFAULT_SIZE = (320, 320)


def find_ffmpeg() -> str:
    p = os.environ.get("AIO_FFMPEG")
    if p and os.path.exists(p):
        return p
    vendor = r"C:\Program Files (x86)\My Program\ffmpeg.exe"
    if os.path.exists(vendor):
        return vendor
    p = shutil.which("ffmpeg")
    if p:
        return p
    raise RuntimeError("ffmpeg not found. Install it, add to PATH, or set AIO_FFMPEG.")


FFMPEG = find_ffmpeg()

_X264_BASE = ["-c:v", "libx264", "-profile:v", "baseline", "-level", "2.1",
              "-pix_fmt", "yuv420p"]


def _run(cmd, data=None) -> bytes:
    r = subprocess.run(cmd, input=data, capture_output=True)
    if r.returncode != 0:
        raise RuntimeError("ffmpeg encode failed: " + r.stderr.decode(errors="replace"))
    return r.stdout


def encode_file_to_keyframe(path: str, size=DEFAULT_SIZE) -> bytes:
    """Encode an image file to one H.264 keyframe (SPS+PPS+IDR)."""
    w, h = size
    cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y", "-i", path,
           "-f", "h264", *_X264_BASE, "-tune", "stillimage",
           "-vf", f"scale={w}:{h}", "-frames:v", "1", "-an", "-"]
    return _p.keyframe(_run(cmd))


def encode_bytes_to_keyframe(data: bytes, size=DEFAULT_SIZE) -> bytes:
    """Encode PNG/JPEG image bytes (via stdin) to one H.264 keyframe."""
    w, h = size
    cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
           "-f", "image2pipe", "-c:v", "png", "-i", "-",
           "-f", "h264", *_X264_BASE, "-tune", "stillimage",
           "-vf", f"scale={w}:{h}", "-frames:v", "1", "-an", "-"]
    return _p.keyframe(_run(cmd, data))


def encode_pil_to_keyframe(img, size=DEFAULT_SIZE) -> bytes:
    """Encode a PIL image to one H.264 keyframe (SPS+PPS+IDR)."""
    buf = io.BytesIO()
    img.convert("RGB").resize(size).save(buf, format="PNG")
    return encode_bytes_to_keyframe(buf.getvalue(), size)


def iter_video_frames(path: str, fps: int = 12, size=DEFAULT_SIZE, loop: bool = False):
    """Yield PIL RGB frames decoded from a video/gif file at `fps`."""
    from PIL import Image
    w, h = size
    frame_bytes = w * h * 3
    cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-i", path,
           "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}",
           "-r", str(fps), "-"]
    got = 0
    while True:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        while True:
            data = proc.stdout.read(frame_bytes)
            if len(data) < frame_bytes:
                break
            got += 1
            yield Image.frombytes("RGB", (w, h), data)
        proc.wait()
        if not loop or got == 0:
            break
