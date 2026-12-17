"""Tkinter GUI for the AIO screen.

A single window: pick a content mode on the left, set its options, preview the
frame, and stream it to the screen with the Start button.
"""
import tkinter as tk
from tkinter import ttk, filedialog

from PIL import Image, ImageTk

from . import audio as audio_mod
from . import context, render, scenes, sources
from .engine import Engine

MODES = ["Image", "Video", "Text", "Mascot", "Clock", "Scene", "Gauge", "Blank"]
SCENES = list(scenes.SCENES)
POSES = ["idle", "glasses", "gun", "coding", "music", "happy", "alert", "angry"]
PALETTES = ["default", "neon", "warm"]


class App:
    def __init__(self, root):
        self.root = root
        root.title("AIO Screen")
        root.resizable(False, False)
        self.engine = Engine()
        self._preview_img = None
        self._audio = None

        self._build_ui()
        self.mode_list.selection_set(0)
        self._on_mode_change()
        root.protocol("WM_DELETE_WINDOW", self._on_close)

    # -- UI construction ----------------------------------------------------

    def _build_ui(self):
        body = ttk.Frame(self.root, padding=10)
        body.grid(sticky="nsew")

        # left: mode list
        left = ttk.Frame(body)
        left.grid(row=0, column=0, sticky="ns", padx=(0, 10))
        ttk.Label(left, text="Mode").pack(anchor="w")
        self.mode_list = tk.Listbox(left, height=len(MODES), exportselection=False)
        for m in MODES:
            self.mode_list.insert("end", m)
        self.mode_list.pack()
        self.mode_list.bind("<<ListboxSelect>>", lambda e: self._on_mode_change())

        # right: options + preview
        right = ttk.Frame(body)
        right.grid(row=0, column=1, sticky="nsew")

        self.opts = ttk.LabelFrame(right, text="Options", padding=8)
        self.opts.pack(fill="x")
        self._opt_vars = {}
        self._build_option_widgets()

        self.preview = ttk.Label(right, text="preview", anchor="center",
                                 background="#101418", padding=0)
        self.preview.pack(pady=10)

        # bottom: controls
        ctrl = ttk.Frame(right)
        ctrl.pack(fill="x", pady=(6, 0))
        ttk.Label(ctrl, text="Brightness").pack(side="left")
        self.brightness = tk.IntVar(value=100)
        ttk.Scale(ctrl, from_=0, to=100, variable=self.brightness,
                  command=lambda v: self._on_brightness()).pack(side="left", padx=6, fill="x", expand=True)
        ttk.Label(ctrl, text="FPS").pack(side="left", padx=(10, 4))
        self.fps = tk.IntVar(value=10)
        ttk.Spinbox(ctrl, from_=1, to=30, textvariable=self.fps, width=4).pack(side="left")

        self.btn_start = ttk.Button(ctrl, text="Start", command=self._start)
        self.btn_start.pack(side="right", padx=2)
        self.btn_stop = ttk.Button(ctrl, text="Stop", command=self._stop, state="disabled")
        self.btn_stop.pack(side="right", padx=2)

        self.status = ttk.Label(self.root, text="ready", anchor="w", relief="sunken")
        self.status.grid(row=1, column=0, sticky="ew", padx=10, pady=(0, 10))

    def _build_option_widgets(self):
        # each mode builds its own widgets on demand; stored in self._opt_vars
        pass

    def _clear_opts(self):
        for w in self.opts.winfo_children():
            w.destroy()
        self._opt_vars = {}

    def _add_row(self, parent, label, widget):
        row = ttk.Frame(parent)
        row.pack(fill="x", pady=2)
        ttk.Label(row, text=label, width=9).pack(side="left")
        widget.pack(side="left", fill="x", expand=True)
        return row

    # -- mode options -------------------------------------------------------

    def _on_mode_change(self):
        sel = self.mode_list.curselection()
        if not sel:
            return
        mode = MODES[sel[0]]
        self._clear_opts()
        v = self._opt_vars

        if mode == "Image":
            v["path"] = tk.StringVar()
            e = ttk.Entry(self.opts, textvariable=v["path"])
            b = ttk.Button(self.opts, text="Browse", command=lambda: self._browse(v["path"]))
            self._add_row(self.opts, "File", e)
            b.pack(anchor="e")

        elif mode == "Video":
            v["path"] = tk.StringVar()
            v["loop"] = tk.BooleanVar(value=True)
            e = ttk.Entry(self.opts, textvariable=v["path"])
            b = ttk.Button(self.opts, text="Browse", command=lambda: self._browse(v["path"]))
            self._add_row(self.opts, "File", e)
            b.pack(anchor="e")
            ttk.Checkbutton(self.opts, text="Loop", variable=v["loop"]).pack(anchor="w")

        elif mode == "Text":
            v["text"] = tk.StringVar(value="Hello AIO")
            v["size"] = tk.IntVar(value=48)
            v["color"] = tk.StringVar(value="#ffffff")
            self._add_row(self.opts, "Text", ttk.Entry(self.opts, textvariable=v["text"]))
            self._add_row(self.opts, "Size", ttk.Spinbox(self.opts, from_=8, to=160, textvariable=v["size"]))
            self._add_row(self.opts, "Color", ttk.Entry(self.opts, textvariable=v["color"]))

        elif mode == "Mascot":
            v["pose"] = tk.StringVar(value="idle")
            v["palette"] = tk.StringVar(value="default")
            self._add_row(self.opts, "Pose", ttk.Combobox(self.opts, textvariable=v["pose"], values=POSES, state="readonly"))
            self._add_row(self.opts, "Palette", ttk.Combobox(self.opts, textvariable=v["palette"], values=PALETTES, state="readonly"))

        elif mode == "Clock":
            v["accent"] = tk.StringVar(value="#00e5ff")
            self._add_row(self.opts, "Accent", ttk.Entry(self.opts, textvariable=v["accent"]))

        elif mode == "Scene":
            v["scene"] = tk.StringVar(value="music")
            self._add_row(self.opts, "Scene", ttk.Combobox(self.opts, textvariable=v["scene"], values=SCENES, state="readonly"))

        elif mode == "Gauge":
            v["label"] = tk.StringVar(value="CPU")
            v["value"] = tk.DoubleVar(value=50)
            v["max"] = tk.DoubleVar(value=100)
            v["color"] = tk.StringVar(value="#00ff88")
            self._add_row(self.opts, "Label", ttk.Entry(self.opts, textvariable=v["label"]))
            self._add_row(self.opts, "Value", ttk.Entry(self.opts, textvariable=v["value"]))
            self._add_row(self.opts, "Max", ttk.Entry(self.opts, textvariable=v["max"]))
            self._add_row(self.opts, "Color", ttk.Entry(self.opts, textvariable=v["color"]))

        elif mode == "Blank":
            ttk.Label(self.opts, text="Stops the stream — the screen goes dark.").pack(anchor="w")

        self._render_preview()

    def _browse(self, var):
        p = filedialog.askopenfilename()
        if p:
            var.set(p)
            self._render_preview()

    # -- source/preview -----------------------------------------------------

    def _build_source(self):
        mode = MODES[self.mode_list.curselection()[0]]
        v = self._opt_vars
        fps = self.fps.get()

        if mode == "Image":
            return sources.ImageSource(v["path"].get(), fps=fps), None
        if mode == "Video":
            return sources.VideoSource(v["path"].get(), fps=fps, loop=v["loop"].get()), None
        if mode == "Text":
            return sources.TextSource(v["text"].get(), size=v["size"].get(),
                                      color=v["color"].get()), None
        if mode == "Mascot":
            return sources.MascotSource(v["pose"].get(), palette=v["palette"].get() or None), None
        if mode == "Clock":
            return sources.ClockSource(accent=v["accent"].get()), None
        if mode == "Scene":
            name = v["scene"].get()
            if name == "music":
                self._audio = self._audio or audio_mod.create_audio("auto")
                src = scenes.scene_source(name, audio=self._audio, fps=max(8, min(fps, 16)))
                return src, src.fn()
            return scenes.scene_source(name, fps=fps), scenes.SCENES[name](scenes.collect())
        if mode == "Gauge":
            spec = self._gauge_spec()
            return sources.PILSource(render.render_scene(spec), fps=fps), render.render_scene(spec)
        return None, None  # Blank

    def _gauge_spec(self):
        v = self._opt_vars
        return {
            "background": {"type": "color", "value": "#0a0a0f"},
            "layers": [
                {"type": "gauge", "x": 160, "y": 140, "radius": 100,
                 "value": v["value"].get(), "vmax": v["max"].get(),
                 "color": v["color"].get(), "label": v["label"].get()},
                {"type": "text", "text": v["label"].get(), "x": 160, "y": 262,
                 "size": 24, "color": "#ffffff"},
                {"type": "mascot", "pose": "idle", "x": 160, "y": 30, "scale": 0.4},
            ],
        }

    def _render_preview(self):
        try:
            src, preview = self._build_source()
            if preview is None and src is not None:
                preview = src.image() if not src.is_dynamic else next(iter(src.frames()), None)
            if preview is None:
                self.preview.configure(image="", text="(no preview)")
                self._preview_img = None
                return
            preview = preview.convert("RGB").resize((480, 480), Image.NEAREST)
            self._preview_img = ImageTk.PhotoImage(preview)
            self.preview.configure(image=self._preview_img, text="")
        except Exception as e:
            self.preview.configure(image="", text=f"preview error: {e}")
            self._preview_img = None

    # -- actions ------------------------------------------------------------

    def _start(self):
        try:
            self.engine.open(brightness=int(self.brightness.get() * 2.55))
        except Exception as e:
            self._status(f"error: {e}")
            return
        src, _ = self._build_source()
        mode = MODES[self.mode_list.curselection()[0]]
        if mode == "Blank" or src is None:
            self.engine.stop()
            self._status("blanked")
            self._set_running(False)
            return
        self.engine.show(src, fps=self.fps.get(),
                         brightness=int(self.brightness.get() * 2.55))
        self._status(f"streaming {mode.lower()}")
        self._set_running(True)

    def _stop(self):
        self.engine.stop()
        self._status("stopped")
        self._set_running(False)

    def _on_brightness(self):
        if self.engine.device.is_open:
            self.engine.set_brightness(int(self.brightness.get() * 2.55))

    def _set_running(self, running):
        self.btn_start.configure(state="disabled" if running else "normal")
        self.btn_stop.configure(state="normal" if running else "disabled")

    def _status(self, text):
        self.status.configure(text=text)

    def _on_close(self):
        self.engine.close()
        self.root.destroy()


def main():
    root = tk.Tk()
    App(root)
    root.mainloop()


if __name__ == "__main__":
    main()
