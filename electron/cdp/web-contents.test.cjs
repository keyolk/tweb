"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const {
  CdpWebContents, hiddenWindowState, isViewportFrame, windowArea, fitNearFrame,
} = require("./web-contents.cjs");

// Just enough of an engine to construct contents and feed it Page events by hand.
function contents() {
  const engine = { connection: { send: async () => ({}) }, windowFor: () => null };
  const session = { id: "S", on() {}, send: async () => ({}) };
  const created = new CdpWebContents(engine, "MAIN", session);
  created.navigationHistory.refresh = async () => {};
  const navigations = [];
  created.on("did-start-navigation", (details) => navigations.push(details));
  return { created, navigations };
}

// The event order measured from Chrome over CDP for `history.pushState`:
//   frameStartedLoading → navigatedWithinDocument → frameStoppedLoading
// and for a real document load:
//   frameStartedNavigating → frameStartedLoading → frameNavigated → ... → frameStoppedLoading
// Reporting the first as a new document made main.cjs drop the main frame from its ready set,
// and with no new preload to re-register it, every agent request (`snapshot`, `query`, the probes
// `tweb wait` polls) went unanswered for good — measured on SAP Concur, a React SPA.
test("a pushState is not reported as a new document", () => {
  const { created, navigations } = contents();
  created.onFrameStartedLoading({ frameId: "MAIN" }, "S");
  created.onNavigatedWithinDocument({ frameId: "MAIN", url: "https://app.test/expenses/1" });
  created.onFrameStoppedLoading({ frameId: "MAIN" });
  assert.strictEqual(navigations.length, 1);
  assert.strictEqual(navigations[0].isSameDocument, true);
});

test("a real document load is still reported as one", () => {
  const { created, navigations } = contents();
  created.onFrameStartedNavigating({ frameId: "MAIN", url: "https://app.test/", navigationType: "differentDocument" }, "S");
  created.onFrameStartedLoading({ frameId: "MAIN" }, "S");
  assert.strictEqual(navigations.length, 1);
  assert.strictEqual(navigations[0].isSameDocument, false);
  assert.strictEqual(navigations[0].isMainFrame, true);
});

// Measured at dsf 1.6 on a 900x563 viewport: CSS-size frames until the first device-pixel capture,
// device-size frames after it, and window-size frames when the window is mis-sized.
test("a screencast frame of the viewport is accepted at CSS or device size", () => {
  const viewport = { width: 900, height: 563 };
  assert.ok(isViewportFrame({ width: 900, height: 563 }, viewport, 1.6));
  assert.ok(isViewportFrame({ width: 1440, height: 900 }, viewport, 1.6));
  assert.ok(!isViewportFrame({ width: 900, height: 476 }, viewport, 1.6));
  assert.ok(!isViewportFrame({ width: 761, height: 476 }, viewport, 1.6));
});

function paintingContents() {
  const { created } = contents();
  created.painting = true;
  created.capture.screencast = true;
  const captures = [];
  created.requestCapture = () => captures.push(Date.now());
  return { created, captures };
}

// Real timers, not `t.mock.timers`: bun's node:test shim accepts the mock and never advances
// `setTimeout` under it, so these failed under `make electron-test` while passing under node.
// The grace is 50ms (INVALIDATE_GRACE_MS); waiting past it is the same check on either runner.
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("an invalidate with the screencast running waits for its frame before capturing", async () => {
  const { created, captures } = paintingContents();
  created.invalidate();
  assert.strictEqual(captures.length, 0);
  // The page drew: a screencast frame bumped the generation inside the grace.
  created.capture.generation = (created.capture.generation || 0) + 1;
  await wait(80);
  assert.strictEqual(captures.length, 0);
});

test("an invalidate with nothing new to draw still captures", async () => {
  const { created, captures } = paintingContents();
  created.invalidate();
  await wait(80);
  assert.strictEqual(captures.length, 1);
  assert.strictEqual(created.capture.forceNext, true);
});

test("a stream of invalidates cannot put the capture off for good", async () => {
  const { created, captures } = paintingContents();
  for (let i = 0; i < 20; i++) {
    created.invalidate();
    await wait(10);
  }
  assert.ok(captures.length >= 1, "captured at least once in 200ms of invalidates");
});

test("an invalidate without the screencast captures at once", () => {
  const { created, captures } = paintingContents();
  created.capture.screencast = false;
  created.invalidate();
  assert.strictEqual(captures.length, 1);
});

// --- screencast frames are damaged like captures ---
//
// A caret blinking in a focused field changes a few pixels twice a second. The screencast frame it
// produces used to be painted as the WHOLE pane at half resolution, then sharpened by the settle
// capture 150ms later: the entire pane flickered for as long as the field had focus. Measured on
// claude.ai with the prompt focused: 36 whole frames in 6s, against 8 with it blurred.

// A fake decoded frame: a byte buffer standing in for the bitmap, keyed by the base64 data.
function fakeImages(pictures) {
  return {
    createFromBuffer(buffer) {
      const entry = pictures.get(buffer.toString("base64"));
      const pixels = entry.pixels || entry;
      const size = entry.size || { width: 4, height: 2 };
      const image = {
        getSize: () => size,
        toBitmap: () => Buffer.from(pixels),
        resize: (to) => ({ ...image, getSize: () => ({ width: to.width, height: to.height }) }),
        crop: () => image,
      };
      return image;
    },
    createFromBitmap(pixels, size) {
      return { getSize: () => ({ width: size.width, height: size.height }), toBitmap: () => Buffer.from(pixels) };
    },
  };
}

function screencastContents(pictures) {
  const { setNativeImage } = require("./web-contents.cjs");
  setNativeImage(fakeImages(pictures));
  const { created } = contents();
  created.painting = true;
  created.frameRate = 1000;
  created.viewport = { width: 4, height: 2 };
  created.deviceScaleFactor = 2;
  created.frameSize = { width: 4, height: 2 };
  created.scheduleSettle = () => {};
  const paints = [];
  created.on("paint", (_event, dirty) => paints.push(dirty));
  return { created, paints };
}

function picture(changedPixel) {
  const pixels = Buffer.alloc(4 * 2 * 4);
  if (changedPixel !== undefined) pixels.writeUInt32LE(0xffffffff, changedPixel * 4);
  return pixels;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a screencast frame paints only the box that changed since the last one", async () => {
  const pictures = new Map([["QQ==", picture()], ["Qg==", picture(5)]]);
  const { created, paints } = screencastContents(pictures);
  created.presentScreencastFrame("QQ==");
  await settle();
  created.presentScreencastFrame("Qg==");
  await settle();
  // The first frame has nothing to compare with; the settle capture draws it.
  assert.strictEqual(paints.length, 1);
  // Pixel 5 is column 1 of row 1: a caret, not the pane.
  assert.deepStrictEqual(paints[0], { x: 1, y: 1, width: 1, height: 1 });
});

// Measured at zoom 0.8 (dsf 1.6): Chrome sends CSS-size screencast frames too. On namu.wiki they
// are the top-left corner of the device picture; on YouTube after a pane resize, the page scaled
// down. Neither may be drawn — the corner zooms the pane, the scaled page flickers it between
// sharp frames, and a classifier between the two (#143) misjudged corners as the page.
const W = 40, H = 40, w = 20, h = 20;

// A page whose right half is white: as the device picture, and scaled down to CSS size. #143's
// classifier read the small one as the page scaled, which is what drew it.
function halves(width, height) {
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) pixels.fill(255, (y * width + width / 2) * 4, (y * width + width) * 4);
  return pixels;
}

function cssContents() {
  const page = { pixels: halves(w, h), size: { width: w, height: h } };
  const changed = { pixels: Buffer.from(halves(w, h)).fill(128, 0, 4), size: { width: w, height: h } };
  const { created, paints } = screencastContents(new Map([["QQ==", page], ["Qg==", changed]]));
  created.viewport = { width: w, height: h };
  created.frameSize = { width: W, height: H };
  created.lastBitmap = { pixels: halves(W, H), width: W, height: H };
  const captures = [];
  created.requestCapture = () => captures.push(Date.now());
  return { created, paints, captures };
}

test("a CSS-size screencast frame is never drawn, whatever it shows", async () => {
  const { created, paints } = cssContents();
  for (const data of ["QQ==", "Qg==", "QQ==", "Qg=="]) {
    created.presentScreencastFrame(data);
    await settle();
  }
  assert.deepStrictEqual(paints, []);
});

// Measured on namu.wiki: `j` reached the pane in ~20ms when the next frame was device-size and
// ~200ms when it was CSS-size and the change waited for the settle capture.
test("a CSS-size screencast frame asks for a capture at once", async () => {
  const { created, captures } = cssContents();
  created.presentScreencastFrame("QQ==");
  await settle();
  assert.strictEqual(captures.length, 1);
});

test("the settle capture redraws a soft box even when the page is back where it was", async () => {
  const pictures = new Map([["QQ==", picture()], ["Qg==", picture(5)]]);
  const { created, paints } = screencastContents(pictures);
  // The pane was sharp with the caret off; a screencast frame drew it on.
  created.lastBitmap = { pixels: picture(), width: 4, height: 2 };
  created.capture.lastCast = picture();
  created.presentScreencastFrame("Qg==");
  await settle();
  // The caret is off again by the time the capture runs: identical to `lastBitmap`.
  created.session.send = async () => ({ data: "QQ==" });
  await created.captureFrame();
  assert.deepStrictEqual(paints.at(-1), { x: 1, y: 1, width: 1, height: 1 });
  assert.strictEqual(created.capture.soft, null);
});

// Measured on a 1440x1800 pane playing a video: the screencast came at CSS size only, a frame
// every ~33ms, and each one bumped the generation a capture is checked against. Every capture
// took longer than that, so every one after the first was dropped as stale: 0 frames in 8s.
test("a capture is kept when only CSS-size screencast frames arrived while it ran", async () => {
  const { created, paints } = cssContents();
  created.lastBitmap = null;
  created.frameSize = { width: w, height: h };
  let answer;
  created.session.send = (method) => (method === "Page.captureScreenshot"
    ? new Promise((resolve) => { answer = resolve; })
    : Promise.resolve({}));
  created.viewport = { width: w / 2, height: h / 2 };
  const shot = created.captureFrame();
  await settle();
  // The video moved on twice while the capture ran; neither frame was drawn.
  created.onScreencastFrame({ sessionId: 1, data: "QQ==" });
  created.onScreencastFrame({ sessionId: 2, data: "Qg==" });
  await settle();
  answer({ data: "QQ==" });
  await shot;
  assert.strictEqual(paints.length, 1);
});

test("a capture is still dropped when a screencast frame was drawn while it ran", async () => {
  const pictures = new Map([["QQ==", picture()], ["Qg==", picture(5)]]);
  const { created, paints } = screencastContents(pictures);
  created.lastBitmap = { pixels: picture(), width: 4, height: 2 };
  created.capture.lastCast = picture();
  let answer;
  created.session.send = (method) => (method === "Page.captureScreenshot"
    ? new Promise((resolve) => { answer = resolve; })
    : Promise.resolve({}));
  const shot = created.captureFrame();
  created.onScreencastFrame({ sessionId: 1, data: "Qg==" });
  await settle();
  assert.strictEqual(paints.length, 1);
  answer({ data: "QQ==" });
  await shot;
  // The older capture would have put the caret back off over the newer frame.
  assert.strictEqual(paints.length, 1);
});

// Measured on a pane resized while a video played: an override sent with a capture in flight was
// undone when that capture finished (5 in 5), and every capture after it came out at the old size.
test("a viewport change made during a capture is applied again once the capture is done", async () => {
  const { created } = contents();
  created.initialized = true;
  created.painting = true;
  created.frameRate = 1000;
  created.fitWindowToViewport = async () => {};
  created.invalidate = () => {};
  const overrides = [];
  let answer;
  created.session.send = (method, params) => {
    if (method === "Emulation.setDeviceMetricsOverride") overrides.push(`${params.width}x${params.height}`);
    if (method === "Page.captureScreenshot") return new Promise((resolve) => { answer = resolve; });
    return Promise.resolve({});
  };
  created.captureFrame = () => created.session.send("Page.captureScreenshot");
  created.capture.dirty = true;
  created.pumpCapture();
  assert.strictEqual(created.capture.inFlight, 1);
  created.setViewport(750, 945, 1.6);
  await settle();
  assert.deepStrictEqual(overrides, ["750x945"]);
  answer({});
  await settle();
  assert.deepStrictEqual(overrides, ["750x945", "750x945"]);
  // With nothing in flight the next change is sent once.
  created.setViewport(600, 800, 1.6);
  await settle();
  assert.deepStrictEqual(overrides, ["750x945", "750x945", "600x800"]);
});

// Measured on Hacker News at dsf 1.6: device-size screencast frames sent while a capture was in
// flight were sometimes the CSS picture stretched to device size — the page zoomed in.
test("a screencast frame sent while a capture ran is not drawn, only asks for a capture", async () => {
  const pictures = new Map([["QQ==", picture()], ["Qg==", picture(5)]]);
  const { created, paints } = screencastContents(pictures);
  // The pane last drew a picture both frames below differ from.
  created.capture.lastCast = picture(3);
  const captures = [];
  created.requestCapture = () => captures.push(Date.now());
  created.capture.inFlight = 1;
  created.onScreencastFrame({ sessionId: 1, data: "Qg==" });
  await settle();
  assert.deepStrictEqual(paints, []);
  assert.strictEqual(captures.length, 1);
  // With no capture running the same kind of frame is drawn as before.
  created.capture.inFlight = 0;
  created.onScreencastFrame({ sessionId: 2, data: "QQ==" });
  await settle();
  assert.strictEqual(paints.length, 1);
});

test("a screencast frame sent while a capture ran is drawn when the browser draws at the tab's scale", async () => {
  const pictures = new Map([["Qg==", picture(5)]]);
  const { created, paints } = screencastContents(pictures);
  // #231: at the default zoom the browser is forced to the scale the tab is emulated at.
  created.engine.browserScale = 2;
  created.capture.lastCast = picture(3);
  const captures = [];
  created.requestCapture = () => captures.push(Date.now());
  created.capture.inFlight = 1;
  created.onScreencastFrame({ sessionId: 1, data: "Qg==" });
  await settle();
  assert.strictEqual(paints.length, 1);
  assert.strictEqual(captures.length, 0);
});

test("a frame waiting out the idle interval goes out once the rate is raised", async () => {
  const pictures = new Map([["QQ==", picture()], ["Qg==", picture(5)]]);
  const { created, paints } = screencastContents(pictures);
  created.capture.lastCast = picture(3);
  created.frameRate = 4;
  created.capture.lastAt = Date.now();
  created.presentScreencastFrame("Qg==");
  await settle();
  assert.deepStrictEqual(paints, [], "drawn inside the 250ms idle interval");
  // 30fps: the 33ms interval since `lastAt` is still running, so the frame waits for its rest.
  created.setFrameRate(30);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.strictEqual(paints.length, 1);
});

test("an invalidate lets the next frame skip the frame interval", async () => {
  const pictures = new Map([["Qg==", picture(5)]]);
  const { created, paints } = screencastContents(pictures);
  created.capture.lastCast = picture(3);
  created.capture.screencast = true;
  // The capture behind the invalidate's grace is not what this is about.
  created.requestCapture = () => {};
  // The 8fps playback tier, a frame drawn just now: the next one would wait ~125ms.
  created.frameRate = 8;
  created.capture.lastAt = Date.now();
  created.presentScreencastFrame("Qg==");
  await settle();
  assert.deepStrictEqual(paints, []);
  created.invalidate();
  await settle();
  assert.strictEqual(paints.length, 1);
  assert.strictEqual(created.capture.expedite, false, "only one frame is let through");
});

// Measured on Hacker News at dsf 1.6: 1440x1799 frames for a 1440x1800 pane, the top rows of the
// right picture.
test("a screencast frame a row short of the pane is drawn over the last one", async () => {
  const short = Buffer.alloc(4 * 1 * 4);
  short.writeUInt32LE(0xffffffff, 1 * 4);
  const pictures = new Map([["Qg==", { pixels: short, size: { width: 4, height: 1 } }]]);
  const { created, paints } = screencastContents(pictures);
  created.capture.lastCast = picture();
  const captures = [];
  created.requestCapture = () => captures.push(Date.now());
  created.presentScreencastFrame("Qg==");
  await settle();
  assert.strictEqual(captures.length, 0);
  // Only the pixel that changed; the missing bottom row is the last frame's.
  assert.deepStrictEqual(paints, [{ x: 1, y: 0, width: 1, height: 1 }]);
});

test("a screencast frame a row short is a capture request when nothing was drawn before it", async () => {
  const pictures = new Map([["Qg==", { pixels: Buffer.alloc(4 * 1 * 4), size: { width: 4, height: 1 } }]]);
  const { created, paints } = screencastContents(pictures);
  const captures = [];
  created.requestCapture = () => captures.push(Date.now());
  created.presentScreencastFrame("Qg==");
  await settle();
  assert.deepStrictEqual(paints, []);
  assert.strictEqual(captures.length, 1);
});

// The second of two captures in flight sometimes came back with the page shrunk into a corner.
test("only one capture is ever in flight", () => {
  const { created } = contents();
  created.painting = true;
  created.frameRate = 1000;
  let started = 0;
  created.captureFrame = () => { started += 1; return new Promise(() => {}); };
  created.capture.dirty = true;
  created.pumpCapture();
  // The frame interval has passed and the page changed again.
  created.capture.lastAt = 0;
  created.capture.dirty = true;
  created.pumpCapture();
  assert.strictEqual(started, 1);
  assert.strictEqual(created.capture.inFlight, 1);
});

// `capturePage` is what an agent screenshot, an inspect handoff and a recording keyframe use. It
// ran beside the frame pump, which is the two-in-flight case above.
test("an outside capture waits for the frame pump's capture and holds the slot while it runs", async () => {
  const { created } = contents();
  created.painting = true;
  created.frameRate = 1000;
  const sent = [];
  let answerShot;
  created.session.send = (method) => {
    sent.push(method);
    return method === "Page.captureScreenshot"
      ? new Promise((resolve) => { answerShot = resolve; })
      : Promise.resolve({});
  };
  let finishPump;
  let pumped = 0;
  created.captureFrame = () => { pumped += 1; return new Promise((resolve) => { finishPump = resolve; }); };
  created.capture.dirty = true;
  created.pumpCapture();
  assert.strictEqual(pumped, 1);
  const shot = created.capturePage();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepStrictEqual(sent, [], "asked for a screenshot while the pump's was in flight");
  finishPump();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepStrictEqual(sent, ["Page.captureScreenshot"]);
  // While it runs the pump does not start another.
  created.capture.dirty = true;
  created.capture.lastAt = 0;
  created.pumpCapture();
  assert.strictEqual(pumped, 1);
  answerShot({ data: "" });
  await shot.catch(() => {});
  assert.strictEqual(created.capture.inFlight, 1, "the slot went back to the pump");
  assert.strictEqual(pumped, 2);
});

// --- the user agent ---
//
// Measured on dogdrip.net: nginx answered 403 to `HeadlessChrome/155.0.0.0` and 200 to the same
// string with `Chrome/`, so the Chrome engine could not open a site the Electron engine could.

test("the browser user agent drops the headless marker and keeps the version", () => {
  const { browserUserAgent } = require("./engine.cjs");
  const headless = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    + "(KHTML, like Gecko) HeadlessChrome/155.0.0.0 Safari/537.36";
  assert.strictEqual(
    browserUserAgent(headless),
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36",
  );
  assert.strictEqual(browserUserAgent(""), null);
});

test("every session is given the browser user agent before its page runs", async () => {
  const { created } = contents();
  created.engine.userAgent = "UA Chrome/155";
  created.engine.downloadDirectory = () => "/tmp";
  const sent = [];
  const session = { id: "C", on() {}, send: async (method, params) => { sent.push([method, params]); return {}; } };
  await created.prepareSession(session, false);
  assert.deepStrictEqual(sent.find(([method]) => method === "Emulation.setUserAgentOverride"),
    ["Emulation.setUserAgentOverride", { userAgent: "UA Chrome/155" }]);
});

// Chrome on macOS rubber-bands the top-level page at either end of a wheel scroll, and the
// screencast drew each bounce: ±7 device px every frame, the whole pane shaking while the wheel
// came. The fix is the root's `overscroll-behavior` — on the top frame only, since a frame's root
// set to none would stop a wheel at the frame's end from scrolling the page.
test("every new document stops the top-level page bouncing, and only the top-level one", async () => {
  const sources = [];
  const engine = { connection: { send: async () => ({}) }, windowFor: () => null, debug: false, downloadDirectory: () => "/tmp" };
  const session = {
    id: "S", on() {},
    send: async (method, params) => {
      if (method === "Page.addScriptToEvaluateOnNewDocument") sources.push(params);
      return {};
    },
  };
  const created = new CdpWebContents(engine, "MAIN", session);
  await created.prepareSession(session, true);
  const script = sources.find((entry) => /overscroll-behavior/.test(entry.source));
  assert.ok(script, "no script sets overscroll-behavior");
  // Isolated world: the page cannot see or undo the script itself, only its effect.
  assert.ok(script.worldName && script.runImmediately);

  const vm = require("node:vm");
  function run(top) {
    const set = [];
    const window = {};
    window.top = top ? window : {};
    const document = { documentElement: { style: { setProperty: (...args) => set.push(args) } } };
    vm.runInNewContext(script.source, { window, document, MutationObserver: class { observe() {} } });
    return set;
  }
  assert.deepStrictEqual(run(true), [["overscroll-behavior", "none", "important"]]);
  assert.deepStrictEqual(run(false), []);
});

// The order Chrome sends on a reload of a page with one iframe, measured over CDP:
//   frameNavigated(main) → frameAttached(new iframe) → frameNavigated(new iframe)
// with no frameDetached for the old iframe. Keeping the old one meant every `f` round asked a
// frame that would never answer, one more per reload.
test("a reload leaves only the new document's frames", () => {
  const { created } = contents();
  const load = (iframe) => {
    created.onFrameNavigated({ id: "MAIN", url: "http://page.test/" }, "S");
    created.onFrameAttached({ frameId: iframe, parentFrameId: "MAIN" }, "S");
    created.onFrameNavigated({ id: iframe, parentId: "MAIN", url: "about:srcdoc" }, "S");
  };
  load("IFRAME-1");
  load("IFRAME-2");
  load("IFRAME-3");
  assert.deepStrictEqual(created.mainFrame.framesInSubtree.map((frame) => frame.frameId), ["IFRAME-3"]);
});

test("a subframe navigating drops its own children, not its siblings", () => {
  const { created } = contents();
  created.onFrameNavigated({ id: "MAIN", url: "http://page.test/" }, "S");
  created.onFrameAttached({ frameId: "A", parentFrameId: "MAIN" }, "S");
  created.onFrameAttached({ frameId: "B", parentFrameId: "MAIN" }, "S");
  created.onFrameAttached({ frameId: "A1", parentFrameId: "A" }, "S");
  created.onFrameNavigated({ id: "A", parentId: "MAIN", url: "http://ad.test/" }, "S");
  assert.deepStrictEqual(created.mainFrame.framesInSubtree.map((frame) => frame.frameId).sort(), ["A", "B"]);
});

// Chrome answers a key only after the page has handled it. Waiting for that answer before
// sending the next key let one key out per round trip, so a backlog from a busy page never
// drained: keys 30ms apart were still ~300ms late twenty keys after a 300ms stall.
test("input is sent in order without waiting for Chrome's answer to the one before", async () => {
  const { created } = contents();
  created.measureInputScale = async () => 1;
  const sent = [];
  const answers = [];
  created.session.send = (method, params) => {
    sent.push(params.key || params.type || params.text);
    return new Promise((resolve) => answers.push(resolve));
  };
  const first = created.sendInput("Input.dispatchKeyEvent", { type: "keyDown", key: "a" });
  created.sendInput("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1, buttons: 0 });
  created.sendInput("Input.dispatchKeyEvent", { type: "keyDown", key: "b" });
  created.sendInput("Input.insertText", { text: "c" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepStrictEqual(sent, ["a", "mouseMoved", "b", "c"], "all four are out before any answer");
  answers[0]({ ok: true });
  assert.deepStrictEqual(await first, { ok: true }, "the caller still gets Chrome's answer");
});

// Measured in a real tmux pane at dsf 1.6: clicks within the cache's three seconds landed at
// 1/1.6 of the way (5 of 12 per run), putting the caret lines away from where the user clicked.
test("a press measures the input skew afresh; a move inside the cache window does not", async () => {
  const { created } = contents();
  let probes = 0;
  created.measureInputScale = async () => { probes += 1; return 1.6; };
  created.session.send = async () => ({});
  await created.sendInput("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10, buttons: 0 });
  assert.strictEqual(probes, 1);
  await created.sendInput("Input.dispatchMouseEvent", { type: "mouseMoved", x: 11, y: 10, buttons: 0 });
  assert.strictEqual(probes, 1, "a plain move uses the cached value");
  await created.sendInput("Input.dispatchMouseEvent", { type: "mousePressed", x: 12, y: 10, button: "left", buttons: 1 });
  assert.strictEqual(probes, 2, "a press re-measures");
});

// With the browser forced to 2 and the tab emulated at 1.6, clicks landed at 1.25x — a ratio of
// 0.8 that a list of only 1 and 1.6 dropped as a missed probe.
test("the input skew is accepted at the ratio between the real and emulated scales", async () => {
  const { created } = contents();
  created.engine.scaleFactor = 2;
  created.deviceScaleFactor = 1.6;
  created.frames.set(created.mainFrameId || created.targetId, { isolatedContextId: 7 });
  let seen = null;
  created.evaluateIn = async (_session, _context, expression) => (expression.includes("seen: globalThis.__twebProbe") ? { seen, devicePixelRatio: 1.6 } : undefined);
  created.session.send = async () => ({});
  seen = [17 / 0.8, 13 / 0.8];
  assert.strictEqual(await created.measureInputScale(), 0.8);
  seen = [17 / 1.6, 13 / 1.6];
  assert.strictEqual(await created.measureInputScale(), 1.6);
  seen = [17, 13];
  assert.strictEqual(await created.measureInputScale(), 1);
  created.inputScale = 1;
  seen = [5, 5];
  assert.strictEqual(await created.measureInputScale(), 1, "a probe that missed keeps the last value");
});

// 2026-11-23: platform-portal had a 50% zoom saved in the engine profile. The page's viewport was
// twice what the pane's point was converted for, and every mouse click landed at half its point —
// inside the iframe that covers the page, on nothing — while `f` still worked.
test("a zoom Chrome applies on its own divides every mouse point, press and release alike", async () => {
  const { created } = contents();
  created.deviceScaleFactor = 1.6;
  created.frames.set(created.mainFrameId || created.targetId, { isolatedContextId: 7 });
  let devicePixelRatio = 0.8;
  created.evaluateIn = async (_session, _context, expression) =>
    (expression.includes("seen: globalThis.__twebProbe") ? { seen: [17, 13], devicePixelRatio } : undefined);
  const sent = [];
  created.session.send = async (method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type !== "mouseMoved") sent.push(params);
    return {};
  };
  await created.sendInput("Input.dispatchMouseEvent", { type: "mousePressed", x: 60, y: 59.5, button: "left", buttons: 1 });
  await created.sendInput("Input.dispatchMouseEvent", { type: "mouseReleased", x: 60, y: 59.5, button: "left", buttons: 0 });
  assert.deepStrictEqual(sent.map(({ type, x, y }) => [type, x, y]),
    [["mousePressed", 120, 119], ["mouseReleased", 120, 119]], "both at the page's CSS point");

  // Chrome's zoom back to 100%: points go as they are again, from the next press.
  devicePixelRatio = 1.6;
  sent.length = 0;
  await created.sendInput("Input.dispatchMouseEvent", { type: "mousePressed", x: 60, y: 59.5, button: "left", buttons: 1 });
  assert.deepStrictEqual(sent.map(({ x, y }) => [x, y]), [[60, 59.5]]);
});

test("only a plausible zoom is read from devicePixelRatio", () => {
  const { created } = contents();
  created.deviceScaleFactor = 1.6;
  assert.strictEqual(created.browserZoomFrom(0.8), 0.5);
  assert.strictEqual(created.browserZoomFrom(1.6), 1);
  assert.strictEqual(created.browserZoomFrom(1.6005), 1, "rounding is not a zoom");
  assert.strictEqual(created.browserZoomFrom(undefined), 1);
  assert.strictEqual(created.browserZoomFrom(0.01), 1);
});

test("a frame at the forced browser scale is the viewport, not the window", () => {
  const viewport = { width: 900, height: 1125 };
  // Forced to 2 under an emulated 1.6: Chrome sent 1800x2250, which was dropped as the window's.
  assert.ok(isViewportFrame({ width: 1800, height: 2250 }, viewport, 1.6, 2));
  // A window frame in device pixels sizes the window in DIPs.
  assert.deepEqual(windowArea({ width: 1800, height: 2008 }, 2), { width: 900, height: 1004 });
  assert.deepEqual(windowArea({ width: 900, height: 1004 }, 0), { width: 900, height: 1004 });
});

// Measured at zoom 0.8 on a 1440x900 pane: the 1800x1126 browser-scale frames held the device
// picture 1:1 in their top-left; scaled down to the pane, the page shrank to 80% on every scroll.
test("a frame at the forced browser scale is never drawn; it asks for a capture", async () => {
  const { created, paints, captures } = cssContents();
  created.engine.scaleFactor = 2;
  created.deviceScaleFactor = 1.6;
  created.viewport = { width: w / 2, height: h / 2 };
  created.frameSize = { width: Math.round(w / 2 * 1.6), height: Math.round(h / 2 * 1.6) };
  for (const data of ["QQ==", "Qg=="]) {
    created.presentScreencastFrame(data);
    await settle();
  }
  assert.deepStrictEqual(paints, []);
  assert.strictEqual(captures.length, 2);
});

// A hidden pane's Chrome tab used to stop only its screencast: the launch flags that keep a
// visible pane unthrottled kept the hidden page running rAF and compositing. Minimizing the
// target window is what makes Chrome treat it as hidden (measured: 121 rAF/2s -> 0).
test("a tab that paints nothing is minimized, unless it is making sound", () => {
  assert.strictEqual(hiddenWindowState({ painting: false, audible: false }), "minimized");
  assert.strictEqual(hiddenWindowState({ painting: false, audible: true }), "normal");
  assert.strictEqual(hiddenWindowState({ painting: true, audible: false }), "normal");
});

function recordingContents() {
  const sent = [];
  const engine = {
    connection: {
      send: async (method, params) => {
        sent.push({ method, params });
        if (method === "Browser.getWindowForTarget") return { windowId: 7 };
        if (method === "Browser.getWindowBounds") return { bounds: { width: 800, height: 600, windowState: "normal" } };
        return {};
      },
    },
    windowFor: () => null,
  };
  const session = { id: "S", on() {}, send: async () => ({}) };
  const created = new CdpWebContents(engine, "MAIN", session);
  // The window state is under test, not the frame pump that painting also restarts.
  created.startScreencast = async () => {};
  created.requestCapture = () => {};
  return { created, states: () => sent.filter((c) => c.method === "Browser.setWindowBounds").map((c) => c.params.bounds) };
}

test("stopping and starting painting minimizes and restores the target window", async () => {
  const { created, states } = recordingContents();
  created.stopPainting();
  await created.windowStateChain;
  assert.deepStrictEqual(states(), [{ windowState: "minimized" }]);
  created.startPainting();
  await created.windowStateChain;
  // Restored, then re-fitted to the viewport the window could not take while minimized.
  assert.strictEqual(states()[1].windowState, "normal");
  assert.strictEqual(created.windowState, "normal");
});

test("a resize of a hidden pane does not un-minimize its window", async () => {
  const { created, states } = recordingContents();
  created.stopPainting();
  await created.windowStateChain;
  created.viewport = { width: 1000, height: 700 };
  await created.fitWindowToViewport();
  assert.deepStrictEqual(states(), [{ windowState: "minimized" }]);
});

test("stop then start in one turn ends normal, in order", async () => {
  const { created, states } = recordingContents();
  created.stopPainting();
  created.startPainting();
  await created.windowStateChain;
  await created.windowStateChain;
  assert.strictEqual(created.windowState, "normal");
  // Each step reads the state at the time it runs, so the stop that was overtaken does nothing
  // rather than minimizing a tab that is painting again.
  const kinds = states().map((b) => b.windowState).filter(Boolean);
  assert.ok(kinds.length === 0 || kinds.at(-1) === "normal", `ended ${kinds.at(-1)}`);
});

test("sound starting on a hidden tab restores it; sound stopping minimizes it again", async () => {
  const { created } = recordingContents();
  created.stopPainting();
  await created.windowStateChain;
  assert.strictEqual(created.windowState, "minimized");
  created.onBinding({ name: "__twebAudio", payload: JSON.stringify({ playing: true, audible: true }) }, "S");
  await created.windowStateChain;
  assert.strictEqual(created.windowState, "normal");
  created.onBinding({ name: "__twebAudio", payload: JSON.stringify({ playing: false, audible: false }) }, "S");
  await created.windowStateChain;
  assert.strictEqual(created.windowState, "minimized");
});

// A bitmap whose every pixel carries its own row and column, so a test can say where a pixel came
// from. `tag` marks which frame it belongs to.
function grid(width, height, tag) {
  const out = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) out.set([y, x, tag, 255], (y * width + x) * 4);
  }
  return out;
}
const at = (bitmap, width, x, y) => [...bitmap.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)];

// A 1000x490 pane at zoom 0.8 is a 1250x612.5 CSS viewport; Chrome rounds it to 613 and sends
// 2000x981 for a 2000x980 pane. Every frame was refused, and an animated page was drawn by
// back-to-back captures. The extra row is below the viewport, so it is cropped off the bottom.
test("a frame a row long is cropped to the pane, top-aligned", () => {
  const got = { width: 4, height: 4 };
  const fitted = fitNearFrame(grid(4, 4, 7), got, null, { width: 4, height: 3 });
  assert.equal(fitted.length, 4 * 3 * 4);
  assert.deepStrictEqual(at(fitted, 4, 2, 0), [0, 2, 7]);
  assert.deepStrictEqual(at(fitted, 4, 3, 2), [2, 3, 7]);
});

test("a frame a column long is cropped on the right", () => {
  const fitted = fitNearFrame(grid(5, 3, 7), { width: 5, height: 3 }, null, { width: 4, height: 3 });
  assert.deepStrictEqual(at(fitted, 4, 3, 1), [1, 3, 7]);
});

// Measured on Hacker News at dsf 1.6: 1440x1799 frames for a 1440x1800 pane, the top rows of the
// right picture. The missing row is kept from the frame before.
test("a frame a row short keeps the missing row from the frame before", () => {
  const want = { width: 4, height: 3 };
  const fitted = fitNearFrame(grid(4, 2, 7), { width: 4, height: 2 }, grid(4, 3, 1), want);
  assert.deepStrictEqual(at(fitted, 4, 1, 1), [1, 1, 7]);
  assert.deepStrictEqual(at(fitted, 4, 1, 2), [2, 1, 1]);
});

test("one dimension long and the other short is cropped and filled", () => {
  const want = { width: 4, height: 3 };
  const fitted = fitNearFrame(grid(3, 4, 7), { width: 3, height: 4 }, grid(4, 3, 1), want);
  assert.deepStrictEqual(at(fitted, 4, 2, 2), [2, 2, 7]);
  assert.deepStrictEqual(at(fitted, 4, 3, 2), [2, 3, 1], "the missing column comes from before");
});

test("a short frame with nothing to fill from, or one off by more than two, is refused", () => {
  assert.equal(fitNearFrame(grid(4, 2, 7), { width: 4, height: 2 }, null, { width: 4, height: 3 }), null);
  assert.equal(fitNearFrame(grid(4, 6, 7), { width: 4, height: 6 }, null, { width: 4, height: 3 }), null);
  // A CSS-pixel frame at half the pane's size is not a rounding error, and stays a signal only.
  assert.equal(fitNearFrame(grid(10, 5, 7), { width: 10, height: 5 }, grid(20, 10, 1), { width: 20, height: 10 }), null);
});

// A link drag on the Chrome engine started the OS drag session in Chrome's browser process, and
// macOS kept its drag image — the link's title and URL — in a window at the dragging level over
// every app, after the release that arrived over CDP. Observed on a live engine: a level-500 window
// spanning both displays, untouched by reload, tab switch or the pane's frames, and still there
// after `Input.cancelDragging`. Intercepting the drag stops Chrome starting the OS session.
test("the top-level session intercepts drags rather than letting Chrome start an OS drag", async () => {
  const { created } = contents();
  created.engine.downloadDirectory = () => "/tmp";
  const sent = [];
  const handlers = {};
  const session = {
    id: "S",
    on(event, handler) { handlers[event] = handler; },
    send: async (method, params) => { sent.push([method, params]); return {}; },
  };
  await created.prepareSession(session, true);
  assert.deepStrictEqual(sent.find(([method]) => method === "Input.setInterceptDrags"),
    ["Input.setInterceptDrags", { enabled: true }]);
});

function dragContents() {
  const { created } = contents();
  created.measureInputScale = async () => 1;
  const sent = [];
  created.session.send = async (method, params) => { sent.push([method, params]); return {}; };
  return { created, sent };
}

const DRAG_DATA = { items: [{ mimeType: "text/uri-list", data: "https://portal.test/templates" }], dragOperationsMask: 1 };

test("an intercepted drag is finished on the page: enter, over, then drop at the release", async () => {
  const { created, sent } = dragContents();
  await created.sendInput("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 10, button: "left", buttons: 1 });
  // Chrome's answer to the press turning into a drag (recorded by `initialize`'s listener, below).
  created.interceptedDrag = DRAG_DATA;
  await created.sendInput("Input.dispatchMouseEvent", { type: "mouseMoved", x: 20, y: 12, button: "left", buttons: 1 });
  await created.sendInput("Input.dispatchMouseEvent", { type: "mouseMoved", x: 30, y: 14, button: "left", buttons: 1 });
  await created.sendInput("Input.dispatchMouseEvent", { type: "mouseReleased", x: 40, y: 16, button: "left", buttons: 0 });
  assert.deepStrictEqual(sent.map(([method, params]) => [method, params.type]), [
    ["Input.dispatchMouseEvent", "mousePressed"],
    ["Input.dispatchDragEvent", "dragEnter"],
    ["Input.dispatchDragEvent", "dragOver"],
    ["Input.dispatchDragEvent", "drop"],
  ]);
  assert.deepStrictEqual(sent[3][1], { type: "drop", x: 40, y: 16, modifiers: 0, data: DRAG_DATA });
  // The drag is over: the next move is a mouse move again.
  await created.sendInput("Input.dispatchMouseEvent", { type: "mouseMoved", x: 50, y: 16, buttons: 0 });
  assert.deepStrictEqual(sent.at(-1)[0], "Input.dispatchMouseEvent");
});

test("the real event listener records the intercepted drag", async () => {
  const handlers = {};
  const engine = { connection: { send: async () => ({}) }, windowFor: () => null, debug: false, downloadDirectory: () => "/tmp" };
  const session = { id: "S", on(event, handler) { handlers[event] = handler; }, send: async () => ({ frameTree: { frame: { id: "MAIN", url: "about:blank" } } }) };
  const created = new CdpWebContents(engine, "MAIN", session);
  created.applyMetrics = async () => {};
  created.startScreencast = async () => {};
  await created.initialize("MAIN");
  assert.ok(handlers["Input.dragIntercepted"], "initialize listens for Input.dragIntercepted");
  handlers["Input.dragIntercepted"]({ data: DRAG_DATA });
  assert.deepStrictEqual(created.interceptedDrag, DRAG_DATA);
});

test("a move with no button held cancels an intercepted drag whose release was lost", async () => {
  const { created, sent } = dragContents();
  created.interceptedDrag = DRAG_DATA;
  await created.sendInput("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5, buttons: 0 });
  assert.deepStrictEqual(sent.map(([method, params]) => [method, params.type]), [["Input.dispatchDragEvent", "dragCancel"]]);
  assert.strictEqual(created.interceptedDrag, null);
});

// Ownership: with no drag intercepted, clicks, text-selection drags and plain moves go out exactly
// as they did — a selection drag is not drag-and-drop, and Chrome never reports one as a drag.
test("with no drag intercepted, mouse input is sent unchanged", async () => {
  const { created, sent } = dragContents();
  const events = [
    { type: "mousePressed", x: 1, y: 2, button: "left", buttons: 1, clickCount: 1 },
    { type: "mouseMoved", x: 3, y: 4, button: "left", buttons: 1 },
    { type: "mouseReleased", x: 5, y: 6, button: "left", buttons: 0, clickCount: 1 },
    { type: "mouseMoved", x: 7, y: 8, button: "none", buttons: 0 },
  ];
  for (const event of events) await created.sendInput("Input.dispatchMouseEvent", event);
  assert.deepStrictEqual(sent, events.map((event) => ["Input.dispatchMouseEvent", event]));
});

// --- a capture on a dead link ------------------------------------------------------------------
//
// 2026-12-28: a hosted engine's CDP socket closed, and the capture pump asked again at once for
// thirteen days — ~98% CPU, a 12.7GB log of `capture failed Page.captureScreenshot: CDP connection
// closed`. A send on a closed connection rejects without any I/O, so with `expedite` set (a frame
// announced but never drawn) fail → finally → pump → fail was a chain of microtasks that never
// yielded: no timer ran (the orphan watchdog), no signal was handled (SIGTERM), and the rebuild that
// `engine "disconnected"` starts never got its turn. These use the real CdpConnection so the
// rejection is exactly the one Chrome's socket closing produces.
const { CdpConnection } = require("./connection.cjs");

class FakeSocket extends EventTarget {
  send() {}
  close() { this.dispatchEvent(new Event("close")); }
}

// A tab on a real connection over a socket that never answers, with every send counted. The count
// is capped so a regression fails the test instead of hanging the runner.
function linkedContents({ cap = 100_000 } = {}) {
  const socket = new FakeSocket();
  const connection = new CdpConnection(socket);
  const engine = { connection, windowFor: () => null, debug: false };
  const created = new CdpWebContents(engine, "T", connection.session("S"));
  created.painting = true;
  const sends = { count: 0 };
  const send = connection.send.bind(connection);
  connection.send = (...args) => {
    sends.count += 1;
    if (sends.count >= cap) created.destroyed = true;
    return send(...args);
  };
  return { created, connection, socket, sends };
}

test("a closed CDP link stops the capture pump instead of retrying it in a microtask loop", async () => {
  const { created, socket, sends } = linkedContents();
  created.capture.expedite = true;
  created.requestCapture();
  socket.close();
  // A timer queued now must run before the pump has spun: that is the event loop still breathing.
  const atTimer = await new Promise((resolve) => setTimeout(() => resolve(sends.count), 0));
  assert.ok(atTimer <= 2, `the event loop was starved: ${atTimer} sends before a 0ms timer ran`);
  await wait(100);
  assert.ok(sends.count <= 2, `captures kept being asked of a closed link: ${sends.count}`);
  // A later request (an invalidate, a screencast signal) does not restart it either.
  created.requestCapture();
  await wait(20);
  assert.ok(sends.count <= 2, `a request restarted captures on a closed link: ${sends.count}`);
  assert.strictEqual(created.capture.dirty, false);
});

// The recovery is not new code: the connection's "close" makes the engine report "disconnected",
// and backend.cjs's `forgetEngine` → main.cjs's `rebuildLostTabs` rebuild the tab on a fresh engine
// (backend.test.cjs covers that wiring). What this checks is that the recovery gets to run at all
// while a capture was pending — it needs timers and I/O, which the microtask loop starved.
test("the rebuild the closed link starts gets its turn while a capture was pending", async () => {
  const { created, connection, socket, sends } = linkedContents();
  let rebuiltAfter = null;
  connection.on("close", () => setTimeout(() => { rebuiltAfter = sends.count; }, 0));
  created.capture.expedite = true;
  created.requestCapture();
  socket.close();
  await wait(50);
  assert.notStrictEqual(rebuiltAfter, null, "the rebuild never ran");
  assert.ok(rebuiltAfter <= 2, `the rebuild waited out ${rebuiltAfter} failed captures`);
});

// A failure that is not a dead link (a timeout, a target that refused one screenshot) is retried,
// but backed off: the next try is a timer, never a microtask, and the gap grows while it keeps failing.
test("repeated capture failures back off on a timer, and a success resets the backoff", async () => {
  const { created } = contents();
  created.painting = true;
  let fail = true;
  const asked = [];
  created.captureClip = async () => ({});
  created.session.send = (method) => {
    if (method !== "Page.captureScreenshot") return Promise.resolve({});
    asked.push(Date.now());
    // Capped, so a regression fails here rather than spinning the runner forever.
    if (asked.length >= 1000) created.destroyed = true;
    if (fail) return Promise.reject(new Error("Page.captureScreenshot: Internal error"));
    // Answered. Destroyed on the way back so the test needs no decoder; the count is reset before
    // the destroyed check, which is what this asserts.
    created.destroyed = true;
    return Promise.resolve({ data: "" });
  };
  created.capture.expedite = true;
  created.requestCapture();
  // Even expedited, the second try waits: a failure clears the expedite and arms the timer.
  const atTimer = await new Promise((resolve) => setTimeout(() => resolve(asked.length), 0));
  assert.strictEqual(atTimer, 1, `a failed capture was retried before a 0ms timer ran (${asked.length} tries)`);
  assert.ok(created.capture.timer, "the retry is armed on a timer");
  await wait(700);
  assert.ok(asked.length >= 3 && asked.length <= 6, `expected a few backed-off retries in 700ms, got ${asked.length}`);
  const gaps = asked.slice(1).map((at, i) => at - asked[i]);
  for (let i = 1; i < gaps.length; i += 1) {
    assert.ok(gaps[i] >= gaps[i - 1] - 5, `the backoff shrank: ${gaps.join(",")}`);
  }
  assert.ok(created.capture.failures >= 3);
  // The page answers again: the count is cleared, so a later bad frame is retried promptly.
  fail = false;
  await wait(800);
  assert.strictEqual(created.capture.failures, 0);
});
