"use strict";

// A page in Chrome, presented to main.cjs as an Electron `webContents`.
//
// main.cjs was written against Electron's offscreen webContents: `paint` events carrying a
// NativeImage, `sendInputEvent`, `frame.send` into the preload, `debugger.sendCommand`. This
// class keeps that contract and implements it over one CDP page target, so the 8000 lines of
// pane logic — modes, hints, tabs, agent, float, frame pipeline — run unchanged on Chrome.
//
// Where the two engines differ in kind, not just in API, the difference is resolved here and
// written down here:
//
//   paint      Electron pushes a bitmap per compositor frame. Chrome's screencast does too but
//              only at CSS-pixel size (measured: 720x450 for a 720x450 dpr-2 viewport, with or
//              without maxWidth), which halves the resolution of every frame on a Retina pane.
//              `captureScreenshot` returns device pixels (2880x1800 measured) at 15fps serial,
//              30fps with two in flight — but see `pumpCapture` for why only one is ever in flight.
//              So the screencast is the CHANGE SIGNAL — it is silent on
//              a static page (1 frame in 3s measured) — and each signal is answered with a
//              device-pixel screenshot, one at a time, capped at the pane's frame rate.
//   dirty rect Chrome reports none. Every paint is whole-frame; main.cjs already handles a
//              dirty rect equal to the frame as "send the whole thing".
//   preload    see preload-bridge.cjs.
//   frames     CDP frameId + the session that owns it stand in for Electron's
//              processId + frameToken, which is all `frameKey` reads.

const { EventEmitter } = require("node:events");
const { dirtyRect } = require("./damage.cjs");
const { KeySequencer, toCdpMouse } = require("./input.cjs");
const { declareCapabilities } = require("../engine-capabilities.cjs");
const { BINDING_NAME, WORLD_NAME, preloadScript } = require("./preload-bridge.cjs");
const { FrameFind } = require("./find-frames.cjs");

// The box covering both, either of which may be null.
function unionRect(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

// A soft box from a screencast frame of another size cannot reach past this frame's edges.
function clampRect(rect, size) {
  const x = Math.max(0, Math.min(rect.x, size.width));
  const y = Math.max(0, Math.min(rect.y, size.height));
  return {
    x,
    y,
    width: Math.max(0, Math.min(rect.x + rect.width, size.width) - x),
    height: Math.max(0, Math.min(rect.y + rect.height, size.height) - y),
  };
}

let nextContentsId = 1000;

const CAPTURE_TIMEOUT_MS = 1000;
// A capture that failed is asked again after this, doubling per consecutive failure up to the cap.
// Never sooner: a failure that answers without I/O (a send on a closed link rejects at once) retried
// at once is a chain of microtasks, and that chain starved the whole engine — see `captureFailed`.
const CAPTURE_RETRY_BASE_MS = 100;
const CAPTURE_RETRY_MAX_MS = 5000;

/** The wait before retry number `failures` (1-based) of a capture that keeps failing. */
function captureRetryDelay(failures) {
  const n = Math.max(1, Number(failures) || 1);
  return Math.min(CAPTURE_RETRY_MAX_MS, CAPTURE_RETRY_BASE_MS * 2 ** Math.min(n - 1, 16));
}
const INPUT_SCALE_RECHECK_MS = 3000;
// Quiet time after the last screencast frame before a device-pixel capture sharpens the picture.
const SETTLE_MS = 150;
const INVALIDATE_GRACE_MS = 50;
// The screencast is now what motion is drawn from, so its quality is visible. It is also on the
// path of every key: Chrome encodes each frame before sending it, and the encode grows with the
// quality. Measured on `j` over Wikipedia in a 1440x1800 pane, key to screencast frame: 37.7ms at
// 90 (576KiB frames), 28.1ms at 70 (371KiB), 24.8ms at 50 (289KiB). At a Retina pane's scale 70
// is not told apart from 90 by eye where 50 starts to fringe, and the settle capture redraws the
// page sharp 150ms after it stops moving anyway.
const SCREENCAST_QUALITY = 70;

// The window's page area, in the DIPs `Browser.setWindowBounds` takes, from a screencast frame's
// pixel size. A frame of the window is in device pixels once the browser's scale is forced; taken
// as DIPs it sized the window's frame wrong by its height — measured: 1800x2010 frames for a
// 900x1125 viewport at 2x, the page 120 DIPs short, and every frame dropped as a mismatch.
function windowArea(got, browserScaleFactor) {
  const scale = browserScaleFactor > 0 ? browserScaleFactor : 1;
  return { width: Math.round(got.width / scale), height: Math.round(got.height / scale) };
}

// Whether a screencast frame is a picture of the viewport. It comes at either of two sizes: CSS
// pixels, and — once a device-pixel `captureScreenshot` has run on the tab — device pixels
// (measured at dsf 1.6: 900x563, then 1440x900 for every frame after the first settle capture).
// Accepting only the CSS size dropped every frame after that first capture, so nothing moved in
// the pane until the 50ms capture behind the settle timer. A frame of the WINDOW instead
// (900x476, 761x476 — see `fitWindowToViewport`) matches neither and is still refused.
// A frame at the forced browser scale counts as the viewport too, so the window is not refitted
// for it; it is still not drawn (see `presentScreencastFrame`).
function isViewportFrame(got, viewport, deviceScaleFactor, browserScaleFactor = 1) {
  const near = (scale) => Math.abs(got.width - Math.round(viewport.width * scale)) <= 2
    && Math.abs(got.height - Math.round(viewport.height * scale)) <= 2;
  return near(1) || near(deviceScaleFactor || 1) || near(browserScaleFactor || 1);
}

// A screencast frame within a pixel or two of the pane's size, fitted to it. Chrome rounds the
// viewport to whole CSS pixels and then scales, so the device size is off by one either way:
//
// - short: measured on Hacker News at dsf 1.6, 1440x1799 frames for a 1440x1800 pane, the first
//   frame after most `j` presses. They are the top 1799 rows of the right picture (mean difference
//   0.67 against the capture after them, top-aligned; 5.6 bottom-aligned, 2.8 scaled), so the
//   missing rows are kept from the frame before.
// - long: a 1000x490 pane at zoom 0.8 is a 1250x612.5 CSS viewport, which Chrome rounds to 613
//   and sends as 2000x981 for a 2000x980 pane — every frame, so every one was refused and the
//   whole picture came from back-to-back device-pixel captures (Chrome at ~100% CPU on an
//   animated page, 14 frames/s in the pane where Electron drew 22). The extra row is the half CSS
//   pixel below the viewport, so it is cropped off the bottom.
//
// Refused as the wrong size, each sent the change through a capture: `j` p50 115ms there against
// 9ms on Electron. Null when `got` is not such a frame, or rows or columns are missing and there
// is no frame before to take them from.
function fitNearFrame(bitmap, got, base, want) {
  if (Math.abs(want.width - got.width) > 2 || Math.abs(want.height - got.height) > 2) return null;
  const short = got.width < want.width || got.height < want.height;
  if (short && (!base || base.length !== want.width * want.height * 4)) return null;
  const out = short ? Buffer.from(base) : Buffer.alloc(want.width * want.height * 4);
  const row = Math.min(got.width, want.width) * 4;
  for (let y = 0; y < Math.min(got.height, want.height); y += 1) {
    bitmap.copy(out, y * want.width * 4, y * got.width * 4, y * got.width * 4 + row);
  }
  return out;
}

// `TWEB_CDP_PROFILE=1`: every 5s, where a frame's time went — the screenshot round trip, the PNG
// decode, the bitmap copy, the damage diff — how many screencast signals arrived per capture, and
// what became of each screencast frame. A frame is either drawn or turned into a capture request,
// and which of the two decides whether a key reaches the pane in ~16ms or in a capture's 50-120ms,
// so the reasons are counted separately: `css` (not the pane's size), `incap` (sent while a
// capture ran), `window` (a picture of the window), `still` (no change from the last one drawn),
// `stale` (replaced by a newer frame before its turn). `timeouts` are captures that gave up after
// CAPTURE_TIMEOUT_MS, a second in which the pane drew nothing.
// The headless window a tab that paints nothing should be in.
//
// `stopPainting` only stops the screencast. The renderer behind it kept running rAF, layout and
// compositing for a page nobody could see: the launch flags (`--disable-renderer-backgrounding`,
// `--disable-backgrounding-occluded-windows`) are there so a VISIBLE pane is never throttled, and
// they keep a hidden one from being throttled too. Minimizing the target's own window is what
// tells Chrome the page is hidden. Measured on Chrome 156 `--headless=new` with those flags, a
// page animating a box with rAF and counting a 10ms interval:
//
//   window normal      121 rAF / 2s   201 ticks / 2s   visibilityState visible
//   window minimized     0 rAF / 2s   201 ticks / 2s   visibilityState hidden
//   back to normal     121 rAF / 2s   200 ticks / 2s   visibilityState visible
//
// Timers keep running, so an agent's `eval`/`wait` against a hidden pane still answers; only the
// frame machinery stops. A capture of a minimized window comes back blank, which is why an agent
// call that needs the page restores painting first (`withAgentSurface`), and that restores the
// window here.
//
// A tab making sound stays normal: the page sees `visibilitychange`, and players commonly pause on
// hidden — a pane switched away must not cut off the audio someone is listening to.
function hiddenWindowState({ painting, audible }) {
  return !painting && !audible ? "minimized" : "normal";
}

const PROFILE = process.env.TWEB_CDP_PROFILE === "1";
function countCast(contents, reason) {
  if (!PROFILE) return;
  const casts = contents.castStats || (contents.castStats = {});
  casts[reason] = (casts[reason] || 0) + 1;
}
function profileCapture(contents, sample) {
  const p = contents.profile || (contents.profile = { n: 0, at: Date.now(), sum: {} });
  p.n += 1;
  for (const [key, value] of Object.entries(sample)) p.sum[key] = (p.sum[key] || 0) + Number(value);
  if (Date.now() - p.at < 5000) return;
  const avg = (key) => (p.sum[key] / p.n).toFixed(key === "bytes" ? 0 : 1);
  console.error(`tweb: cdp profile ${p.n} captures/${((Date.now() - p.at) / 1000).toFixed(1)}s`
    + ` capture=${avg("capture")}ms decode=${avg("decode")}ms bitmap=${avg("bitmap")}ms diff=${avg("diff")}ms`
    + ` png=${Math.round(avg("bytes") / 1024)}KiB changed=${p.sum.changed}/${p.n} signals=${contents.signals || 0}`
    + ` casts=${Object.entries(contents.castStats || {}).map(([k, v]) => `${k}:${v}`).join(",") || "none"}`
    + ` timeouts=${contents.captureTimeouts || 0}`);
  contents.profile = null;
  contents.signals = 0;
  contents.castStats = null;
  contents.captureTimeouts = 0;
}

// main.cjs never sees a NativeImage constructor of its own here; it is injected so this file has
// no hard dependency on Electron and the pure parts stay testable under plain node.
let nativeImage = null;
function setNativeImage(impl) {
  nativeImage = impl;
}

// Synchronous in main.cjs's world, so the shortcut a page installs for `window.print()` lands
// before the page's first script — the same timing the preload's accessor patch buys under
// Electron. See preload.cjs `installPrintShim`.
const PRINT_SHIM = `(() => {
  if (window.__twebPrintShim) return;
  window.__twebPrintShim = true;
  Object.defineProperty(window, "print", {
    configurable: true, writable: true,
    value: function print() { window.dispatchEvent(new CustomEvent("tweb-print-request")); },
  });
})();`;

// Chrome on macOS rubber-bands the top-level page when a wheel pushes past either end, even
// headless. The screencast catches the bounce mid-spring, so each wheel event at an end drew the
// page a few pixels off and back — measured on gestalt and a plain page: ±7 device px every frame
// for as long as the wheel kept coming, which in the pane is the whole page shaking. No feature
// flag turns it off (ElasticOverscroll, ScrollBounce, overscroll-history-navigation and
// smooth scrolling all tried; the bounce was unchanged). `overscroll-behavior: none` on the root
// does, and only the top-level root bounces, so it is set there alone: nested scrollers and frames
// still chain into the page as before.
// Electron's offscreen pages never bounce, so this only brings Chrome in line.
const NO_BOUNCE = `(() => {
  // A frame's root set to none would stop a wheel at the frame's end from scrolling the page.
  if (window.top !== window) return;
  const apply = () => {
    const root = document.documentElement;
    if (!root) return false;
    root.style.setProperty("overscroll-behavior", "none", "important");
    return true;
  };
  if (apply()) return;
  new MutationObserver((_, observer) => { if (apply()) observer.disconnect(); })
    .observe(document, { childList: true });
})();`;

// What Electron's `context-menu` event would have said, read in the isolated world at the
// moment the page's own `contextmenu` fires — after the page had its chance to cancel it.
const CONTEXT_MENU_PROBE = `(() => {
  addEventListener("contextmenu", (event) => {
    // Decided after the page has had the event, in every phase: a page with its own menu cancels
    // it, and then TWeb shows nothing — the rule Chrome follows. Cancelling it here instead (this
    // listener runs first) made every page's own handler see an already-cancelled event.
    setTimeout(() => {
      if (event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      const link = target && target.closest("a[href]");
      const media = target && target.closest("img,video,audio");
      const editable = target && (target.isContentEditable
        || (target.matches && target.matches("input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]),textarea")));
      const selection = String(getSelection() || "");
      const hasSelection = selection.length > 0;
      globalThis.__twebContextMenu && globalThis.__twebContextMenu(JSON.stringify({
        x: event.clientX, y: event.clientY,
        isEditable: Boolean(editable),
        selectionText: selection,
        linkURL: link ? link.href : "",
        linkText: link ? link.textContent.trim() : "",
        srcURL: media ? (media.currentSrc || media.src || "") : "",
        mediaType: media ? (media.tagName.toLowerCase() === "img" ? "image" : media.tagName.toLowerCase()) : "none",
        editFlags: {
          canUndo: Boolean(editable), canRedo: Boolean(editable),
          canCut: Boolean(editable) && hasSelection, canCopy: hasSelection,
          canPaste: Boolean(editable), canSelectAll: true,
        },
        frameURL: location.href,
      }));
    }, 0);
  }, true);
})();`;

// `document.title` as it changes. Chrome sends `Target.targetInfoChanged` per navigation, not per
// title change, so a page that retitles itself — an unread count, a scroll position, a chat's
// "(3) New messages" — kept its first title in the tab list. Electron's `page-title-updated` fires
// on every change; this is that, observed where the title lives. Top frame only: a subframe's
// title is never the tab's.
const TITLE_PROBE = `(() => {
  if (window !== top) return;
  let last = null;
  const report = () => {
    const title = document.title;
    if (title === last) return;
    last = title;
    globalThis.__twebTitle && globalThis.__twebTitle(title);
  };
  const watch = () => {
    report();
    new MutationObserver(report).observe(document.head || document.documentElement,
      { subtree: true, childList: true, characterData: true });
  };
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", watch, { once: true });
  else watch();
})();`;

// Whether this frame is making sound, as Electron's `isCurrentlyAudible` / `media-started-playing`
// / `media-paused` would report it. CDP has no audio state, so the page reports it: a media
// element playing unmuted with volume, or an AudioContext running. Web Audio is caught by wrapping
// the constructor, since a running context is otherwise invisible from outside. The mute TWeb
// applies (`setAudioMuted`) follows the same elements, including ones created after it was set,
// and suspends running AudioContexts. What TWeb muted still counts as audible, as Electron's
// `isCurrentlyAudible()` stays true under its mute: audio focus (audio-focus.cjs) needs to see that
// a silenced tab is playing to give it the speakers back when the person goes to it.
const AUDIO_PROBE = `(() => {
  const media = () => [...document.querySelectorAll("video,audio")];
  const contexts = new Set();
  const Native = window.AudioContext || window.webkitAudioContext;
  if (Native && !Native.__twebWrapped) {
    const Wrapped = function (...args) {
      const context = new Native(...args);
      contexts.add(context);
      context.addEventListener("statechange", () => { muteContext(context); report(); });
      muteContext(context);
      return context;
    };
    Wrapped.prototype = Native.prototype;
    Wrapped.__twebWrapped = true;
    try { window.AudioContext = Wrapped; } catch (error) { void error; }
  }
  // A context running while TWeb's mute is on is suspended and marked, so lifting the mute resumes
  // only what the mute stopped. The page resuming it itself while muted is suspended again.
  function muteContext(context) {
    if (window.__twebMuted && context.state === "running") {
      context.__twebSuspended = true;
      context.suspend().catch(() => {});
    }
  }
  let last = null;
  function report() {
    const playing = media().some((m) => !m.paused && !m.ended && m.readyState > 2);
    const audible = media().some((m) => !m.paused && !m.ended && (!m.muted || m.dataset.twebMuted)
      && m.volume > 0 && m.readyState > 2)
      || [...contexts].some((c) => c.state === "running" || c.__twebSuspended);
    const state = (playing ? 1 : 0) | (audible ? 2 : 0);
    if (state === last) return;
    last = state;
    globalThis.__twebAudio && globalThis.__twebAudio(JSON.stringify({ playing, audible }));
  }
  for (const type of ["play", "playing", "pause", "ended", "volumechange", "emptied"]) {
    addEventListener(type, report, true);
  }
  addEventListener("tweb-mute", (event) => {
    window.__twebMuted = Boolean(event.detail);
    for (const m of media()) {
      if (window.__twebMuted) { if (!m.muted) { m.dataset.twebMuted = "1"; m.muted = true; } }
      else if (m.dataset.twebMuted) { delete m.dataset.twebMuted; m.muted = false; }
    }
    for (const context of contexts) {
      if (window.__twebMuted) muteContext(context);
      else if (context.__twebSuspended) { delete context.__twebSuspended; context.resume().catch(() => {}); }
    }
    report();
  });
  addEventListener("play", (event) => {
    const m = event.target;
    if (window.__twebMuted && m && !m.muted) { m.dataset.twebMuted = "1"; m.muted = true; }
  }, true);
})();`;

class CdpFrame {
  constructor(contents, frameId, sessionId) {
    this.contents = contents;
    this.frameId = frameId;
    this.sessionId = sessionId;
    this.url = "";
    this.parentId = null;
    this.detached = false;
    this.documentPending = false;
    // Execution contexts in this frame: the isolated world the preload lives in, and the page's.
    this.isolatedContextId = null;
    this.mainContextId = null;
  }

  // What `frameKey` reads. A session id plus a frame id is unique across the whole browser, which
  // is what processId + frameToken are under Electron.
  get processId() { return this.sessionId || "root"; }
  get frameToken() { return this.frameId; }
  get parent() { return this.parentId ? this.contents.frames.get(this.parentId) || null : null; }
  get framesInSubtree() {
    const out = [];
    const walk = (id) => {
      for (const frame of this.contents.frames.values()) {
        if (frame.parentId === id && !frame.detached) {
          out.push(frame);
          walk(frame.frameId);
        }
      }
    };
    walk(this.frameId);
    return out;
  }

  isDestroyed() { return this.detached || this.contents.isDestroyed(); }

  session() { return this.contents.sessionFor(this.sessionId); }

  send(channel, ...args) {
    if (this.isDestroyed() || this.isolatedContextId === null) return;
    const expression = `globalThis.__twebReceive && globalThis.__twebReceive(${JSON.stringify(channel)}, ${JSON.stringify(args)})`;
    this.session().send("Runtime.evaluate", { expression, contextId: this.isolatedContextId })
      .catch(() => { /* frame navigated away mid-send; the next preload-ready re-registers it */ });
  }

  executeJavaScript(code, userGesture = false) {
    return this.contents.evaluateIn(this.sessionId, this.mainContextId, code, userGesture);
  }
}

// `webContents.debugger`, over the same connection the engine already holds. main.cjs uses it
// for OOPIF input routing, the file chooser, and DOM queries; all of those are plain CDP, so
// they pass straight through. The child sessions it creates with `Target.setAutoAttach` are the
// ones this engine already auto-attaches, so the announcement is replayed rather than raced.
class CdpDebugger extends EventEmitter {
  constructor(contents) {
    super();
    this.setMaxListeners(0);
    this.contents = contents;
    this.attached = false;
  }

  attach() { this.attached = true; }
  isAttached() { return this.attached; }
  detach() {
    if (!this.attached) return;
    this.attached = false;
    this.emit("detach", {}, "target closed");
  }

  sendCommand(method, params = {}, sessionId = undefined) {
    if (this.contents.isDestroyed()) return Promise.reject(new Error(`${method}: target closed`));
    // The engine already auto-attaches every frame with flatten and replays each child to
    // listeners; a second setAutoAttach from main.cjs would be redundant and, with
    // waitForDebuggerOnStart differing, could leave a frame paused.
    if (method === "Target.setAutoAttach") {
      if (!sessionId) this.contents.replayAttachedFrames(this);
      return Promise.resolve({});
    }
    if (method.startsWith("Input.")) return this.contents.sendInput(method, params, sessionId);
    if (sessionId && sessionId !== this.contents.session.id) return this.contents.connection.send(method, params, sessionId);
    return this.contents.session.send(method, params);
  }

  deliver(method, params, sessionId) {
    if (!this.attached) return;
    // Electron passes the CHILD session's parent as the 4th argument for an attach event, and
    // the session the event came from otherwise.
    this.emit("message", {}, method, params, sessionId === this.contents.session.id ? undefined : sessionId);
  }
}

class CdpNavigationHistory {
  constructor(contents) {
    this.contents = contents;
    this.entries = [];
    this.index = -1;
  }

  async refresh() {
    try {
      const history = await this.contents.session.send("Page.getNavigationHistory");
      this.entries = history.entries || [];
      this.index = history.currentIndex ?? -1;
    } catch (_) { /* target gone */ }
  }

  canGoBack() { return this.index > 0; }
  canGoForward() { return this.index >= 0 && this.index < this.entries.length - 1; }
  goBack() { return this.goToOffset(-1); }
  goForward() { return this.goToOffset(1); }
  goToOffset(offset) {
    const entry = this.entries[this.index + offset];
    if (!entry) return;
    void this.contents.session.send("Page.navigateToHistoryEntry", { entryId: entry.id }).catch(() => {});
  }
}

// The session a tab will have. `new BrowserWindow()` is synchronous and main.cjs talks to the
// webContents on the very next line, but a CDP target takes a round trip to exist. Calls made
// in between wait for the real session; listeners attach to it when it arrives. Nothing is
// dropped and nothing is answered with a fake.
class PendingSession extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    this.real = null;
    this.id = null;
    this.detached = false;
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // Nobody may be awaiting it yet; an unhandled rejection would crash the host.
    this.ready.catch(() => {});
  }

  bind(session) {
    this.real = session;
    this.id = session.id;
    const forward = session.emit.bind(session);
    session.emit = (event, ...args) => {
      forward(event, ...args);
      return this.emit(event, ...args);
    };
    this.resolveReady(session);
  }

  fail(error) {
    this.detached = true;
    this.rejectReady(error);
  }

  send(method, params = {}) {
    if (this.real) return this.real.send(method, params);
    return this.ready.then((session) => session.send(method, params));
  }
}

class CdpWebContents extends EventEmitter {
  constructor(engine, targetId, session, options = {}) {
    super();
    this.setMaxListeners(0);
    this.engine = engine;
    this.connection = engine.connection;
    this.targetId = targetId;
    this.session = session || new PendingSession();
    this.id = nextContentsId++;
    this.destroyed = false;
    this.frames = new Map();
    this.childSessions = new Map();
    this.mainFrameId = null;
    this.title = "";
    this.currentUrl = "about:blank";
    this.loading = false;
    this.zoomFactor = 1;
    this.deviceScaleFactor = options.deviceScaleFactor || 1;
    // The `clip.scale` that brings a capture to the pane's pixel size; 1 at the default zoom. Set
    // by the window's `relayout` (see `zoomLayout` in engine.cjs).
    this.captureScale = 1;
    this.viewport = { width: options.width || 800, height: options.height || 600 };
    this.frameRate = 30;
    this.painting = true;
    // The target window's state as last set; see `hiddenWindowState`.
    this.windowState = "normal";
    this.windowStateChain = Promise.resolve();
    this.audioMuted = false;
    this.audible = false;
    this.playing = false;
    this.audibleFrames = new Set();
    this.playingFrames = new Set();
    this.userAgentOverride = null;
    this.defaultUserAgent = null;
    this.windowOpenHandler = null;
    this.debugger = new CdpDebugger(this);
    // How this engine departs from Electron; each name is explained in engine-capabilities.cjs.
    this.capabilities = declareCapabilities({
      // Chrome's input router hit-tests a root-session `Input.dispatchMouseEvent` across the whole
      // frame tree, out-of-process frames and whatever the parent draws over them included, and
      // moves focus with it — measured: a root click over the claude.ai artifact iframe opened a
      // `<details>` inside it and left `hasFocus()` true there. Electron's box routing, applied
      // here, sent each click on the artifact page's share menu into the iframe underneath it.
      hitTestsFrames: true,
      keepsSizeInStandby: true,
      // CDP has no synchronous "focused frame"; `focusedFrame` below is the main frame.
      focusedFrameIsMainOnly: true,
      // `evaluateIn` throws the page's exception description.
      reportsScriptExceptions: true,
      // input.cjs sends each key as `Input.dispatchKeyEvent` with its commands.
      keyEventsRunEditCommands: true,
      grantsPermissionsAhead: true,
      // cdp/sign-in-block.cjs
      blocksGoogleSignIn: true,
      inspectorName: "DevTools",
    });
    this.navigationHistory = new CdpNavigationHistory(this);
    this.keys = new KeySequencer((params) => this.dispatchKey(params));
    this.keyFlushQueued = false;
    this.capture = { inFlight: 0, dirty: false, lastAt: 0, timer: null, screencast: false };
    this.frameFind = new FrameFind(() => this.findFrames(), (result) => this.emit("found-in-page", {}, result));
    // The drag Chrome handed back instead of starting one natively: `Input.dragIntercepted`'s
    // data, kept until the button is released. See `dragInput`.
    this.interceptedDrag = null;
    this.interceptedDragEntered = false;
  }

  // --- lifecycle -------------------------------------------------------------------------

  async initialize(targetId, realSession) {
    if (realSession) {
      this.targetId = targetId;
      this.session.bind(realSession);
    }
    const session = this.session;
    session.on("Page.frameNavigated", (params) => this.onFrameNavigated(params.frame, session.id));
    session.on("Page.frameAttached", (params) => this.onFrameAttached(params, session.id));
    session.on("Page.frameDetached", (params) => this.onFrameDetached(params));
    session.on("Page.frameStartedNavigating", (params) => this.onFrameStartedNavigating(params, session.id));
    session.on("Page.frameStartedLoading", (params) => this.onFrameStartedLoading(params, session.id));
    session.on("Page.frameStoppedLoading", (params) => this.onFrameStoppedLoading(params));
    session.on("Page.navigatedWithinDocument", (params) => this.onNavigatedWithinDocument(params));
    session.on("Page.domContentEventFired", () => this.emit("dom-ready", {}));
    session.on("Page.loadEventFired", () => this.onLoad());
    session.on("Page.screencastFrame", (params) => this.onScreencastFrame(params));
    session.on("Page.fileChooserOpened", (params) => this.debugger.deliver("Page.fileChooserOpened", params, session.id));
    session.on("Page.javascriptDialogOpening", (params) => this.onDialog(params, session.id));
    session.on("Page.downloadWillBegin", (params) => this.engine.onDownloadWillBegin(this, params));
    session.on("Page.windowOpen", (params) => this.onWindowOpen(params));
    session.on("Runtime.executionContextCreated", (params) => this.onContextCreated(params.context, session.id));
    session.on("Runtime.executionContextsCleared", () => this.onContextsCleared(session.id));
    session.on("Runtime.bindingCalled", (params) => this.onBinding(params, session.id));
    session.on("Runtime.consoleAPICalled", (params) => this.onConsole(params));
    session.on("Runtime.exceptionThrown", (params) => this.onException(params));
    session.on("Target.attachedToTarget", (params) => this.onChildAttached(params, session.id));
    session.on("Target.detachedFromTarget", (params) => this.onChildDetached(params, session.id));
    session.on("Input.dragIntercepted", (params) => {
      this.interceptedDrag = params.data || null;
      this.interceptedDragEntered = false;
    });
    session.on("Inspector.targetCrashed", () => this.emit("render-process-gone", {}, { reason: "crashed", exitCode: -1 }));
    session.on("Network.requestWillBeSent", (params) => this.engine.onRequest(this, params));
    session.on("Network.responseReceived", (params) => this.engine.onResponse(this, params));
    session.on("Network.loadingFailed", (params) => this.engine.onRequestFailed(this, params));
    session.on("detached", () => this.destroy());

    await this.prepareSession(session, true);
    this.initialized = true;
    const tree = await session.send("Page.getFrameTree");
    this.registerTree(tree.frameTree, null, session.id);
    try {
      const version = await session.send("Runtime.evaluate", { expression: "navigator.userAgent", returnByValue: true });
      this.defaultUserAgent = this.engine.userAgent || version.result?.value || null;
    } catch (_) { /* filled in lazily */ }
    await this.applyMetrics();
    await this.startScreencast();
  }

  // Everything a session needs before its page runs a line: the preload in its isolated world,
  // the binding into that world, the print shim in the main world, and auto-attach for frames
  // below it. Root and child sessions alike — an OOPIF is a page as far as the preload goes.
  async prepareSession(session, root) {
    const calls = [
      session.send("Page.enable"),
      session.send("Runtime.enable"),
      session.send("Runtime.addBinding", { name: BINDING_NAME, executionContextName: WORLD_NAME }),
      session.send("Runtime.addBinding", { name: "__twebContextMenu", executionContextName: WORLD_NAME }),
      session.send("Runtime.addBinding", { name: "__twebTitle", executionContextName: WORLD_NAME }),
      // Unscoped: the audio probe runs in the page's own world. It carries one bit of state the
      // page could forge only about itself.
      session.send("Runtime.addBinding", { name: "__twebAudio" }),
      session.send("Page.addScriptToEvaluateOnNewDocument", { source: PRINT_SHIM, runImmediately: true }),
      session.send("Page.addScriptToEvaluateOnNewDocument", {
        source: preloadScript(), worldName: WORLD_NAME, runImmediately: true,
      }),
      session.send("Page.addScriptToEvaluateOnNewDocument", {
        source: CONTEXT_MENU_PROBE, worldName: WORLD_NAME, runImmediately: true,
      }),
      session.send("Page.addScriptToEvaluateOnNewDocument", {
        source: TITLE_PROBE, worldName: WORLD_NAME, runImmediately: true,
      }),
      session.send("Page.addScriptToEvaluateOnNewDocument", {
        source: NO_BOUNCE, worldName: WORLD_NAME, runImmediately: true,
      }),
      // The main world, not the isolated one: AudioContext has to be wrapped where the page
      // constructs it, and media mute has to touch the elements the page holds.
      session.send("Page.addScriptToEvaluateOnNewDocument", { source: AUDIO_PROBE, runImmediately: true }),
      session.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
    ];
    // Every session, child frames and workers included: a frame left on the headless string is a
    // request a site can still refuse. See `browserUserAgent` in engine.cjs for why.
    const userAgent = this.userAgentOverride || this.engine.userAgent;
    if (userAgent) calls.push(session.send("Emulation.setUserAgentOverride", { userAgent }));
    if (root) {
      calls.push(
        session.send("Network.enable"),
        session.send("Page.setInterceptFileChooserDialog", { enabled: true }),
        session.send("Page.setLifecycleEventsEnabled", { enabled: true }),
        // A pane is never "hidden" in Chrome's sense, even though no Chrome window is on screen.
        session.send("Emulation.setFocusEmulationEnabled", { enabled: true }),
        // A drag of a link, an image or a selection starts the OS drag session in Chrome's
        // browser process, headless or not, and macOS puts the drag image in a window of its own at
        // the dragging level (500) over every app. A release that arrives over CDP rather than from
        // the OS does not end that session, so the image stayed on screen above the terminal —
        // observed: the engine Chrome holding a level-500 window spanning both displays, with a
        // Platform Portal link's title and URL in it, after a left-button drag on that tab. Nothing
        // tweb redraws reaches it: not a reload, a tab switch, or the pane's frames, which are
        // terminal images under it. `Input.cancelDragging` afterwards was accepted and did not
        // remove it. Intercepted, Chrome starts no OS drag and hands the data back instead
        // (`Input.dragIntercepted`); the drag is then finished on the page with
        // `Input.dispatchDragEvent` (see `dragInput`), so drag-and-drop on the page still works.
        session.send("Input.setInterceptDrags", { enabled: true }),
        session.send("Browser.setDownloadBehavior", {
          behavior: "allowAndName", downloadPath: this.engine.downloadDirectory(), eventsEnabled: true,
        }).catch(() => {}),
      );
    }
    const results = await Promise.allSettled(calls);
    for (const result of results) {
      if (result.status === "rejected" && this.engine.debug) {
        console.error(`tweb: cdp prepare ${result.reason?.message || result.reason}`);
      }
    }
    // A page that existed before the scripts were registered never ran them.
    if (root) {
      await session.send("Page.createIsolatedWorld", { frameId: this.targetId, worldName: WORLD_NAME }).catch(() => {});
    }
  }

  // Mouse coordinates, corrected for a Chrome defect measured on this engine and nowhere else.
  //
  // Once a tab has been both screencast and captured at device scale — which is exactly how this
  // engine paints — Chrome routes `Input.dispatchMouseEvent` as if its coordinates were device
  // pixels: every point lands at (x, y) / deviceScaleFactor. Measured: a click at CSS (48,160)
  // arrived at (24,80) on a dsf-2 tab and at (30,100) on a dsf-1.6 one, moves skewed identically,
  // and the page's own layout, devicePixelRatio and screenshots stayed correct throughout. Turning
  // off either the screencast or the captures cures it; re-sending the override, resizing the
  // window, a second input session, serialising captures and pausing the screencast around each
  // capture did not. Coordinates pre-multiplied by the skew landed exactly, including far down the
  // page — so the skew is measured rather than assumed, and undone.
  //
  // The measurement is one `mouseMoved` at a known point, read back by a listener in the preload's
  // isolated world. It is taken before the first pointer event after anything that can change the
  // skew (navigation, a metrics change), and re-checked every few seconds of pointer use, because
  // the defect can begin after the tab has already been used. Only 1 or the current
  // deviceScaleFactor are accepted: anything else is a probe that missed, and leaves input as is.
  //
  // The same probe reads Chrome's own zoom: one saved for the site in the engine's profile (a
  // Cmd-minus in a Chrome that shares it), or its default zoom. It multiplies the page's
  // `devicePixelRatio` and widens its CSS viewport, while the pane's point is turned into CSS
  // pixels with this engine's zoom alone (`scaleMouse`). On platform-portal, saved at 50%, the
  // viewport was 1595 CSS px against the 797 assumed, and every click landed at half its point —
  // on a page that is one big iframe, never on what was under the pointer; `f`, which aims at an
  // element, still worked. Chrome itself reads `Input.dispatchMouseEvent` in true CSS pixels at
  // any zoom (measured, top frame and a same-origin iframe), so the point is divided by the zoom.
  invalidateInputScale() {
    this.inputScale = null;
  }

  // Chrome's own zoom from the page's `devicePixelRatio`: the emulated scale is always the
  // browser's (`zoomLayout` in engine.cjs), so anything else on top is Chrome's zoom. 1 when the
  // ratio is missing or not a plausible zoom (Chrome's range is 25%-500%).
  browserZoomFrom(devicePixelRatio) {
    const dsf = this.deviceScaleFactor || 1;
    const zoom = Number(devicePixelRatio) / dsf;
    if (!Number.isFinite(zoom) || zoom < 0.2 || zoom > 5.5) return 1;
    return Math.abs(zoom - 1) < 0.01 ? 1 : zoom;
  }

  async measureInputScale() {
    const frame = this.mainFrame;
    if (!frame || frame.isolatedContextId === null) return 1;
    const probe = { x: 17, y: 13 };
    try {
      await this.evaluateIn(this.session.id, frame.isolatedContextId, `(() => {
        globalThis.__twebProbe = null;
        if (!globalThis.__twebProbeArmed) {
          globalThis.__twebProbeArmed = true;
          addEventListener("mousemove", (e) => { globalThis.__twebProbe = [e.clientX, e.clientY]; }, true);
        }
      })()`);
      await this.session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: probe.x, y: probe.y, button: "none" });
      const answer = await this.evaluateIn(this.session.id, frame.isolatedContextId,
        "({ seen: globalThis.__twebProbe, devicePixelRatio })");
      const browserZoom = this.browserZoomFrom(answer?.devicePixelRatio);
      if (browserZoom !== (this.browserZoom || 1)) {
        console.error(`tweb: chrome zoom ${browserZoom.toFixed(3)} on this tab (devicePixelRatio `
          + `${answer?.devicePixelRatio}, emulated ${this.deviceScaleFactor}); mouse points follow it`);
      }
      this.browserZoom = browserZoom;
      const seen = answer?.seen;
      if (!Array.isArray(seen) || !(seen[0] > 0)) return this.inputScale || 1;
      const ratio = probe.x / seen[0];
      const dsf = this.deviceScaleFactor || 1;
      // The skew is a ratio between two scales Chrome mixes up: the emulated one (the override's
      // `deviceScaleFactor`, zoom included) and the browser's own — 1 for a headless window, or
      // the pane's scale once `--force-device-scale-factor` sets it (see `chromeArgs`). Measured
      // with it forced to 2 under an emulated 1.6: clicks landed at 1.25x, a ratio of 0.8, which
      // a list of only 1 and the emulated scale rejected as a missed probe. Anything else still is.
      const real = this.engine.browserScale || this.engine.scaleFactor || 1;
      const candidates = [1, dsf, dsf / real, real / dsf];
      const match = candidates.find((value) => Math.abs(ratio - value) < 0.06 * Math.max(1, value));
      const scale = match ?? (this.inputScale || 1);
      // Logged whether or not debugging is on. The emulated scale is kept at the browser's (see
      // `zoomLayout` in engine.cjs), and with the two equal no skew has been measured; one here
      // means that invariant broke somewhere. Corrected silently, the last such break showed only
      // as clicks that sometimes did nothing.
      if (scale !== 1 && this.inputScale !== scale) {
        this.inputSkews = (this.inputSkews || 0) + 1;
        console.error(`tweb: chrome input skew ${(1 / scale).toFixed(3)} measured, correcting `
          + `(emulated ${this.deviceScaleFactor}, browser ${real})`);
      }
      return scale;
    } catch (_) {
      return this.inputScale || 1;
    }
  }

  // The scale to multiply mouse coordinates by, measured when stale. Concurrent callers share one
  // measurement, and pointer events queue behind it so their order is kept.
  inputScaleReady(fresh = false) {
    const now = Date.now();
    // Never mid-drag: the probe is a buttonless move, and it would end the drag on the page.
    if (this.inputScale && !fresh
      && (this.pointerHeld || now - this.inputScaleAt < INPUT_SCALE_RECHECK_MS)) {
      return Promise.resolve(this.inputScale);
    }
    if (!this.inputScaleProbe) {
      this.inputScaleProbe = this.measureInputScale().then((scale) => {
        this.inputScale = scale;
        this.inputScaleAt = Date.now();
        this.inputScaleProbe = null;
        return scale;
      });
    }
    return this.inputScaleProbe;
  }

  // Every `Input.*` for the top frame goes through here, in order. Mouse events are scaled; keys
  // wait their turn behind any pointer event still queued so a click-then-type is not reordered.
  // An out-of-process frame's session is a different widget and is sent to directly.
  //
  // The queue holds an event only until it is WRITTEN, not until Chrome answers it. Chrome
  // answers `Input.dispatchKeyEvent` once the renderer has run the page's handlers for it, so
  // holding the queue for the answer let one key out per round trip: on a page whose main thread
  // was busy for 300ms, keys typed 30ms apart were still arriving ~300ms late twenty keys later,
  // where Electron had drained the same backlog after eight. Order does not need the answer —
  // the commands go out on one socket in order, and Chrome hands them to the widget in that
  // order. What does need waiting is a mouse event's scale probe, and that is awaited here.
  sendInput(method, params, sessionId = undefined) {
    if (sessionId && sessionId !== this.session.id) return this.connection.send(method, params, sessionId);
    if (method === "Input.dispatchMouseEvent") {
      if (params.type === "mousePressed") this.pointerHeld = true;
      else if (params.type === "mouseReleased" || (params.type === "mouseMoved" && !params.buttons)) this.pointerHeld = false;
    }
    // Returns Chrome's answer boxed in an array: an async function returning the bare promise
    // would adopt it, and the queue below would wait for the answer after all.
    const send = async () => {
      if (method !== "Input.dispatchMouseEvent") return [this.session.send(method, params)];
      // A press is measured afresh, whatever the cache says. The skew comes and goes while the tab
      // is in use, and a press is where landing short shows: measured in a real tmux pane at dsf
      // 1.6, the fourth of four clicks landed at (106,260) instead of (177,442) — 1/1.6 of the way —
      // within the cache's three seconds, putting the caret a dozen lines from where the user
      // clicked. The moves of a drag keep the press's value (see `pointerHeld`).
      const skew = await this.inputScaleReady(params.type === "mousePressed");
      // See `browserZoomFrom`: the point is in CSS pixels of this engine's zoom, the page's are
      // Chrome's zoom smaller again.
      const scale = skew / (this.browserZoom || 1);
      const sent = { ...params, x: params.x * scale, y: params.y * scale };
      const drag = this.dragInput(sent);
      if (drag) return [this.session.send("Input.dispatchDragEvent", drag)];
      // Wheel distance is in DIPs on Electron, where zoom is the browser's own and Chromium turns
      // DIPs into CSS pixels itself. Here zoom is an emulated scale with no such step, so a notch
      // scrolled a fifth less at the default 0.8 — measured 300px against Electron's 375 for three.
      if (params.type === "mouseWheel") {
        const zoom = this.zoomFactor || 1;
        sent.deltaX = (params.deltaX || 0) / zoom;
        sent.deltaY = (params.deltaY || 0) / zoom;
      }
      return [this.session.send(method, sent)];
    };
    // `written` settles as soon as `send` has put the command on the socket.
    const written = (this.inputQueue || Promise.resolve()).then(send, send);
    this.inputQueue = written.catch(() => {});
    return written.then(([answer]) => answer);
  }

  // The drag event a mouse event stands for while an intercepted drag is live, or null to send the
  // mouse event as it is. A held move is `dragOver`, the release is `drop`, and a move with no
  // button (the release was lost) is `dragCancel`; each of the last two ends the drag. Read
  // after scaling, so the point is the one the mouse event would have used.
  dragInput(params) {
    const data = this.interceptedDrag;
    if (!data) return null;
    const point = { x: params.x, y: params.y, modifiers: params.modifiers || 0, data };
    if (params.type === "mouseMoved" && params.buttons) {
      // The page sees the drag arrive before it moves, as with a real one.
      const type = this.interceptedDragEntered ? "dragOver" : "dragEnter";
      this.interceptedDragEntered = true;
      return { type, ...point };
    }
    if (params.type === "mouseReleased") {
      this.interceptedDrag = null;
      return { type: "drop", ...point };
    }
    if (params.type === "mouseMoved" || params.type === "mousePressed") {
      this.interceptedDrag = null;
      return { type: "dragCancel", ...point };
    }
    return null;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const key of ["timer", "castTimer", "settleTimer", "graceTimer"]) {
      if (this.capture[key]) clearTimeout(this.capture[key]);
    }
    this.debugger.detach();
    this.emit("destroyed");
  }

  isDestroyed() { return this.destroyed; }

  sessionFor(sessionId) {
    return !sessionId || sessionId === this.session.id ? this.session : this.childSessions.get(sessionId) || this.session;
  }

  // --- frames ----------------------------------------------------------------------------

  registerTree(node, parentId, sessionId) {
    const frame = this.ensureFrame(node.frame.id, sessionId);
    frame.url = node.frame.url + (node.frame.urlFragment || "");
    frame.parentId = parentId;
    if (!parentId) {
      this.mainFrameId = node.frame.id;
      this.currentUrl = frame.url;
    }
    for (const child of node.childFrames || []) this.registerTree(child, node.frame.id, sessionId);
  }

  ensureFrame(frameId, sessionId) {
    let frame = this.frames.get(frameId);
    if (!frame) {
      frame = new CdpFrame(this, frameId, sessionId);
      this.frames.set(frameId, frame);
      if (frameId !== this.targetId) this.emit("frame-created", {}, { frame });
    } else if (sessionId && frame.sessionId !== sessionId) {
      // A frame moving into its own process: the OOPIF session now owns it.
      frame.sessionId = sessionId;
      frame.isolatedContextId = null;
      frame.mainContextId = null;
    }
    frame.detached = false;
    return frame;
  }

  get mainFrame() { return this.frames.get(this.mainFrameId || this.targetId) || null; }

  get focusedFrame() { return this.mainFrame; }

  onFrameAttached(params, sessionId) {
    const frame = this.ensureFrame(params.frameId, sessionId);
    frame.parentId = params.parentFrameId || null;
  }

  // A frame that commits a new document has no children yet: the old document's iframes went with
  // it. Chrome does not say so — measured on a reload, `frameNavigated` for the main frame and then
  // `frameAttached` for the new iframe, with no `frameDetached` for the old one — so the old ones
  // stayed in `frames` forever. Each was still asked in every `f` round and never answered: a page
  // with one iframe asked 42 frames after 40 reloads, every `f` waited out HINT_ROUND_WAIT_MS, and
  // a round whose main frame was slower than the cap closed with no badges at all.
  //
  // The children of a committed frame arrive after its `frameNavigated`, so this never removes a
  // frame that belongs to the new document. A same-document navigation does not come through here.
  dropChildFrames(parentId) {
    for (const child of [...this.frames.values()]) {
      if (child.parentId !== parentId || child.frameId === parentId) continue;
      this.dropChildFrames(child.frameId);
      child.detached = true;
      this.frames.delete(child.frameId);
    }
  }

  onFrameDetached(params) {
    // "swap" means the frame moved to another process and lives on under a new session.
    if (params.reason === "swap") return;
    const frame = this.frames.get(params.frameId);
    if (!frame) return;
    frame.detached = true;
    this.frames.delete(params.frameId);
  }

  // Only this event says whether a new document is coming. Chrome sends `frameStartedLoading` for
  // `history.pushState` and hash changes too (measured: frameStartedLoading → navigatedWithinDocument
  // → frameStoppedLoading, with no frameStartedNavigating), so the kind is remembered here and read
  // when loading starts.
  onFrameStartedNavigating(params, sessionId) {
    const frame = this.ensureFrame(params.frameId, sessionId);
    frame.documentPending = params.navigationType === "differentDocument";
  }

  onFrameStartedLoading(params, sessionId) {
    const frame = this.ensureFrame(params.frameId, sessionId);
    const isMainFrame = !frame.parentId;
    if (isMainFrame) {
      this.loading = true;
      this.emit("did-start-loading", {});
    }
    // Reported as a new document every time, a pushState made main.cjs drop the main frame from
    // its ready set; the preload, which a same-document navigation does not reload, never
    // registered again, and every agent request after it (snapshot, query, `tweb wait`) went
    // unanswered — measured on SAP Concur, a React SPA.
    const isSameDocument = !frame.documentPending;
    frame.documentPending = false;
    // main.cjs prunes per-frame readiness here; the frame object it gets must be the live one.
    this.emit("did-start-navigation", {
      url: frame.url, isSameDocument, isMainFrame, frame,
    });
  }

  onFrameStoppedLoading(params) {
    const frame = this.frames.get(params.frameId);
    if (frame && !frame.parentId) {
      this.loading = false;
      this.emit("did-stop-loading", {});
    }
  }

  onFrameNavigated(cdpFrame, sessionId) {
    const frame = this.ensureFrame(cdpFrame.id, sessionId);
    this.dropChildFrames(frame.frameId);
    frame.url = cdpFrame.url + (cdpFrame.urlFragment || "");
    frame.parentId = cdpFrame.parentId || (sessionId !== this.session.id ? frame.parentId : null);
    if (!cdpFrame.parentId && sessionId === this.session.id) {
      this.invalidateInputScale();
      this.mainFrameId = cdpFrame.id;
      this.currentUrl = frame.url;
      this.title = "";
      void this.navigationHistory.refresh();
      // Chrome reports a load failure by navigating to an error page whose url is the one that
      // failed; `unreachableUrl` is set when that happened.
      if (cdpFrame.unreachableUrl) {
        this.emit("did-fail-load", {}, -2, "ERR_FAILED", cdpFrame.unreachableUrl, true);
        return;
      }
      this.emit("did-navigate", {}, frame.url, 200, "OK");
      void this.refreshTitle();
    }
  }

  onNavigatedWithinDocument(params) {
    const frame = this.frames.get(params.frameId);
    if (!frame) return;
    frame.url = params.url;
    const isMainFrame = !frame.parentId;
    if (isMainFrame) {
      this.currentUrl = params.url;
      void this.navigationHistory.refresh();
    }
    this.emit("did-navigate-in-page", {}, params.url, isMainFrame);
  }

  async onLoad() {
    await this.navigationHistory.refresh();
    await this.refreshTitle();
    this.emit("did-finish-load", {});
  }

  // The title as the page has set it, read back once a load finishes. A document with no
  // <title> has an empty one, which is what Electron reports too.
  async refreshTitle() {
    try {
      const title = String(await this.evaluateIn(this.session.id, this.mainFrame?.mainContextId, "document.title") || "");
      if (title && title !== this.title) {
        this.title = title;
        this.engine.windowFor(this)?.emit("page-title-updated", {}, title, true);
      }
    } catch (_) { /* navigated again before the read */ }
  }

  onContextCreated(context, sessionId) {
    const frameId = context.auxData?.frameId;
    if (!frameId) return;
    const frame = this.ensureFrame(frameId, sessionId);
    if (context.name === WORLD_NAME) frame.isolatedContextId = context.id;
    else if (context.auxData?.isDefault) frame.mainContextId = context.id;
  }

  onContextsCleared(sessionId) {
    for (const frame of this.frames.values()) {
      if (frame.sessionId === sessionId) {
        frame.isolatedContextId = null;
        frame.mainContextId = null;
      }
    }
  }

  frameForContext(contextId, sessionId) {
    for (const frame of this.frames.values()) {
      if (frame.sessionId === sessionId && (frame.isolatedContextId === contextId || frame.mainContextId === contextId)) {
        return frame;
      }
    }
    return null;
  }

  // --- child sessions (OOPIFs, workers) ----------------------------------------------------

  async onChildAttached(params, parentSessionId) {
    const info = params.targetInfo || {};
    const child = this.connection.session(params.sessionId);
    if (info.type === "iframe") {
      this.childSessions.set(params.sessionId, child);
      this.attachedFrames.set(params.sessionId, { params, parentSessionId });
      child.on("Page.frameNavigated", (p) => this.onFrameNavigated(p.frame, child.id));
      child.on("Page.frameAttached", (p) => this.onFrameAttached(p, child.id));
      child.on("Page.frameDetached", (p) => this.onFrameDetached(p));
      child.on("Runtime.executionContextCreated", (p) => this.onContextCreated(p.context, child.id));
      child.on("Runtime.executionContextsCleared", () => this.onContextsCleared(child.id));
      child.on("Runtime.bindingCalled", (p) => this.onBinding(p, child.id));
      child.on("Runtime.consoleAPICalled", (p) => this.onConsole(p));
      child.on("Target.attachedToTarget", (p) => this.onChildAttached(p, child.id));
      child.on("Target.detachedFromTarget", (p) => this.onChildDetached(p, child.id));
      child.on("Page.javascriptDialogOpening", (p) => this.onDialog(p, child.id));
      const frame = this.ensureFrame(info.targetId, child.id);
      frame.url = info.url || frame.url;
      await this.prepareSession(child, false);
      // The frame's place in the tree: the session that announced it owns its parent document.
      try {
        const tree = await child.send("Page.getFrameTree");
        const root = this.frames.get(tree.frameTree.frame.id);
        if (root && tree.frameTree.frame.parentId) root.parentId = tree.frameTree.frame.parentId;
        for (const sub of tree.frameTree.childFrames || []) this.registerTree(sub, tree.frameTree.frame.id, child.id);
      } catch (_) { /* gone already */ }
    }
    await child.send("Runtime.runIfWaitingForDebugger").catch(() => {});
    if (info.type === "iframe") this.debugger.deliver("Target.attachedToTarget", params, parentSessionId);
  }

  get attachedFrames() {
    if (!this._attachedFrames) this._attachedFrames = new Map();
    return this._attachedFrames;
  }

  onChildDetached(params, parentSessionId) {
    this.childSessions.delete(params.sessionId);
    this.attachedFrames.delete(params.sessionId);
    this.connection.dropSession(params.sessionId);
    for (const frame of this.frames.values()) {
      if (frame.sessionId === params.sessionId) frame.detached = true;
    }
    this.debugger.deliver("Target.detachedFromTarget", params, parentSessionId);
  }

  replayAttachedFrames(debuggerInstance) {
    for (const { params, parentSessionId } of this.attachedFrames.values()) {
      setImmediate(() => debuggerInstance.deliver("Target.attachedToTarget", params, parentSessionId));
    }
  }

  // --- preload IPC -----------------------------------------------------------------------

  onBinding(params, sessionId) {
    const frame = this.frameForContext(params.executionContextId, sessionId);
    if (params.name === "__twebContextMenu") {
      let menu;
      try { menu = JSON.parse(params.payload); } catch (_) { return; }
      void this.contextMenuParams(menu, frame).then((resolved) => this.emit("context-menu", {}, resolved));
      return;
    }
    if (params.name === "__twebAudio") {
      let state;
      try { state = JSON.parse(params.payload); } catch (_) { return; }
      const key = frame ? frame.frameId : sessionId;
      if (state.audible) this.audibleFrames.add(key);
      else this.audibleFrames.delete(key);
      const wasPlaying = this.playing;
      if (state.playing) this.playingFrames.add(key);
      else this.playingFrames.delete(key);
      this.playing = this.playingFrames.size > 0;
      const wasAudible = this.audible;
      this.audible = this.audibleFrames.size > 0;
      if (this.audible !== wasAudible && !this.painting) void this.syncWindowState();
      if (this.playing && !wasPlaying) this.emit("media-started-playing", {});
      else if (!this.playing && wasPlaying) this.emit("media-paused", {});
      return;
    }
    if (params.name === "__twebTitle") {
      if (sessionId !== this.session.id || !frame || frame.parentId) return;
      const title = String(params.payload || "");
      if (title && title !== this.title) {
        this.title = title;
        this.engine.windowFor(this)?.emit("page-title-updated", {}, title, true);
      }
      return;
    }
    if (params.name !== BINDING_NAME) return;
    let message;
    try { message = JSON.parse(params.payload); } catch (_) { return; }
    if (!frame) return;
    if (message.kind === "ipc") {
      // The fields of Electron's IpcMainEvent main.cjs reads. `reply` answers the frame that
      // sent the message, which is what Electron's does.
      this.engine.ipcMain.deliver(message.channel, {
        sender: this,
        senderFrame: frame,
        frameId: frame.frameId,
        processId: frame.processId,
        reply: (channel, ...args) => frame.send(channel, ...args),
      }, message.args || []);
    } else if (message.kind === "main-eval") {
      frame.executeJavaScript(message.code, false)
        .then((value) => frame.send("\u0000eval", message.id, null, value))
        .catch((error) => frame.send("\u0000eval", message.id, String(error?.message || error)));
    }
  }

  // Electron reports context-menu coordinates in the top frame's window space; a subframe's
  // `clientX` is in its own. The offset is the frame's box in the top page, which only the
  // top page can measure — the same problem main.cjs solves for hints.
  async contextMenuParams(menu, frame) {
    const zoom = this.zoomFactor || 1;
    let x = menu.x;
    let y = menu.y;
    if (frame && frame.parentId && frame.sessionId !== this.session.id) {
      try {
        const owner = await this.session.send("DOM.getFrameOwner", { frameId: frame.frameId });
        const box = await this.session.send("DOM.getBoxModel", { backendNodeId: owner.backendNodeId });
        x += box.model.content[0];
        y += box.model.content[1];
      } catch (_) { /* best effort; the menu still opens, slightly off */ }
    }
    return { ...menu, x: Math.round(x * zoom), y: Math.round(y * zoom) };
  }

  async evaluateIn(sessionId, contextId, code, userGesture = false) {
    const session = this.sessionFor(sessionId);
    const params = {
      expression: String(code),
      awaitPromise: true,
      returnByValue: true,
      userGesture: Boolean(userGesture),
    };
    if (contextId !== null && contextId !== undefined) params.contextId = contextId;
    const result = await session.send("Runtime.evaluate", params);
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(description || "evaluation failed");
    }
    return result.result?.value;
  }

  onConsole(params) {
    const levels = { debug: 0, log: 1, info: 1, warning: 2, warn: 2, error: 3 };
    const message = (params.args || []).map((arg) => (arg.value !== undefined ? String(arg.value) : arg.description || "")).join(" ");
    const frame = params.stackTrace?.callFrames?.[0];
    this.emit("console-message", {
      level: params.type === "warning" ? "warning" : params.type === "error" ? "error" : params.type === "debug" ? "debug" : "info",
      message,
      lineNumber: frame?.lineNumber ?? 0,
      sourceId: frame?.url || "",
    }, levels[params.type] ?? 1, message, frame?.lineNumber ?? 0, frame?.url || "");
  }

  onException(params) {
    const details = params.exceptionDetails || {};
    const message = details.exception?.description || details.text || "Uncaught exception";
    this.emit("console-message", {
      level: "error", message, lineNumber: details.lineNumber ?? 0, sourceId: details.url || "",
    }, 3, message, details.lineNumber ?? 0, details.url || "");
  }

  // A JavaScript dialog in a pane has nowhere to appear. Electron's offscreen window answers
  // them itself (alert -> dismissed, confirm -> false); Chrome waits forever for an answer
  // that never comes, freezing the page. So: answered the way Electron would, and logged.
  onDialog(params, sessionId) {
    const accept = params.type === "beforeunload";
    if (this.engine.debug) console.error(`tweb: dialog ${params.type} "${params.message}" -> ${accept ? "accept" : "dismiss"}`);
    void this.sessionFor(sessionId).send("Page.handleJavaScriptDialog", { accept }).catch(() => {});
  }

  // --- window.open -----------------------------------------------------------------------

  setWindowOpenHandler(handler) { this.windowOpenHandler = handler; }

  // Chrome makes the new target itself; `Page.windowOpen` only reports it. So `deny` means
  // closing what Chrome already opened, and `allow` means adopting it — the same two outcomes
  // main.cjs's handler picks between, in the opposite order of events.
  onWindowOpen(params) {
    const features = (params.windowFeatures || []).join(",");
    const disposition = params.userGesture === false && !features ? "foreground-tab"
      : features ? "new-window" : "foreground-tab";
    this.engine.pendingOpens.push({
      opener: this,
      url: params.url,
      disposition,
      decision: this.windowOpenHandler
        ? this.windowOpenHandler({ url: params.url, frameName: params.windowName, features, disposition })
        : { action: "allow" },
    });
  }

  // --- rendering -------------------------------------------------------------------------

  // Not before `initialize` has finished: the override is per session, and the session is the
  // one being set up.
  //
  // A `captureScreenshot` in flight undoes it. Chrome takes the shot under the metrics it had when
  // the shot began and puts them back when it is done, over any override sent meanwhile — measured
  // on a pane resized while a video played: with no capture in flight the new size held 16 times
  // in 16, with one in flight the page was back at the old size within 100ms 5 times in 5, and
  // every capture after it came out at the old size and was dropped, so the pane stopped. A video
  // keeps a capture in flight almost all the time. So the override is sent again once the
  // captures in flight have finished (see `pumpCapture`).
  async applyMetrics() {
    if (!this.initialized) return;
    this.invalidateInputScale();
    const { width, height } = this.viewport;
    if (width < 1 || height < 1) return;
    if (this.capture.inFlight > 0) this.capture.metricsBehind = true;
    await this.session.send("Emulation.setDeviceMetricsOverride", {
      width: Math.round(width),
      height: Math.round(height),
      deviceScaleFactor: this.deviceScaleFactor,
      mobile: false,
      // Hides the page from `screen.width` being Chrome's idea of a headless display.
      screenWidth: Math.round(width),
      screenHeight: Math.round(height),
    }).catch(() => {});
    await this.fitWindowToViewport();
    this.invalidate();
  }

  // The headless window, sized so its page area equals the emulated viewport.
  //
  // The metrics override sets the page's layout and `captureScreenshot`'s output, but once the
  // window has been resized — and `captureScreenshot` resizes it — the screencast draws the
  // window's page area instead (measured: override 810x840, window 810x840 → screencast 810x753;
  // window 2000x2000 → 2000x1913). Stretched to the pane, those frames magnified and squashed the
  // page, and alternating with the correctly sized captures they made the pane look like it was
  // zooming in and out on every scroll. The window is therefore sized to viewport + browser frame,
  // the frame being read off the window's bounds against the page area a screencast frame reports,
  // and re-fitted whenever a frame comes back the wrong size.
  async fitWindowToViewport(pageArea = null) {
    try {
      const { windowId } = await this.connection.send("Browser.getWindowForTarget", { targetId: this.targetId });
      const { bounds } = await this.connection.send("Browser.getWindowBounds", { windowId });
      if (pageArea) {
        this.windowFrame = {
          width: Math.max(0, bounds.width - pageArea.width),
          height: Math.max(0, bounds.height - pageArea.height),
        };
      }
      const frame = this.windowFrame || { width: 0, height: 0 };
      const width = Math.round(this.viewport.width) + frame.width;
      const height = Math.round(this.viewport.height) + frame.height;
      // A minimized window cannot take bounds, and sending them with `normal` would un-hide the
      // page on every resize of a hidden pane. The size is applied when painting resumes.
      if (this.windowState === "minimized") return;
      if (bounds.width === width && bounds.height === height) return;
      await this.connection.send("Browser.setWindowBounds", { windowId, bounds: { width, height, windowState: "normal" } });
    } catch (error) {
      if (this.engine.debug) console.error(`tweb: chrome window resize failed: ${error.message}`);
    }
  }

  setViewport(width, height, deviceScaleFactor = this.deviceScaleFactor) {
    const changed = width !== this.viewport.width || height !== this.viewport.height
      || deviceScaleFactor !== this.deviceScaleFactor;
    this.viewport = { width, height };
    this.deviceScaleFactor = deviceScaleFactor;
    if (changed && !this.destroyed) void this.applyMetrics();
  }

  // The screencast is the damage signal, and it has to be compared by CONTENT, not counted.
  // `captureScreenshot` makes the compositor produce a frame, and that frame arrives here as a
  // screencast frame too — measured: one invalidate on a static page turned into 91 screencast
  // frames and 86 captures in 3s, a loop that sustains itself forever. Every frame the loop makes
  // is pixel-identical to the last, so a frame equal to the previous one is the capture's echo and
  // is dropped; a frame that differs is a real change. JPEG at full quality so a one-glyph change
  // (a caret, a typed letter) still changes the bytes; at CSS-pixel size it costs a fraction of
  // the device-pixel capture it gates.
  async startScreencast() {
    if (this.capture.screencast || this.destroyed || !this.painting) return;
    this.capture.screencast = true;
    this.capture.lastSignal = null;
    await this.session.send("Page.startScreencast", {
      format: "jpeg", quality: SCREENCAST_QUALITY, everyNthFrame: 1,
    }).catch(() => { this.capture.screencast = false; });
  }

  async stopScreencast() {
    if (!this.capture.screencast) return;
    this.capture.screencast = false;
    await this.session.send("Page.stopScreencast").catch(() => {});
  }

  // While the page moves, the screencast IS the picture; once it stops, one device-pixel capture
  // replaces it.
  //
  // A device-pixel `captureScreenshot` of a busy page is slow: measured on a playing YouTube video,
  // 272–300ms per frame (2–3MB PNGs) with the screencast running beside it — 6.4 frames/s in the
  // pane against Electron's 9.6, and 140–190% CPU against Electron's 7%. The screencast pushes the
  // same picture at 60fps but only at CSS-pixel size (half resolution on a Retina pane, whatever
  // `maxWidth` or `scale` says — measured). So motion is drawn from the screencast, scaled to the
  // frame size, and sharpness is restored by one capture `SETTLE_MS` after the last change. A page
  // of text is still on screen at full resolution almost all the time; only a scroll in progress
  // or a video is drawn at half.
  onScreencastFrame(params) {
    void this.session.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
    if (PROFILE) this.signals = (this.signals || 0) + 1;
    // An unchanged frame is the echo of a capture (see `startScreencast`), not a change.
    if (params.data === this.capture.lastSignal) return;
    this.capture.lastSignal = params.data;
    this.capture.generation = (this.capture.generation || 0) + 1;
    this.scheduleSettle();
    // Whether a capture was running when Chrome sent this frame; see `presentScreencastFrame`.
    this.capture.pendingInCapture = this.capture.inFlight > 0;
    this.presentScreencastFrame(params.data);
  }

  // Paced to the pane's frame rate; a frame that arrives inside the interval waits as `pendingCast`
  // and only the newest is kept — older ones are already stale.
  presentScreencastFrame(data) {
    const capture = this.capture;
    if (capture.pendingCast) countCast(this, "stale");
    capture.pendingCast = data;
    if (capture.castTimer || this.destroyed || !this.painting) return;
    const wait = capture.expedite ? 0 : (capture.lastAt || 0) + 1000 / Math.max(1, this.frameRate) - Date.now();
    capture.castTimer = setTimeout(() => {
      capture.castTimer = null;
      const next = capture.pendingCast;
      capture.pendingCast = null;
      if (!next || this.destroyed || !this.painting || !nativeImage) return;
      const decoded = nativeImage.createFromBuffer(Buffer.from(next, "base64"));
      const want = this.frameSize || decoded.getSize();
      const got = decoded.getSize();
      // A frame of the window rather than the viewport (see `fitWindowToViewport`) would be
      // stretched into the wrong picture. It is dropped; the settle capture draws the change.
      if (!isViewportFrame(got, this.viewport, this.deviceScaleFactor, this.engine.browserScale || this.engine.scaleFactor)) {
        countCast(this, "window");
        if (this.engine.debug && !capture.loggedMismatch) {
          capture.loggedMismatch = true;
          console.error(`tweb: screencast frame ${got.width}x${got.height} does not match the viewport `
            + `${Math.round(this.viewport.width)}x${Math.round(this.viewport.height)}; refitting the window`);
        }
        if (!capture.refitting) {
          capture.refitting = true;
          void this.fitWindowToViewport(windowArea(got, this.engine.browserScale || this.engine.scaleFactor)).finally(() => { capture.refitting = false; });
        }
        return;
      }
      // Only a frame at the pane's own pixel size is ever drawn. Chrome also sends the screencast at
      // CSS-pixel size, and that frame cannot be trusted: on namu.wiki at zoom 0.8 it is the top-
      // left corner of the device picture (drawn, it zoomed the pane in and out), on YouTube after
      // a pane resize it is the whole page scaled (drawn between sharp frames, it flickered the
      // pane). A classifier that told them apart (#143) misjudged a corner as the page on the
      // first frames after a load, which brought both back. So a CSS frame is a change signal
      // only, and the change is captured at once rather than after the settle: measured on
      // namu.wiki, `j` reached the pane in ~20ms through a device frame and ~200ms when the first
      // frame after it was a CSS one and waited for the settle. A CSS-only stream — a video
      // playing after a resize — is drawn by those captures back to back.
      //
      // The same holds for a frame at the forced browser scale (`--force-device-scale-factor`, see
      // `chromeArgs`), which #166 drew scaled down as the whole viewport. At zoom 0.8 (emulated 1.6
      // under a forced 2) it is not: measured on a 1440x900 pane, the 1800x1126 frames held the
      // 1440x900 device picture 1:1 in their top-left with the fixed header stretched across, so
      // scaled down the page shrank to 80% and back on every scroll step — 54–103 such frames
      // drawn per 40s run, ~30 of the pane's frames shrunk. Captured instead: none shrunk, `j`
      // p50 105ms → 135ms at zoom 0.8. At zoom 1 the browser and emulated scales agree and these
      // frames come at the pane's size, so nothing changes there.
      let image = decoded;
      let bitmap = null;
      // Away from the default zoom the device picture is the viewport at the browser's scale, not
      // the pane's size (see `zoomLayout` in engine.cjs). It used to be resized to the pane and
      // drawn, so a scroll did not wait a capture per step. It is not the picture the settle
      // capture draws, though: that one is Chrome re-rendering at `clip.scale`, this one is a
      // q70 JPEG rendered at the browser's scale and resampled. Text lands on different pixels
      // in the two, so every `j`/`k` drew the page soft and shifted and the settle 150ms later
      // snapped it back — the pane looked like it changed resolution on every scroll step (seen
      // at zoom 0.6, captureScale 0.75). Like a CSS frame, it is a change signal only.
      if (this.isUnscaledDeviceFrame(got)) {
        countCast(this, "zoomed");
        this.requestCapture();
        return;
      }
      if (image.getSize().width !== want.width || image.getSize().height !== want.height) {
        const filled = fitNearFrame(decoded.toBitmap(), got, capture.lastCast, want);
        if (!filled) {
          countCast(this, "css");
          this.requestCapture();
          return;
        }
        countCast(this, got.width < want.width || got.height < want.height ? "short" : "long");
        bitmap = filled;
        image = nativeImage.createFromBitmap(filled, { width: want.width, height: want.height, scaleFactor: 1 });
      }
      // A frame Chrome sent while a capture was running is not drawn either, whatever its size.
      // Some of them are the CSS-pixel picture stretched by the device scale factor to device
      // size: the pane's own size, but the page zoomed in. Measured on Hacker News at dsf 1.6
      // while scrolling: 7 of 70 device-size frames were the top-left 1585x820 of the page scaled
      // up 1.6x (matched to 0.4 mean difference), every one of them sent while a capture was in
      // flight; drawn, the pane zoomed in and back on every few scroll steps. No metadata tells
      // them apart (pageScaleFactor, deviceWidth and scrollOffset are those of a good frame) and
      // the arrival time inside the capture does not either, so the frame is a change signal
      // only and the capture it asks for draws the change.
      //
      // That was measured before #166 forced the browser's scale, when the browser drew at 1x and
      // the tab was emulated at 1.6, and the stretch is exactly that mismatch. With the two scales
      // equal (#231 does this for a tab at the default zoom) no such frame was found: 40 frames
      // sent during a capture on Wikipedia, GitHub and Hacker News while scrolling, every one the
      // right picture by column profile and by eye, and ~140 such frames drawn showed none either.
      // Refused, a key pressed while a settle capture ran waited for that capture and then one more.
      // A zoomed tab keeps them equal too (see `zoomLayout` in engine.cjs), but its captures are
      // taken at a `clip.scale` other than 1, and frames sent while one renders were not checked;
      // there they stay only a signal.
      if (capture.pendingInCapture && (!this.scalesAgree() || Math.abs((this.captureScale || 1) - 1) >= 0.001)) {
        countCast(this, "incap");
        this.requestCapture();
        return;
      }
      // Damaged against the previous drawn screencast frame, never against the settled capture:
      // the two are encoded differently and differ in every pixel. Painting the whole frame was a
      // flicker — the pane went soft and the settle capture sharpened it 150ms later, for every
      // caret blink. The first frame has nothing to compare with and is left to the settle.
      if (capture.pendingInCapture) countCast(this, "incapDrawn");
      if (!bitmap) bitmap = image.toBitmap();
      const previous = capture.lastCast;
      capture.lastCast = bitmap;
      if (!previous || previous.length !== bitmap.length) {
        countCast(this, "first");
        return;
      }
      const dirty = dirtyRect(previous, bitmap, want.width, want.height);
      if (!dirty) {
        countCast(this, "still");
        return;
      }
      countCast(this, "drawn");
      // The pane now holds screencast pixels in this box, which the settled capture's own diff
      // cannot see: the page can be back to the picture `lastBitmap` holds (a caret that blinked
      // off and on again) and the box would never be redrawn sharp.
      capture.soft = unionRect(capture.soft, dirty);
      this.capture.forceNext = false;
      // Only a frame that is drawn spends the frame interval. Stamping every frame looked at made
      // the capture a CSS-size frame asks for wait out an interval nothing had used: measured on
      // `j` in a half-screen Retina pane, the capture started 33ms after the frame that asked for
      // it, and the scroll reached the pane in ~100ms where Electron took ~3ms.
      capture.lastAt = Date.now();
      capture.castsDrawn = (capture.castsDrawn || 0) + 1;
      capture.expedite = false;
      this.emit("paint", {}, dirty, image);
    }, Math.max(0, wait));
  }

  // A screencast frame holding the whole viewport at the emulated scale, while captures are scaled
  // to the pane by `captureScale` (a tab away from the default zoom). Never drawn; see
  // `presentScreencastFrame`. Two pixels either way are the viewport's rounding.
  isUnscaledDeviceFrame(got) {
    if (this.deviceEmulation || Math.abs((this.captureScale || 1) - 1) < 0.001) return false;
    const dsf = this.deviceScaleFactor || 1;
    return Math.abs(got.width - this.viewport.width * dsf) <= 2
      && Math.abs(got.height - this.viewport.height * dsf) <= 2;
  }

  // Whether the tab is emulated at the scale the browser draws at; see `presentScreencastFrame`.
  scalesAgree() {
    const real = this.engine.browserScale || this.engine.scaleFactor || 1;
    return Math.abs(real - (this.deviceScaleFactor || 1)) < 0.01;
  }

  scheduleSettle() {
    const capture = this.capture;
    if (capture.settleTimer) clearTimeout(capture.settleTimer);
    capture.settleTimer = setTimeout(() => {
      capture.settleTimer = null;
      capture.forceNext = true;
      this.requestCapture();
    }, SETTLE_MS);
  }

  // Electron's `invalidate()` always yields a paint, changed or not, and main.cjs relies on it:
  // a pane coming back into view repaints from it, and `awaitRestoredFrame` waits for it. So an
  // explicit invalidate forces the next frame through the unchanged-frame filter; a damage
  // signal from the screencast does not.
  //
  // With the screencast running, the capture waits `INVALIDATE_GRACE_MS` for a screencast frame
  // first. An invalidate usually follows a change the page is about to draw — hint badges going up,
  // an overlay closing — and the screencast delivers that ~16ms after it is drawn, where a
  // device-pixel capture takes 20–50ms and, while it runs, holds back the screencast frame too.
  // Measured on `f` over Hacker News: badges on screen 80–110ms after the key with the capture
  // asked at once, against Electron's ~35ms. A page that has nothing new to draw sends no frame, and
  // the capture then runs as before, so an invalidate still always yields a paint.
  invalidate() {
    if (this.destroyed || !this.painting) return;
    const capture = this.capture;
    capture.forceNext = true;
    // The frame an invalidate announces is drawn without waiting out the frame interval, the way
    // Electron's `invalidate()` paints at once whatever the rate. The interval is what holds a
    // playing page to its byte budget, and it held the first frame after a key with it: measured on
    // GitHub, a pane in the 8fps playback tier drew `j` 118-244ms after the key, every one of them
    // a screencast frame that had arrived at 14-28ms and sat out the 125ms interval. One frame per
    // invalidate costs the budget nothing.
    capture.expedite = true;
    this.rearmWaits();
    if (!capture.screencast) {
      this.requestCapture();
      return;
    }
    // Re-armed by each invalidate. The first one of a keypress is the idle wake-up in
    // `markInteractionActivity`, ahead of the change it announces; left to expire, its capture ran
    // just as the badges were drawn and held their screencast frame back (measured: 86ms, not 55).
    // Only within one more grace period, though: invalidates arriving faster than the grace forever
    // would otherwise put the capture off forever, and a static page would never paint.
    const now = Date.now();
    if (capture.graceTimer) {
      if (now - capture.graceSince >= INVALIDATE_GRACE_MS) return;
      clearTimeout(capture.graceTimer);
    } else {
      capture.graceSince = now;
      capture.graceGeneration = capture.generation || 0;
    }
    capture.graceTimer = setTimeout(() => {
      capture.graceTimer = null;
      // A frame came and was drawn; the settle capture that frame scheduled will sharpen it.
      if ((capture.generation || 0) !== capture.graceGeneration) return;
      this.requestCapture();
    }, INVALIDATE_GRACE_MS);
  }

  requestCapture() {
    if (this.destroyed || !this.painting || this.linkClosed()) return;
    this.capture.dirty = true;
    this.pumpCapture();
  }

  // Whether this tab's link to Chrome is gone for good: the browser connection closed, or the
  // target's session was detached. Nothing sent on it can succeed again — it is the engine that
  // recovers (`"disconnected"` → backend `forgetEngine` → main.cjs `rebuildLostTabs`), on a new tab.
  linkClosed() {
    return Boolean(this.connection?.closed || this.session?.detached);
  }

  // One capture at a time. With two in flight the second one sometimes came back as the CSS-pixel
  // picture laid on the device canvas 1:1 — the whole page shrunk into the top-left corner — and
  // drawn, the pane zoomed out for one frame. Measured on Hacker News while scrolling: 4 of 4
  // shrunk captures were the second of two in flight, none with one. Serial captures cost no
  // frame rate on a playing video (12-13 fps against 10-11 with two) because the two had been
  // contending for the same compositor.
  pumpCapture() {
    const capture = this.capture;
    if (!capture.dirty || capture.timer || capture.inFlight >= 1 || this.destroyed || !this.painting) return;
    if (this.linkClosed()) {
      capture.dirty = false;
      return;
    }
    const interval = 1000 / Math.max(1, this.frameRate);
    // A retry waits out its backoff even when expedited: `captureFailed` clears the expedite, and
    // an invalidate arriving meanwhile must not turn the retry back into an immediate one.
    const wait = Math.max(capture.expedite ? 0 : capture.lastAt + interval - Date.now(),
      (capture.retryAt || 0) - Date.now());
    if (wait > 0) {
      capture.timer = setTimeout(() => {
        capture.timer = null;
        this.pumpCapture();
      }, wait);
      return;
    }
    capture.dirty = false;
    capture.lastAt = Date.now();
    capture.inFlight += 1;
    this.captureFrame().finally(() => {
      capture.inFlight -= 1;
      if (capture.metricsBehind && capture.inFlight === 0) {
        capture.metricsBehind = false;
        void this.applyMetrics();
      }
      this.pumpCapture();
    });
  }

  async captureFrame() {
    let shot;
    let timer = null;
    const t0 = performance.now();
    const drawn = this.capture.castsDrawn || 0;
    try {
      // PNG, not JPEG: the frame is decoded to a bitmap and re-encoded for the terminal anyway,
      // and a JPEG round trip smears text — the one thing a browser pane must render sharply.
      //
      // Bounded. A screenshot asked of a page that has not committed its first frame is never
      // answered — measured: both in-flight slots stuck on `about:blank` before navigation, and
      // the pane never drew again. The slot is given back and the next signal asks afresh.
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("captureScreenshot timed out")), CAPTURE_TIMEOUT_MS);
      });
      shot = await Promise.race([
        this.captureClip().then((clip) => this.session.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true, ...clip })),
        deadline,
      ]);
    } catch (error) {
      this.captureFailed(error);
      return;
    } finally {
      clearTimeout(timer);
    }
    this.capture.failures = 0;
    this.capture.retryAt = 0;
    if (this.destroyed || !nativeImage) return;
    // The screencast drew something newer while this was being taken, and the settle timer will
    // ask again once it stops. Only a frame that was DRAWN makes this one stale: a CSS-size frame
    // is never drawn, only asks for a capture, and while a video plays they come every ~33ms —
    // shorter than any capture. Counting every screencast frame (as this once did) dropped every
    // capture after the first: measured on a 1440x1800 pane playing a video, 0 frames in 8s while
    // Electron sent 14 a second.
    if ((this.capture.castsDrawn || 0) !== drawn && !this.capture.forceNext) return;
    const t1 = performance.now();
    let image = nativeImage.createFromBuffer(Buffer.from(shot.data, "base64"));
    const want = this.frameSize;
    const raw = image.getSize();
    if (want && !this.deviceEmulation && (raw.width > want.width || raw.height > want.height)
      && raw.width - want.width <= 4 && raw.height - want.height <= 4) {
      image = image.crop({ x: 0, y: 0, width: Math.min(raw.width, want.width), height: Math.min(raw.height, want.height) });
    }
    const size = image.getSize();
    // Damage, recovered by comparison (see damage.cjs). Unchanged frames are not painted at all
    // — Electron does not paint when nothing changed either — and a changed one carries the box
    // that changed, so main.cjs can send a caret blink as a patch rather than a whole frame.
    const t2 = performance.now();
    const bitmap = image.toBitmap();
    const t3 = performance.now();
    const previous = this.lastBitmap;
    const sameSize = previous && previous.width === size.width && previous.height === size.height;
    const whole = { x: 0, y: 0, width: size.width, height: size.height };
    const dirty = sameSize
      ? unionRect(dirtyRect(previous.pixels, bitmap, size.width, size.height), this.capture.soft)
      : whole;
    this.capture.soft = null;
    this.lastBitmap = { pixels: bitmap, width: size.width, height: size.height };
    if (PROFILE) profileCapture(this, { capture: t1 - t0, decode: t2 - t1, bitmap: t3 - t2, diff: performance.now() - t3, bytes: shot.data.length * 0.75, changed: Boolean(dirty) });
    if (!dirty && !this.capture.forceNext) return;
    this.capture.forceNext = false;
    this.capture.expedite = false;
    this.emit("paint", {}, dirty ? clampRect(dirty, size) : whole, image);
  }

  // A capture that failed. Two kinds, and neither may be retried at once.
  //
  // On a closed link nothing will ever answer, so the pump stops: measured on 2026-12-28, a hosted
  // engine whose CDP socket had closed asked again for thirteen days at ~98% CPU and wrote 12.7GB of
  // `capture failed ... CDP connection closed`. A send on a closed connection rejects without I/O, so
  // with `expedite` set the retry was fail → finally → pump → fail, all microtasks: no timer ran, so
  // the orphan watchdog never fired; no signal was handled, so SIGTERM did nothing; and the tab
  // rebuild the lost link had started never got its turn, so new panes never got a page.
  //
  // Anything else (a timeout, a target that refused one screenshot) is still unpainted and retried,
  // but on a timer that doubles per consecutive failure, and with the expedite dropped: an expedited
  // frame that cannot be taken is not worth spinning on.
  captureFailed(error) {
    const capture = this.capture;
    if (PROFILE) this.captureTimeouts = (this.captureTimeouts || 0) + 1;
    if (this.linkClosed()) {
      capture.dirty = false;
      capture.expedite = false;
      if (!capture.linkLostLogged && !this.destroyed) {
        capture.linkLostLogged = true;
        console.error(`tweb: capture stopped, the CDP link is closed (${error.message})`);
      }
      return;
    }
    capture.dirty = true;
    capture.expedite = false;
    capture.failures = (capture.failures || 0) + 1;
    capture.retryAt = Date.now() + captureRetryDelay(capture.failures);
    // The same text each time, so log-collapse.cjs can fold a run of them into one count.
    if (this.engine.debug && !this.destroyed) console.error(`tweb: capture failed ${error.message}`);
  }

  // The `clip` a capture is taken with: the region (the visible viewport when none is given) at the
  // scale that makes it the pane's pixel size. None at all at scale 1 for the whole page, the
  // capture Chrome is fastest at. Device emulation (DevTools' device mode) sets its own scale, and
  // its picture is drawn as Chrome makes it.
  //
  // A clip is in DOCUMENT coordinates, not the viewport's: measured, a clip at 0,0 on a page
  // scrolled 4500px down came back blank. So the viewport's clip starts where the page is
  // scrolled to, read just before the capture. A scroll landing between the read and the capture
  // draws the previous position once, and the screencast frame of that scroll asks for the next.
  async captureClip(rect = null) {
    const scale = this.deviceEmulation ? 1 : this.captureScale || 1;
    if (rect) return { clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale } };
    if (Math.abs(scale - 1) < 0.001) return {};
    const metrics = await this.session.send("Page.getLayoutMetrics");
    const view = metrics.cssVisualViewport || {};
    return {
      clip: {
        x: Number(view.pageX) || 0,
        y: Number(view.pageY) || 0,
        width: this.viewport.width,
        height: this.viewport.height,
        scale,
      },
    };
  }

  // A capture asked for from outside — an agent's screenshot, an inspect handoff, a recording's
  // keyframe — takes the same single in-flight slot as the frame pump (`pumpCapture`). Two
  // captures at once came back with the page shrunk into a corner, and a screencast frame sent
  // during a capture can be the stretched one; with the slot held, `onScreencastFrame` treats
  // such a frame as a signal rather than drawing it. The wait is bounded: a pump capture that
  // never answers gives the slot up after CAPTURE_TIMEOUT_MS anyway.
  async capturePage(rect) {
    const capture = this.capture;
    const deadline = Date.now() + 2 * CAPTURE_TIMEOUT_MS;
    while (capture.inFlight > 0 && Date.now() < deadline && !this.destroyed) {
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    capture.inFlight += 1;
    try {
      const params = { format: "png", ...await this.captureClip(rect) };
      const shot = await this.session.send("Page.captureScreenshot", params);
      return nativeImage.createFromBuffer(Buffer.from(shot.data, "base64"));
    } finally {
      capture.inFlight -= 1;
      if (capture.metricsBehind && capture.inFlight === 0) {
        capture.metricsBehind = false;
        void this.applyMetrics();
      }
      this.pumpCapture();
    }
  }

  // A wait armed at the old rate is re-armed at the new one. The first key after the pane has sat at
  // the idle rate otherwise waited out the idle interval — up to 250ms at 4fps — for a frame or a
  // capture the active rate allows at once: `markInteractionActivity` raises the rate in the same
  // turn as the key, after the screencast frame of the last change may already be waiting.
  setFrameRate(rate) {
    const previous = this.frameRate;
    this.frameRate = Math.max(1, Number(rate) || 1);
    if (this.frameRate > previous) this.rearmWaits();
  }

  // A frame or capture waiting out the frame interval is scheduled afresh, for when the interval
  // has shrunk or an invalidate has waived it (`capture.expedite`).
  rearmWaits() {
    const capture = this.capture;
    if (capture.timer) {
      clearTimeout(capture.timer);
      capture.timer = null;
      this.pumpCapture();
    }
    if (capture.castTimer && capture.pendingCast) {
      clearTimeout(capture.castTimer);
      capture.castTimer = null;
      const data = capture.pendingCast;
      capture.pendingCast = null;
      this.presentScreencastFrame(data);
    }
  }

  getFrameRate() { return this.frameRate; }

  // Captured at once, not through `invalidate`'s grace: a tab coming back has nothing in the
  // screencast to wait for — the screencast is only starting — so the grace was 50ms of nothing
  // ahead of every switch to this tab (bench/feel.py tab-switch).
  startPainting() {
    if (this.painting) return;
    this.painting = true;
    // Restored before the screencast starts, or its first frames are of a hidden page.
    void this.syncWindowState().then(() => {
      if (!this.painting) return;
      void this.startScreencast();
      this.capture.forceNext = true;
      this.requestCapture();
    });
  }

  stopPainting() {
    this.painting = false;
    void this.stopScreencast();
    void this.syncWindowState();
  }

  // Puts the target's window in the state `hiddenWindowState` asks for. Serialized, because
  // start and stop can follow each other within one reconcile and the second must not be
  // overtaken by the first's round trip. Restoring re-applies the size the window missed while
  // minimized (see `fitWindowToViewport`).
  syncWindowState() {
    this.windowStateChain = this.windowStateChain.then(async () => {
      if (this.destroyed) return;
      const wanted = hiddenWindowState({ painting: this.painting, audible: this.audible });
      if (this.windowState === wanted) return;
      try {
        const { windowId } = await this.connection.send("Browser.getWindowForTarget", { targetId: this.targetId });
        await this.connection.send("Browser.setWindowBounds", { windowId, bounds: { windowState: wanted } });
        this.windowState = wanted;
      } catch (error) {
        if (this.engine.debug) console.error(`tweb: chrome window ${wanted} failed: ${error.message}`);
        return;
      }
      if (wanted === "normal") await this.fitWindowToViewport();
    });
    return this.windowStateChain;
  }

  isPainting() { return this.painting; }

  setBackgroundThrottling() { /* the launch flags already disable it browser-wide */ }

  // --- navigation ------------------------------------------------------------------------

  getURL() { return this.currentUrl; }
  getTitle() { return this.title || ""; }
  isLoading() { return this.loading; }

  async loadURL(url) {
    const result = await this.session.send("Page.navigate", { url: String(url) });
    if (result.errorText && result.errorText !== "net::ERR_ABORTED") {
      // Electron rejects loadURL for a failed load AND emits did-fail-load; keep both.
      this.emit("did-fail-load", {}, -2, result.errorText, url, true);
      const error = new Error(`${result.errorText} loading '${url}'`);
      error.code = result.errorText;
      throw error;
    }
    if (result.errorText === "net::ERR_ABORTED") {
      const error = new Error(`ERR_ABORTED (-3) loading '${url}'`);
      error.code = "ERR_ABORTED";
      throw error;
    }
  }

  reload() { void this.session.send("Page.reload", { ignoreCache: false }).catch(() => {}); }
  reloadIgnoringCache() { void this.session.send("Page.reload", { ignoreCache: true }).catch(() => {}); }
  stop() { void this.session.send("Page.stopLoading").catch(() => {}); }

  // --- zoom ------------------------------------------------------------------------------

  // Electron's zoom is page zoom: CSS pixels grow, the layout viewport shrinks. CDP has no page
  // zoom, but a device metrics override with the viewport divided by the factor and the scale
  // multiplied by it is the same thing — the page lays out in fewer, larger CSS pixels on the
  // same number of device pixels. The pane's size stays fixed; only `deviceScaleFactor` and the
  // CSS viewport move.
  getZoomFactor() { return this.zoomFactor; }

  setZoomFactor(factor) {
    const value = Number(factor);
    if (!Number.isFinite(value) || value <= 0 || value === this.zoomFactor) return;
    this.zoomFactor = value;
    this.engine.windowFor(this)?.relayout();
  }

  // --- input -----------------------------------------------------------------------------

  sendInputEvent(event) {
    if (this.destroyed || !event) return;
    const type = event.type;
    if (type === "keyDown" || type === "keyUp" || type === "char" || type === "rawKeyDown") {
      this.keys.push(event);
      if (!this.keyFlushQueued) {
        this.keyFlushQueued = true;
        queueMicrotask(() => {
          this.keyFlushQueued = false;
          this.keys.flush();
        });
      }
      return;
    }
    if (type === "contextMenu") return;
    const params = toCdpMouse(scaleMouse(event, this.zoomFactor));
    if (params) void this.sendInput("Input.dispatchMouseEvent", params).catch(() => {});
  }

  dispatchKey(params) {
    if (this.destroyed) return undefined;
    // An IME-style lone char is `Input.insertText`: CDP's `char` key event is ignored by most
    // editors, `insertText` is what Chrome's own IME commit uses.
    if (params.type === "char") {
      return this.sendInput("Input.insertText", { text: params.text }).catch(() => {});
    }
    return this.sendInput("Input.dispatchKeyEvent", params).catch(() => {});
  }

  insertText(text) {
    return this.sendInput("Input.insertText", { text: String(text) }).catch(() => {});
  }

  focus() {
    void this.connection.send("Target.activateTarget", { targetId: this.targetId }).catch(() => {});
    void this.session.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
  }

  // Edit commands. Electron runs these on the focused frame; `document.execCommand` in the
  // focused frame's main world is the same operation and works in every frame CDP can reach.
  // Copy and cut go through the engine so the clipboard is the system one, as in Electron.
  editCommand(name) {
    const frame = this.focusedFrame;
    if (!frame) return;
    void frame.executeJavaScript(`document.execCommand(${JSON.stringify(name)})`, true).catch(() => {});
  }

  undo() { this.editCommand("undo"); }
  redo() { this.editCommand("redo"); }
  selectAll() { this.dispatchKeyCommand("selectAll", "a"); }
  cut() { void this.engine.copySelection(this, true); }
  copy() { void this.engine.copySelection(this, false); }
  paste() { void this.engine.pasteClipboard(this, false); }
  pasteAndMatchStyle() { void this.engine.pasteClipboard(this, true); }

  dispatchKeyCommand(command, key) {
    void this.sendInput("Input.dispatchKeyEvent", {
      type: "rawKeyDown", key, code: `Key${key.toUpperCase()}`, modifiers: 4,
      windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), commands: [command],
    }).then(() => this.sendInput("Input.dispatchKeyEvent", {
      type: "keyUp", key, code: `Key${key.toUpperCase()}`, modifiers: 4,
      windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0),
    })).catch(() => {});
  }

  copyImageAt(x, y) { void this.engine.copyImageAt(this, x, y); }

  // --- find ------------------------------------------------------------------------------

  // Chrome has no find-in-page over CDP, so the engine runs `window.find` in each frame and
  // keeps the tab's ordinal itself (find-frames.cjs). `found-in-page` gets the same fields
  // Electron's does.
  findInPage(text, options = {}) { return this.frameFind.find(text, options); }

  stopFindInPage(action = "clearSelection") { this.frameFind.stop(action); }

  // The frames find walks, in order: the main frame, then each subtree depth first. A frame with
  // no page context yet (still loading, or its OOPIF session not attached) has nothing to search.
  findFrames() {
    const order = [];
    const visit = (frame) => {
      if (!frame.detached && frame.mainContextId !== null) {
        order.push({ key: frame.frameId, evaluate: (code) => this.evaluateIn(frame.sessionId, frame.mainContextId, code) });
      }
      for (const child of this.frames.values()) {
        if (child.parentId === frame.frameId && child !== frame) visit(child);
      }
    };
    if (this.mainFrame) visit(this.mainFrame);
    return order;
  }

  // --- audio -----------------------------------------------------------------------------

  // Audibility is read off the page: Chrome has no CDP event for it, and the audio-owner
  // protocol only needs "is something playing unmuted right now", which the media elements say.
  isCurrentlyAudible() { return this.audible; }

  setAudioMuted(muted) {
    this.audioMuted = Boolean(muted);
    const script = `dispatchEvent(new CustomEvent("tweb-mute", { detail: ${this.audioMuted} }))`;
    for (const frame of this.frames.values()) {
      if (frame.detached || frame.mainContextId === null) continue;
      void this.evaluateIn(frame.sessionId, frame.mainContextId, script).catch(() => {});
    }
  }

  isAudioMuted() { return this.audioMuted; }

  // --- emulation, UA, PDF ----------------------------------------------------------------

  getUserAgent() { return this.userAgentOverride || this.defaultUserAgent || ""; }

  setUserAgent(userAgent) {
    this.userAgentOverride = userAgent && userAgent !== this.defaultUserAgent ? userAgent : null;
    void this.session.send("Emulation.setUserAgentOverride", { userAgent: String(userAgent || this.defaultUserAgent || "") }).catch(() => {});
  }

  enableDeviceEmulation(parameters) {
    this.deviceEmulation = parameters;
    const view = parameters.viewSize || this.viewport;
    void this.session.send("Emulation.setDeviceMetricsOverride", {
      width: view.width, height: view.height,
      deviceScaleFactor: parameters.deviceScaleFactor || this.deviceScaleFactor,
      mobile: parameters.screenPosition === "mobile",
      screenWidth: parameters.screenSize?.width || view.width,
      screenHeight: parameters.screenSize?.height || view.height,
    }).then(() => this.session.send("Emulation.setTouchEmulationEnabled", {
      enabled: parameters.screenPosition === "mobile",
    })).catch(() => {});
    this.invalidate();
  }

  // The device override was sent directly, without touching `this.viewport`, so the pane's own
  // metrics have to be re-sent unconditionally: `relayout` would see an unchanged viewport and send
  // nothing, leaving the page at the emulated width (measured: 980 after a reset from iPhone 12).
  disableDeviceEmulation() {
    this.deviceEmulation = null;
    void this.session.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
    this.engine.windowFor(this)?.relayout();
    void this.applyMetrics();
  }

  async printToPDF(options = {}) {
    const result = await this.session.send("Page.printToPDF", {
      printBackground: Boolean(options.printBackground ?? true),
      landscape: Boolean(options.landscape),
      preferCSSPageSize: true,
    });
    return Buffer.from(result.data, "base64");
  }

  downloadURL(url) {
    // Chrome's download manager decides by response headers, not by how the request was made,
    // so the url is fetched as a navigation-initiated download from the page itself.
    void this.evaluateIn(this.session.id, this.mainFrame?.mainContextId, `(() => {
      const a = document.createElement("a");
      a.href = ${JSON.stringify(String(url))};
      a.download = "";
      a.style.display = "none";
      document.documentElement.append(a);
      a.click();
      a.remove();
    })()`, true).catch(() => {});
  }

  executeJavaScript(code, userGesture = false) {
    return this.evaluateIn(this.session.id, this.mainFrame?.mainContextId, code, userGesture);
  }

  send(channel, ...args) {
    this.mainFrame?.send(channel, ...args);
  }

  print() {
    // Same as a page's own window.print(): the preload's handler owns what a print means here.
    void this.executeJavaScript("window.dispatchEvent(new CustomEvent('tweb-print-request'))").catch(() => {});
  }
}

function scaleMouse(event, zoom) {
  // `sendInputEvent` coordinates are window DIPs; CDP's are CSS pixels of the top frame.
  if (!zoom || zoom === 1) return event;
  return { ...event, x: event.x / zoom, y: event.y / zoom };
}

module.exports = {
  captureRetryDelay,
  hiddenWindowState,
  isViewportFrame,
  fitNearFrame,
  windowArea,
  PendingSession,
  CdpDebugger,
  CdpFrame,
  CdpWebContents,
  setNativeImage,
  // The page-side probes, shared with the WebKit engine (webkit/web-contents.cjs), which reads
  // the same facts off a WKWebView for the same reasons.
  AUDIO_PROBE,
  CONTEXT_MENU_PROBE,
  NO_BOUNCE,
  PRINT_SHIM,
  TITLE_PROBE,
};
