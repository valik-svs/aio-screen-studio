/**
 * Checks that the window does no work nobody asked for: `npm run check:load`.
 *
 * It opens the real interface in a browser with the app process replaced by a
 * stand-in that counts what the window asks of it. No themes, no panel and no
 * daemon are touched. Takes about two minutes; words after `--` run only the
 * checks with them in the name: `npm run check:load -- still`.
 *
 * The browser is the installed Edge or Chrome; AIO_BROWSER names another one.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const base64 = (path) => readFileSync(resolve(root, path)).toString("base64");
const ASSETS = {
  "assets/picture.png": base64("src-tauri/icons/128x128.png"),
  "assets/clip.webm": base64("daemon/tests/media/vp9.webm"),
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/* ---------- themes ---------- */

const box = (x = 0, y = 0, width = 320, height = 320) => ({ x, y, width, height, rotation: 0, opacity: 1, fit: "cover" });
const layer = (number, type, content, transform = box()) => ({
  id: `aaaaaaaa-0000-4000-8000-00000000000${number}`,
  type,
  name: `${type} ${number}`,
  visible: true,
  locked: false,
  transform,
  content,
});
const picture = (number, transform) => layer(number, "media", { assetPath: "assets/picture.png", kind: "image" }, transform);
const video = (number, transform) => layer(number, "media", { assetPath: "assets/clip.webm", kind: "video", loop: true, speed: 1 }, transform);
const text = (number, value, transform) => layer(number, "text", { text: value, fontSize: 40, color: "#ffffff", align: "center" }, transform);
const animation = (number, transform) => layer(number, "animation", { preset: "plasma" }, transform);
const capture = (number, fps, transform) => layer(number, "capture", { source: "monitor", x: 0, y: 0, width: 320, height: 320, fps }, transform);
const theme = (number, layers) => ({
  id: `11111111-2222-4333-8444-55555555550${number}`,
  name: `Theme ${number}`,
  version: 1,
  canvas: { width: 320, height: 320, background: "transparent" },
  layers,
  assets: [],
});

/* ---------- the stand-in for the app process, run inside the page ---------- */

function standIn({ themes, assets, applied }) {
  const load = (window.load = { calls: {}, writes: 0, made: [], revoked: [], seeks: 0, videos: [], jump: 0, painted: 0, sentFrame: null, daemon: false, copies: false, copied: [], finished: null });
  // What the window draws where somebody could see it, unlike the canvas the
  // panel's frames are made on, which is never part of the page.
  const drawImage = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (...args) {
    if (this.canvas.isConnected) load.painted += 1;
    return drawImage.apply(this, args);
  };
  window.isTauri = true;

  const now = performance.now.bind(performance);
  performance.now = () => now() + load.jump;
  const make = URL.createObjectURL.bind(URL);
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (blob) => {
    const url = make(blob);
    load.made.push(url);
    return url;
  };
  URL.revokeObjectURL = (url) => {
    load.revoked.push(url);
    revoke(url);
  };
  const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime");
  Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
    get() {
      return time.get.call(this);
    },
    set(value) {
      load.seeks += 1;
      time.set.call(this, value);
    },
  });
  const create = document.createElement.bind(document);
  document.createElement = (name, ...rest) => {
    const element = create(name, ...rest);
    if (name === "video") load.videos.push(element);
    return element;
  };

  const pictures = {};
  let callback = 0;
  const callbacks = new Map();
  const heard = {};
  /** What the app process does when the window goes to the tray and comes back. */
  load.shown = true;
  load.show = (shown) => {
    load.shown = shown;
    const event = shown ? "main-window-shown" : "main-window-closed";
    for (const handler of heard[event] ?? []) callbacks.get(handler)?.({ event, id: 0, payload: null });
  };
  /** Another theme on the panel, or none, as the tray and startup do it. */
  load.apply = (id) => {
    applied = id;
    for (const handler of heard["playback-changed"] ?? []) callbacks.get(handler)?.({ event: "playback-changed", id: 0, payload: answers.playback_status() });
  };
  let captured = 0;
  const answers = {
    info: () => ({ connected: true, port: "COM3" }),
    list_themes: () => themes.map(({ id, name, version }) => ({ id, name, version })),
    load_theme: ({ id }) => structuredClone(themes.find((item) => item.id === id)),
    save_theme: ({ document: saved }) => {
      themes[themes.findIndex((item) => item.id === saved.id)] = structuredClone(saved);
      return structuredClone(saved);
    },
    delete_theme: ({ id }) => void themes.splice(themes.findIndex((item) => item.id === id), 1),
    applied_theme_id: () => applied,
    playback_status: () => ({ themeId: applied, daemon: load.daemon, paused: false }),
    begin_video_copy: () => (load.copies ? { id: load.calls.begin_video_copy, width: 64, height: 48 } : null),
    add_video_frame: async (packet) => {
      // Slower than the pictures come at first: it has to be played again.
      if (load.copied.length < 12) await new Promise((done) => setTimeout(done, 100));
      const head = new DataView(packet.buffer, packet.byteOffset, 12);
      load.copied.push({ id: head.getUint32(0, true), time: head.getFloat64(4, true), bytes: packet.length - 12, look: String(packet.slice(12, 5000)) });
    },
    finish_video_copy: ({ id, duration }) => void (load.finished = { id, duration }),
    hand_to_daemon: () => {
      load.daemon = load.finished !== null;
      load.apply(applied);
    },
    get_settings: () => ({ language: "en" }),
    get_telemetry: ({ gpu }) => {
      if (gpu) load.calls.gpu = (load.calls.gpu ?? 0) + 1;
      return { cpu_usage: 20 + ((load.calls.get_telemetry ?? 0) % 50) };
    },
    read_theme_asset: ({ assetPath }) => Uint8Array.from(atob(assets[assetPath]), (char) => char.charCodeAt(0)).buffer,
    read_baked_layer: ({ themeId, key }) => pictures[`${themeId}/${key}`] ?? new ArrayBuffer(0),
    write_baked_layer: (bytes, { headers }) => {
      load.writes += 1;
      pictures[`${headers["theme-id"]}/${headers.key}`] = bytes.slice().buffer;
    },
    list_fonts: () => [],
    list_installed_fonts: () => [],
    main_window_shown: () => load.shown,
    // A picture of one colour, another one every time.
    capture_source_frame: () => {
      const bytes = new Uint8Array(8 + 320 * 320 * 4).fill(255);
      new DataView(bytes.buffer).setUint32(0, 320, true);
      new DataView(bytes.buffer).setUint32(4, 320, true);
      captured += 1;
      for (let at = 8; at < bytes.length; at += 4) bytes[at] = captured % 200;
      return bytes.buffer;
    },
    applied_theme_frame_raw: (rgba) => void (load.sentFrame = Array.from(rgba.slice(0, 4))),
    "plugin:event|listen": ({ event, handler }) => {
      (heard[event] ??= []).push(handler);
      return handler;
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    transformCallback: (handler) => {
      callbacks.set(++callback, handler);
      return callback;
    },
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    invoke: async (command, args, options) => {
      load.calls[command] = (load.calls[command] ?? 0) + 1;
      if (load.slow?.[command]) await new Promise((done) => setTimeout(done, load.slow[command]));
      return answers[command]?.(args, options) ?? null;
    },
  };
}

/* ---------- checks ---------- */

const writes = (page) => page.evaluate(() => window.load.writes);
/** How many pictures of layers were written while `action` ran. */
async function writesDuring(page, action) {
  const before = await writes(page);
  await action();
  return (await writes(page)) - before;
}

async function openEditor(page) {
  await page.locator(".theme-card-select").first().dblclick();
  await page.locator(".editor-bar").waitFor();
  await sleep(1500);
}

async function dragOnCanvas(page) {
  const area = await page.locator(".canvas-frame").first().boundingBox();
  const at = (part) => area.x + area.width * part;
  const y = area.y + area.height / 2;
  await page.mouse.move(at(0.5), y);
  await page.mouse.down();
  for (let step = 0; step < 60; step++) {
    await page.mouse.move(at(0.5 + 0.3 * Math.sin(step / 6)), y + step / 2);
    await sleep(25);
  }
  await page.mouse.up();
  await sleep(500);
}

const unsaved = (page) => page.locator(".dirty-chip").isVisible();

const calls = (page, command) => page.evaluate((name) => window.load.calls[name] ?? 0, command);
/** How often a second `count` goes up. */
async function perSecond(count, seconds = 3) {
  const before = await count();
  await sleep(seconds * 1000);
  return Math.round((((await count()) - before) / seconds) * 10) / 10;
}

const CHECKS = [
  {
    // Every card used to be a live picture, and all of them shared one drawing
    // a frame: the more themes, the more they jerked.
    name: "The gallery shows still pictures",
    themes: () => [
      theme(1, [animation(1)]),
      theme(2, [video(1)]),
      theme(3, [layer(1, "metrics", { metric: "cpu_usage", style: "circular" })]),
      theme(4, [capture(1, 10)]),
    ],
    async run(page, expect) {
      const pictures = () => page.locator(".theme-card-thumb").evaluateAll((all) => all.map((image) => image.src));
      await page.waitForFunction(() => document.querySelectorAll(".theme-card-thumb").length === 4);
      await sleep(1000);
      const before = await pictures();
      const empty = await page.locator(".theme-card-thumb").evaluateAll((all) =>
        all.filter((image) => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 320;
          const context = canvas.getContext("2d");
          context.drawImage(image, 0, 0);
          return context.getImageData(0, 0, 320, 320).data.every((value, at) => at % 4 === 3 || value < 40);
        }).length,
      );
      expect("cards with nothing to see on them", empty, (n) => n === 0);
      await page.locator(".theme-card-select").first().click();
      await sleep(3000);
      expect("cards that changed in 3 s, one of them clicked", (await pictures()).filter((src, at) => src !== before[at]).length, (n) => n === 0);
      expect("captures of the screen", await calls(page, "capture_source_frame"), (n) => n === 0);
      const playing = await page.evaluate(() => window.load.videos.filter((item) => !item.paused).length);
      expect("videos playing", playing, (n) => n === 0);
    },
  },
  {
    // Saving replaced the draft with what had been saved, typed over or not.
    name: "Typing while a slow save is under way",
    themes: () => [theme(1, [text(1, "Hello", box(60, 100, 200, 100))])],
    async run(page, expect) {
      await openEditor(page);
      await page.locator(".layer-select").first().click();
      const field = page.locator("textarea").first();
      await field.fill("One");
      await page.evaluate(() => void (window.load.slow = { save_theme: 1000 }));
      await page.locator(".editor-bar button", { hasText: /^Save$/ }).click();
      await field.fill("One and two");
      await sleep(2000);
      expect("the text typed meanwhile", await field.inputValue(), (value) => value === "One and two");
      expect("it is marked as unsaved", await unsaved(page), (yes) => yes);
    },
  },
  {
    // The preview took its ticks from the loop feeding the panel, and stood
    // still once that loop had nothing left to do.
    name: "The editor's canvas keeps moving when another theme leaves the panel",
    themes: () => [theme(1, [animation(1)]), theme(2, [animation(1)])],
    applied: true,
    async run(page, expect) {
      await sleep(1000);
      await page.locator(".theme-card-select").nth(1).dblclick();
      await page.locator(".editor-bar").waitFor();
      await sleep(1000);
      const painted = () => page.evaluate(() => window.load.painted);
      expect("drawings a second", await perSecond(painted), (n) => n >= 10);
      await page.evaluate(() => window.load.apply(null));
      await sleep(500);
      expect("drawings a second after", await perSecond(painted), (n) => n >= 10);
      await page.evaluate(() => window.load.show(false));
      await sleep(500);
      expect("drawings a second with the window closed", await perSecond(painted), (n) => n === 0);
    },
  },
  {
    // Two themes that share layer ids once rewrote each other's pictures for
    // as long as the gallery was open.
    name: "A theme and its changed copy in the gallery",
    themes: () => [theme(1, [picture(1), text(2, "One")]), theme(2, [picture(1, box(20, 20, 200, 200)), text(2, "Two")])],
    async run(page, expect) {
      await sleep(3000);
      expect("pictures stored on first sight, one a layer", await writes(page), (n) => n === 4);
      expect("disk writes in 5 s after that", await writesDuring(page, () => sleep(5000)), (n) => n === 0);
    },
  },
  {
    name: "Editing without saving, with the same theme on the screen",
    themes: () => [theme(1, [text(1, "Hello", box(60, 100, 200, 100))])],
    applied: true,
    async run(page, expect) {
      await sleep(1500);
      await openEditor(page);
      await page.locator(".layer-select").first().click();
      const dragged = await writesDuring(page, () => dragOnCanvas(page));
      expect("the drag changed the theme", await unsaved(page), (yes) => yes);
      expect("disk writes while dragging", dragged, (n) => n === 0);
      const field = page.locator("textarea").first();
      await field.click();
      const typed = await writesDuring(page, () => page.keyboard.type("twenty letters long!", { delay: 60 }));
      expect("the text arrived", (await field.inputValue()).includes("twenty letters long!"), (yes) => yes);
      expect("disk writes while typing", typed, (n) => n === 0);
      const saved = await writesDuring(page, async () => {
        await page.keyboard.press("Escape");
        await page.locator(".editor-bar button", { hasText: /^Save$/ }).click();
        await sleep(2000);
      });
      expect("disk writes after saving one changed layer", saved, (n) => n === 1);
    },
  },
  {
    name: "Two layers playing the same video",
    themes: () => [theme(1, [video(1, box(0, 0, 320, 160))])],
    async run(page, expect) {
      await sleep(1000);
      await openEditor(page);
      // A copy made later starts later: that difference is what made the two
      // layers pull one shared player back and forth.
      await page.locator(".layer-select").first().click();
      await page.keyboard.press("Control+d");
      await sleep(1000);
      const playing = () =>
        page.evaluate(() => ({
          seeks: window.load.seeks,
          times: window.load.videos.filter((item) => item.src && !item.paused).map((item) => item.currentTime),
        }));
      const before = await playing();
      const seen = [];
      for (let round = 0; round < 12; round++) {
        await sleep(250);
        seen.push((await playing()).times);
      }
      const moved = [0, 1].map((n) => new Set(seen.map((times) => times[n])).size);
      expect("videos playing", before.times.length, (n) => n === 2);
      expect("jumps back to the start in 3 s", (await playing()).seeks - before.seeks, (n) => n === 0);
      expect("different positions seen of each, out of 12", Math.min(...moved), (n) => n >= 8);
      await page.keyboard.press("Delete");
      await sleep(5000);
      expect("videos still playing after one layer is deleted", (await playing()).times.length, (n) => n === 1);
    },
  },
  {
    name: "The computer slept for 10 minutes",
    themes: () => [theme(1, [animation(1)])],
    applied: true,
    async run(page, expect) {
      await sleep(2000);
      const frames = () => page.evaluate(() => window.load.calls.applied_theme_frame_raw ?? 0);
      const rate = async () => {
        const before = await frames();
        await sleep(3000);
        return Math.round(((await frames()) - before) / 3);
      };
      expect("frames a second before", await rate(), (n) => n >= 10 && n <= 35);
      await page.evaluate(() => void (window.load.jump += 600_000));
      expect("frames a second after", await rate(), (n) => n >= 10 && n <= 35);
    },
  },
  {
    // Closed to the tray, the window lives on to draw what the daemon cannot,
    // and kept the whole gallery moving with nobody there to see it. The gallery
    // stands still now, open or not.
    name: "The window closed to the tray draws only for the panel",
    themes: () => [theme(1, [video(1)]), theme(2, [animation(1)]), theme(3, [animation(1)])],
    applied: true,
    async run(page, expect) {
      await sleep(2000);
      const painted = () => page.evaluate(() => window.load.painted);
      const frames = () => calls(page, "applied_theme_frame_raw");
      expect("gallery drawings a second while it is open", await perSecond(painted), (n) => n === 0);
      await page.evaluate(() => window.load.show(false));
      await sleep(500);
      expect("gallery drawings a second once closed", await perSecond(painted), (n) => n === 0);
      expect("frames a second for the panel", await perSecond(frames), (n) => n >= 10 && n <= 35);
      await page.evaluate(() => window.load.show(true));
      await sleep(500);
      expect("gallery drawings a second once it is back", await perSecond(painted), (n) => n === 0);
    },
  },
  {
    // A video the daemon could not read kept the hidden window at work for good.
    name: "A video only the window can read is copied for the daemon",
    themes: () => [theme(1, [video(1)])],
    applied: true,
    async run(page, expect) {
      await page.evaluate(() => void (window.load.copies = true));
      const frames = () => calls(page, "applied_theme_frame_raw");
      expect("frames a second for the panel meanwhile", await perSecond(frames, 2), (n) => n >= 10);
      await page.waitForFunction(() => window.load.daemon, null, { timeout: 20_000 });
      const { copied: all, finished } = await page.evaluate(() => window.load);
      expect("times it was begun", await calls(page, "begin_video_copy"), (n) => n >= 2);
      const copied = all.filter((item) => item.id === finished.id);
      expect("pictures of the right size", copied.every((item) => item.bytes === 64 * 48 * 4), (yes) => yes);
      expect("each later than the last", copied.every((item, index) => index === 0 || item.time > copied[index - 1].time), (yes) => yes);
      expect("pictures a second of video", Math.round((copied.length / finished.duration) * 1000), (n) => n >= 8 && n <= 31);
      expect("different ones among them", new Set(copied.map((item) => item.look)).size, (n) => n > copied.length / 2);
      await sleep(500);
      expect("frames a second for the panel after", await perSecond(frames, 2), (n) => n === 0);
    },
  },
  {
    name: "A screen capture on the panel, with the editor closed",
    themes: () => [theme(1, [capture(1, 10)])],
    applied: true,
    async run(page, expect) {
      await sleep(2000);
      expect("captures a second, 10 asked for", await perSecond(() => calls(page, "capture_source_frame")), (n) => n >= 6 && n <= 12);
      expect("frames a second for the panel", await perSecond(() => calls(page, "applied_theme_frame_raw")), (n) => n >= 5 && n <= 13);
      const sent = () => page.evaluate(() => String(window.load.sentFrame));
      const first = await sent();
      await sleep(1000);
      expect("the picture on the panel changes", first !== (await sent()), (yes) => yes);
    },
  },
  {
    name: "A still theme on the panel",
    themes: () => [theme(1, [text(1, "Hello")])],
    applied: true,
    async run(page, expect) {
      await sleep(2000);
      expect("frames a second for the panel", await perSecond(() => calls(page, "applied_theme_frame_raw"), 4), (n) => n >= 0.5 && n <= 2);
    },
  },
  {
    // Everything on screen was drawn at every refresh of the monitor.
    name: "Themes that stand still, in the gallery and in the editor",
    themes: () => [theme(1, [picture(1), text(2, "{HH:MM}")]), theme(2, [text(1, "CPU {CPU}")])],
    async run(page, expect) {
      await sleep(2000);
      const painted = () => page.evaluate(() => window.load.painted);
      expect("gallery drawings a second", await perSecond(painted, 4), (n) => n === 0);
      expect("readings the gallery asks for", await calls(page, "get_telemetry"), (n) => n === 0);
      expect("readings that ask the graphics card", await calls(page, "gpu"), (n) => n === 0);
      await page.locator(".theme-card-select").first().dblclick();
      await page.locator(".editor-bar").waitFor();
      await sleep(1500);
      expect("editor drawings a second", await perSecond(painted, 4), (n) => n >= 1 && n <= 5);
    },
  },
  {
    // The window kept the first picture of it for good, unlike the daemon.
    name: "A glitch on a still picture",
    themes: () => {
      const glitching = picture(1);
      glitching.content.effects = { glitch: { enabled: true, amount: 1 } };
      return [theme(1, [glitching])];
    },
    applied: true,
    async run(page, expect) {
      await sleep(2000);
      // The slices jump every 150 ms at this strength.
      expect("different frames a second for the panel", await perSecond(() => calls(page, "applied_theme_frame_raw")), (n) => n >= 4 && n <= 10);
      expect("pictures of the layer stored", await writes(page), (n) => n === 0);
    },
  },
  {
    name: "Deleting a theme",
    themes: () => [theme(1, [picture(1)]), theme(2, [picture(1)])],
    async run(page, expect) {
      await sleep(2000);
      expect("pictures held by two themes", await page.evaluate(() => window.load.made.length), (n) => n === 2);
      await page.locator(".icon-action-danger").first().click();
      await page.getByRole("button", { name: "Delete permanently" }).click();
      await sleep(1000);
      expect("released with the first", await page.evaluate(() => window.load.revoked.length), (n) => n === 1);
    },
  },
];

/* ---------- running ---------- */

async function launch() {
  const args = ["--autoplay-policy=no-user-gesture-required"];
  const tries = process.env.AIO_BROWSER
    ? [{ executablePath: process.env.AIO_BROWSER }]
    : [{ channel: "msedge" }, { channel: "chrome" }];
  for (const [index, option] of tries.entries()) {
    try {
      return await chromium.launch({ ...option, args });
    } catch (error) {
      if (index < tries.length - 1) continue;
      throw new Error(`No browser to run the checks in. Install Edge or Chrome, or set AIO_BROWSER to one.\n${error.message}`);
    }
  }
}

async function runCheck(browser, address, check) {
  const lines = [];
  let passed = true;
  const expect = (what, value, holds) => {
    const ok = holds(value);
    passed &&= ok;
    lines.push(`  ${ok ? "ok  " : "FAIL"} ${what}: ${value}`);
  };
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (error) => expect("page error", error.message, () => false));
  try {
    const themes = check.themes();
    await page.addInitScript(standIn, { themes, assets: ASSETS, applied: check.applied ? themes[0].id : null });
    await page.goto(address);
    await page.locator(".theme-card-select").first().waitFor();
    await check.run(page, expect);
  } catch (error) {
    expect("could not finish", error.message, () => false);
  }
  await page.close();
  console.log([check.name, ...lines, ""].join("\n"));
  return passed;
}

const server = await createServer({
  configFile: resolve(root, "vite.config.ts"),
  root: resolve(root, "frontend"),
  // Its own cache and port, so a running `npm run dev` is not disturbed.
  cacheDir: resolve(root, "node_modules/.vite-check-load"),
  server: { port: 5199, strictPort: false, hmr: false, watch: null },
  logLevel: "error",
});
const words = process.argv.slice(2).join(" ").toLowerCase();
const chosen = CHECKS.filter((check) => check.name.toLowerCase().includes(words));
if (chosen.length === 0) throw new Error(`No check has "${words}" in its name.`);
let browser;
const failures = [];
let failed = 0;
try {
  await server.listen();
  browser = await launch();
  const address = server.resolvedUrls.local[0];
  // One after another: they measure rates, and would slow each other down.
  for (const check of chosen) if (!(await runCheck(browser, address, check))) failures.push(check.name);
  failed = failures.length;
  console.log(failed ? `${failed} of ${chosen.length} checks failed: ${failures.join("; ")}.` : `All ${chosen.length} checks passed.`);
} catch (error) {
  failed += 1;
  console.error(error.message);
} finally {
  await browser?.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
