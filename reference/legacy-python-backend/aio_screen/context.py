"""System context: active window/process, CPU/GPU/memory, now-playing media.

All signals are best-effort and must never raise — a missing signal just
degrades to None/empty so the compositor can still render.
"""
import ctypes
import os
import subprocess
from ctypes import wintypes

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32

_PROCESS_QUERY_LIMITED = 0x1000


def active_window_title() -> str:
    try:
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return ""
        n = user32.GetWindowTextLengthW(hwnd)
        buf = ctypes.create_unicode_buffer(n + 1)
        user32.GetWindowTextW(hwnd, buf, n + 1)
        return buf.value
    except Exception:
        return ""


def active_process_path() -> str:
    try:
        hwnd = user32.GetForegroundWindow()
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        h = kernel32.OpenProcess(_PROCESS_QUERY_LIMITED, False, pid.value)
        if not h:
            return ""
        buf = ctypes.create_unicode_buffer(1024)
        size = wintypes.DWORD(1024)
        ok = kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size))
        kernel32.CloseHandle(h)
        return buf.value if ok else ""
    except Exception:
        return ""


def active_app() -> dict:
    path = active_process_path()
    exe = os.path.basename(path)
    return {"exe": exe, "name": os.path.splitext(exe)[0],
            "path": path, "title": active_window_title()}


def cpu_percent() -> float:
    try:
        import psutil
        return psutil.cpu_percent(interval=None)
    except Exception:
        return 0.0


def memory_percent() -> float:
    try:
        import psutil
        return psutil.virtual_memory().percent
    except Exception:
        return 0.0


def cpu_temp() -> float | None:
    try:
        import psutil
        temps = psutil.sensors_temperatures()
        for name, entries in temps.items():
            for e in entries:
                if e.current:
                    return float(e.current)
    except Exception:
        pass
    return None


def gpu() -> dict:
    """Best-effort NVIDIA stats via nvidia-smi (empty dict if unavailable)."""
    out = {}
    try:
        r = subprocess.run(
            ["nvidia-smi", "--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu",
             "--format=csv,noheader,nounits"],
            capture_output=True, timeout=2)
        if r.returncode == 0:
            line = r.stdout.decode(errors="replace").strip().splitlines()[0]
            util, mem_used, mem_total, temp = [x.strip() for x in line.split(",")]
            out = {"util": float(util), "mem_used": float(mem_used),
                   "mem_total": float(mem_total), "temp": float(temp)}
    except Exception:
        pass
    return out


# --- now playing -----------------------------------------------------------

_SMTC_PS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_smtc.ps1")
_media_cache = {"t": 0.0, "data": None}


def now_playing(force=False) -> dict | None:
    """Return {"title","artist","app","status"} or None, via Windows SMTC.

    Cached for 2 seconds to avoid spamming PowerShell every frame.
    """
    import time
    if not force and time.time() - _media_cache["t"] < 2.0:
        return _media_cache["data"]
    _media_cache["t"] = time.time()
    data = None
    if os.path.exists(_SMTC_PS):
        try:
            r = subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
                                "-File", _SMTC_PS],
                               capture_output=True, timeout=4)
            line = r.stdout.decode(errors="replace").strip()
            if line:
                parts = line.split("|")
                if len(parts) >= 3 and parts[0]:
                    data = {"title": parts[0], "artist": parts[1],
                            "app": parts[2], "status": parts[3] if len(parts) > 3 else ""}
        except Exception:
            data = None
    _media_cache["data"] = data
    return data


def classify_app(app: dict | None) -> str:
    """Map the active app to a coarse 'mode' label for scene selection."""
    if not app:
        return "idle"
    name = (app.get("name") or "").lower()
    title = (app.get("title") or "").lower()
    game_kw = ("game", "cyberpunk", "steam", "witcher", "elden", "cs2", "csgo", "valorant",
               "fortnite", "gta", "minecraft", "overwatch", "doom", "halo", "dota")
    code_kw = ("code", "visual studio", "idea", "pycharm", "vim", "neovim", "sublime",
               "notepad", "terminal", "powershell", "cmd", "console", "intellij", "rider")
    media_kw = ("spotify", "vlc", "chrome", "firefox", "edge", "youtube", "foobar",
                "winamp", "itunes", "music", "mpc", "player")
    if any(k in name for k in game_kw):
        return "game"
    if any(k in name for k in code_kw):
        return "coding"
    if any(k in name for k in media_kw):
        return "media"
    if name:
        return "idle"
    return "idle"
