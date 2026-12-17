"""Local TCP middleware: lets ANY program drive the screen without knowing the
wire protocol.

JSON-lines over TCP. One request/response pair per line:

    {"cmd": "show_scene", "name": "music"}      -> {"ok": true, ...}
    {"cmd": "brightness", "value": 50}          -> {"ok": true}

Run `aio serve` (or `python -m aio_screen.server`) to start; then push commands
from a script with `send_cmd(...)` or a raw socket.
"""
import json
import socket
import threading

from . import context, render, scenes, sources
from .engine import Engine

DEFAULT_PORT = 8848


def send_cmd(msg, host="127.0.0.1", port=DEFAULT_PORT, timeout=5.0) -> dict:
    """Send one command to a running server and return the reply."""
    with socket.create_connection((host, port), timeout=timeout) as s:
        s.sendall((json.dumps(msg) + "\n").encode())
        f = s.makefile("r", encoding="utf-8")
        line = f.readline()
        if not line:
            raise RuntimeError("server closed connection")
        return json.loads(line)


class ScreenServer:
    def __init__(self, host="127.0.0.1", port=DEFAULT_PORT):
        self.host = host
        self.port = port
        self.engine = Engine()
        self._sock = None
        self.running = False

    def start(self):
        self.engine.open()
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind((self.host, self.port))
        self._sock.listen(8)
        self.running = True
        threading.Thread(target=self._accept_loop, daemon=True).start()
        return self

    def stop(self):
        self.running = False
        try:
            self._sock.close()
        except Exception:
            pass
        self.engine.close()

    def _accept_loop(self):
        while self.running:
            try:
                conn, _addr = self._sock.accept()
                threading.Thread(target=self._handle, args=(conn,), daemon=True).start()
            except OSError:
                break

    def _handle(self, conn):
        buf = b""
        with conn:
            while True:
                try:
                    data = conn.recv(65536)
                except OSError:
                    return
                if not data:
                    return
                buf += data
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        msg = json.loads(line)
                        resp = self.execute(msg)
                    except Exception as e:
                        resp = {"ok": False, "error": repr(e)}
                    try:
                        conn.sendall((json.dumps(resp) + "\n").encode())
                    except OSError:
                        return

    # -- command dispatch ---------------------------------------------------

    def execute(self, msg: dict) -> dict:
        cmd = msg.get("cmd")
        handler = getattr(self, f"_cmd_{cmd}", None)
        if handler is None:
            return {"ok": False, "error": f"unknown cmd '{cmd}'"}
        return handler(msg)

    def _show(self, source, msg):
        self.engine.show(source, fps=msg.get("fps"), duration=msg.get("duration", 0),
                         brightness=msg.get("brightness"))
        return {"ok": True}

    def _cmd_show_image(self, m):
        return self._show(sources.ImageSource(m["path"], fps=m.get("fps", 10)), m)

    def _cmd_show_video(self, m):
        return self._show(sources.VideoSource(m["path"], fps=m.get("fps", 12),
                                              loop=m.get("loop", True)), m)

    def _cmd_show_text(self, m):
        return self._show(sources.TextSource(m.get("text", ""), size=m.get("size", 48),
                                             color=m.get("color", "#ffffff"),
                                             bg=m.get("bg", "#000000")), m)

    def _cmd_show_mascot(self, m):
        return self._show(sources.MascotSource(m.get("pose", "idle"),
                                               scale=m.get("scale", 1.0),
                                               palette=m.get("palette"),
                                               bg=m.get("bg", "#000000")), m)

    def _cmd_show_clock(self, m):
        return self._show(sources.ClockSource(accent=m.get("accent", "#00e5ff")), m)

    def _cmd_show_scene(self, m):
        if "spec" in m:
            spec = m["spec"]
            img = render.render_scene(spec, m.get("variables"))
            return self._show(sources.PILSource(img), m)
        name = m.get("name", "clock")
        return self._show(scenes.scene_source(name, **m.get("options", {})), m)

    def _cmd_gauge(self, m):
        """Convenience: render a single gauge + label + mascot from pushed values."""
        spec = {
            "background": {"type": "color", "value": m.get("bg", "#0a0a0f")},
            "layers": [
                {"type": "gauge", "x": 160, "y": 140, "radius": 100,
                 "value": m.get("value", 0), "vmax": m.get("max", 100),
                 "color": m.get("color", "#00ff88"), "label": m.get("label", "")},
                {"type": "text", "text": m.get("title", m.get("label", "")),
                 "x": 160, "y": 262, "size": 24, "color": "#ffffff"},
                {"type": "mascot", "pose": m.get("pose", "idle"),
                 "x": 160, "y": 30, "scale": 0.4},
            ],
        }
        img = render.render_scene(spec)
        return self._show(sources.PILSource(img), m)

    def _cmd_brightness(self, m):
        v = m.get("value", 255)
        v = max(0, min(255, round(float(v) * 2.55))) if isinstance(v, (int, float)) and v <= 100 \
            else int(v)
        self.engine.set_brightness(v)
        return {"ok": True, "brightness": v}

    def _cmd_blank(self, m):
        self.engine.stop()
        return {"ok": True}

    def _cmd_stop(self, m):
        self.engine.stop()
        return {"ok": True}

    def _cmd_info(self, m):
        return {"ok": True, "firmware": self.engine.device.query_firmware(),
                "resolution": self.engine.device.query_resolution(),
                "port": self.engine.device.port}

    def _cmd_status(self, m):
        app = context.active_app()
        return {"ok": True, "running": self.engine._thread is not None,
                "mode": context.classify_app(app), "app": app.get("name")}

    def _cmd_list_scenes(self, m):
        return {"ok": True, "scenes": list(scenes.SCENES)}


def serve(host="127.0.0.1", port=DEFAULT_PORT):
    srv = ScreenServer(host, port)
    srv.start()
    print(f"AIO screen server on {host}:{port} (Ctrl+C to stop)")
    try:
        while True:
            threading.Event().wait(1)
    except KeyboardInterrupt:
        pass
    finally:
        srv.stop()


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()
    serve(args.host, args.port)
