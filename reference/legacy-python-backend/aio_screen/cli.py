"""Command-line interface for the AIO screen.

Every command drives the screen directly unless --attach is given, in which
case it is forwarded to a running `aio serve` middleware instead.
"""
import argparse
import json
import os
import sys

from . import context, render, scenes, sources
from .engine import Engine
from .server import send_cmd, DEFAULT_PORT


def _engine_from(args):
    from .device import Device
    eng = Engine(Device(args.port if getattr(args, "port", None) else None))
    eng.open()
    return eng


def _show(eng, source, args):
    eng.show(source, fps=args.fps, duration=args.duration, brightness=args.brightness)
    try:
        eng.wait()
    except KeyboardInterrupt:
        pass
    finally:
        eng.close()


def _gauge_spec(args):
    return {
        "background": {"type": "color", "value": args.bg},
        "layers": [
            {"type": "gauge", "x": 160, "y": 140, "radius": 100,
             "value": args.value, "vmax": args.max, "color": args.color,
             "label": args.label},
            {"type": "text", "text": args.title or args.label, "x": 160, "y": 262,
             "size": 24, "color": "#ffffff"},
            {"type": "mascot", "pose": args.pose, "x": 160, "y": 30, "scale": 0.4},
        ],
    }


def build_parser():
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--fps", type=int, default=None)
    common.add_argument("--duration", type=float, default=0, help="seconds to run (0 = until stopped)")
    common.add_argument("--brightness", type=int, default=None, help="0-255")

    p = argparse.ArgumentParser(prog="aio", description="AIO screen — drive the Raidmax LM240 LCD.")
    p.add_argument("--port", default=None, help="device COM port (auto-detected by default)")
    p.add_argument("--attach", action="store_true", help="talk to a running `aio serve` instead")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--server-port", type=int, default=DEFAULT_PORT)

    sub = p.add_subparsers(dest="command", required=True)

    s = sub.add_parser("image", parents=[common], help="show an image file")
    s.add_argument("path")

    s = sub.add_parser("video", parents=[common], help="play a video/gif file")
    s.add_argument("path")
    s.add_argument("--loop", action="store_true", default=True)

    s = sub.add_parser("text", parents=[common], help="show text")
    s.add_argument("text")
    s.add_argument("--size", type=int, default=48)
    s.add_argument("--color", default="#ffffff")
    s.add_argument("--bg", default="#000000")

    s = sub.add_parser("mascot", parents=[common], help="show the mascot in a pose")
    s.add_argument("pose", nargs="?", default="idle",
                   choices=["idle", "glasses", "gun", "coding", "music", "happy", "alert", "angry"])
    s.add_argument("--scale", type=float, default=1.0)
    s.add_argument("--palette", default=None)

    s = sub.add_parser("clock", parents=[common], help="show a clock")
    s.add_argument("--accent", default="#00e5ff")

    s = sub.add_parser("scene", parents=[common], help="run a preset scene")
    s.add_argument("name", choices=list(scenes.SCENES))

    s = sub.add_parser("scene-file", parents=[common], help="render a custom scene spec from a JSON file")
    s.add_argument("path")

    s = sub.add_parser("gauge", parents=[common], help="render a gauge from a value (sensor demo)")
    s.add_argument("--label", default="CPU")
    s.add_argument("--title", default=None)
    s.add_argument("--value", type=float, default=0)
    s.add_argument("--max", type=float, default=100)
    s.add_argument("--color", default="#00ff88")
    s.add_argument("--bg", default="#0a0a0f")
    s.add_argument("--pose", default="idle")

    s = sub.add_parser("brightness", help="set brightness (0-255)")
    s.add_argument("value", type=int)

    sub.add_parser("blank", help="stop streaming (screen goes dark)")

    sub.add_parser("info", help="query firmware and resolution")

    s = sub.add_parser("serve", help="run the TCP middleware")
    s.add_argument("--host", default="127.0.0.1")
    s.add_argument("--port", type=int, default=DEFAULT_PORT)

    s = sub.add_parser("list-scenes", help="list available preset scenes")

    s = sub.add_parser("send", help="send a raw JSON command to a running server")
    s.add_argument("payload", help='JSON, e.g. \'{"cmd":"show_text","text":"hi"}\'')

    return p


def run(args):
    if args.command == "serve":
        from .server import serve
        serve(args.host, args.port)
        return
    if args.command == "list-scenes":
        print(", ".join(scenes.SCENES))
        return
    if args.command == "send":
        print(json.dumps(send_cmd(json.loads(args.payload), args.host, args.server_port)))
        return

    # --attach: forward to server
    if args.attach:
        msg = _to_server_msg(args)
        print(json.dumps(send_cmd(msg, args.host, args.server_port)))
        return

    # direct device access
    eng = _engine_from(args)
    try:
        if args.command == "image":
            _show(eng, sources.ImageSource(args.path, fps=args.fps or 10), args)
        elif args.command == "video":
            _show(eng, sources.VideoSource(args.path, fps=args.fps or 12, loop=args.loop), args)
        elif args.command == "text":
            _show(eng, sources.TextSource(args.text, size=args.size, color=args.color,
                                          bg=args.bg), args)
        elif args.command == "mascot":
            _show(eng, sources.MascotSource(args.pose, scale=args.scale, palette=args.palette), args)
        elif args.command == "clock":
            _show(eng, sources.ClockSource(accent=args.accent), args)
        elif args.command == "scene":
            _show(eng, scenes.scene_source(args.name, fps=args.fps), args)
        elif args.command == "scene-file":
            with open(args.path, encoding="utf-8") as f:
                spec = json.load(f)
            _show(eng, sources.PILSource(render.render_scene(spec)), args)
        elif args.command == "gauge":
            _show(eng, sources.PILSource(render.render_scene(_gauge_spec(args))), args)
        elif args.command == "brightness":
            eng.set_brightness(args.value)
            print(f"brightness={args.value}")
            eng.close()
        elif args.command == "blank":
            eng.close()
            print("blanked")
        elif args.command == "info":
            print("firmware:", eng.device.query_firmware())
            print("resolution:", eng.device.query_resolution())
            eng.close()
    finally:
        if not getattr(eng, "_thread", None) or args.command in ("brightness", "blank", "info"):
            try:
                eng.close()
            except Exception:
                pass


def _to_server_msg(args):
    """Translate a subcommand into a server JSON command for --attach mode."""
    c = args.command
    if c == "image":
        return {"cmd": "show_image", "path": args.path, "fps": args.fps}
    if c == "video":
        return {"cmd": "show_video", "path": args.path, "fps": args.fps, "loop": args.loop}
    if c == "text":
        return {"cmd": "show_text", "text": args.text, "size": args.size,
                "color": args.color, "bg": args.bg}
    if c == "mascot":
        return {"cmd": "show_mascot", "pose": args.pose, "scale": args.scale,
                "palette": args.palette}
    if c == "clock":
        return {"cmd": "show_clock", "accent": args.accent}
    if c == "scene":
        return {"cmd": "show_scene", "name": args.name}
    if c == "scene-file":
        with open(args.path, encoding="utf-8") as f:
            return {"cmd": "show_scene", "spec": json.load(f)}
    if c == "gauge":
        return {"cmd": "gauge", "label": args.label, "value": args.value,
                "max": args.max, "color": args.color, "pose": args.pose,
                "title": args.title}
    if c == "brightness":
        return {"cmd": "brightness", "value": args.value}
    if c == "blank":
        return {"cmd": "blank"}
    if c == "info":
        return {"cmd": "info"}
    raise SystemExit(f"--attach not supported for command '{c}'")


def main(argv=None):
    args = build_parser().parse_args(argv)
    run(args)


if __name__ == "__main__":
    main()
