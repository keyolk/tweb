"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  clampFps, fitWithin, sendDelay, windowPoint, refusesAgentInput, paintMatchesSurface, DEFAULT_FPS, MAX_FPS,
  watchView, personViewport, addDamage, patchRect, FULL_DAMAGE,
} = require("./watch-stream.cjs");

test("a frame is scaled down to the watcher's pane, keeping its aspect", () => {
  assert.deepEqual(fitWithin({ width: 2880, height: 1800 }, { maxWidth: 1440, maxHeight: 1440 }),
    { width: 1440, height: 900 });
  assert.deepEqual(fitWithin({ width: 2000, height: 1000 }, { maxWidth: 4000, maxHeight: 400 }),
    { width: 800, height: 400 });
});

test("a frame is never scaled up past the page's own pixels", () => {
  assert.deepEqual(fitWithin({ width: 800, height: 600 }, { maxWidth: 3000, maxHeight: 3000 }),
    { width: 800, height: 600 });
  // A watcher that sent no size gets the frame as it is.
  assert.deepEqual(fitWithin({ width: 800, height: 600 }, {}), { width: 800, height: 600 });
});

test("frames are paced to the watch rate, and the first goes at once", () => {
  assert.equal(sendDelay(1000, 0, 4), 0);
  assert.equal(sendDelay(1100, 1000, 4), 150);
  assert.equal(sendDelay(1300, 1000, 4), 0);
});

test("a rate out of range is clamped rather than refused", () => {
  assert.equal(clampFps(undefined), DEFAULT_FPS);
  assert.equal(clampFps(0), DEFAULT_FPS);
  assert.equal(clampFps(1000), MAX_FPS);
  assert.equal(clampFps(2.4), 2);
});

test("a click lands at the same fraction of the window as of the frame", () => {
  assert.deepEqual(windowPoint({ fx: 0.5, fy: 0.25 }, [1001, 401]), { x: 500, y: 100 });
  // Off the frame (a click on the status row) is pinned to the edge, not sent outside the page.
  assert.deepEqual(windowPoint({ fx: 1.7, fy: -3 }, [1001, 401]), { x: 1000, y: 0 });
});

test("while a person holds control, agent input is refused and reading is not", () => {
  assert.equal(refusesAgentInput("act", "token"), true);
  assert.equal(refusesAgentInput("type", "token"), true);
  assert.equal(refusesAgentInput("navigate", "token"), true);
  assert.equal(refusesAgentInput("snapshot", "token"), false);
  assert.equal(refusesAgentInput("eval", "token"), false);
  assert.equal(refusesAgentInput("act", null), false);
});

test("the encode worker answers with a PNG, base64", async () => {
  const { Worker } = require("node:worker_threads");
  const path = require("node:path");
  const worker = new Worker(path.join(__dirname, "watch-encode-worker.cjs"));
  const bitmap = new Uint8Array(4 * 3 * 4).fill(200).buffer;
  const reply = await new Promise((resolve) => {
    worker.once("message", resolve);
    worker.postMessage({ id: 9, bitmap, width: 4, height: 3 }, [bitmap]);
  });
  await worker.terminate();
  assert.equal(reply.id, 9);
  assert.equal(reply.error, undefined);
  const png = Buffer.from(reply.png, "base64");
  assert.deepEqual([...png.subarray(1, 4)], [...Buffer.from("PNG")]);
  assert.equal(png.readUInt32BE(16), 4);
  assert.equal(png.readUInt32BE(20), 3);
});

test("a paint of the collapsed surface, or from before a resize, is not sent to a watcher", () => {
  // Device pixels at dsf 2 against a logical content size: the same shape is a match.
  assert.equal(paintMatchesSurface({ width: 2560, height: 1440 }, [1280, 720]), true);
  assert.equal(paintMatchesSurface({ width: 2560, height: 2 }, [1280, 720]), false);
  assert.equal(paintMatchesSurface({ width: 2560, height: 1440 }, [1280, 1]), false);
  assert.equal(paintMatchesSurface({ width: 2560, height: 1440 }, [1280, 900]), false);
  assert.equal(paintMatchesSurface({ width: 0, height: 0 }, [1280, 720]), false);
});

test("a watcher's screen is taken only when every field is a sane size", () => {
  assert.deepEqual(watchView({ cols: 202, rows: 96, width: 2424, height: 2400 }),
    { cols: 202, rows: 96, width: 2424, height: 2400 });
  for (const bad of [undefined, null, {}, { cols: 0, rows: 96, width: 1, height: 1 },
    { cols: 2.5, rows: 96, width: 1, height: 1 }, { cols: 202, rows: 96, width: -1, height: 2400 },
    { cols: 202, rows: 96, width: 1e9, height: 2400 }]) {
    assert.equal(watchView(bad), null, JSON.stringify(bad));
  }
});

test("the page is laid out for the person watching: their pixels, or the pane's cell width", () => {
  const view = { cols: 200, rows: 100, width: 2000, height: 2000 };
  // 10px cells, no wider than the pane's 16: the viewer's own pixels, so frames need no resize.
  assert.deepEqual(personViewport([{ token: "a", view, viewAt: 1 }], null, 16),
    { cols: 200, rows: 100, width: 2000, height: 2000 });
  // Wider than the pane's 8px cells: 8px cells, 1600 wide, and the 1:1 aspect makes it 1600 high.
  assert.deepEqual(personViewport([{ token: "a", view, viewAt: 1 }], null, 8),
    { cols: 200, rows: 100, width: 1600, height: 1600 });
  // Nobody with a screen (an older viewer) leaves the pane its own size.
  assert.equal(personViewport([{ token: "a", view: null, viewAt: 1 }], null, 8), null);
  assert.equal(personViewport(new Set(), null, 8), null);
});

test("the person holding control decides the layout, else whoever came or resized last", () => {
  const wide = { token: "wide", view: { cols: 200, rows: 50, width: 2000, height: 1000 }, viewAt: 1 };
  const tall = { token: "tall", view: { cols: 100, rows: 100, width: 1000, height: 2000 }, viewAt: 2 };
  assert.equal(personViewport([wide, tall], null, 8).cols, 100);
  assert.equal(personViewport([wide, tall], "wide", 8).cols, 200);
  assert.equal(personViewport(new Set([tall, wide]), "wide", 8).cols, 200);
});

test("damage collects into one box, and an unknown rectangle means the whole frame", () => {
  let damage = addDamage(null, { x: 10, y: 10, width: 5, height: 5 });
  damage = addDamage(damage, { x: 30, y: 2, width: 4, height: 4 });
  assert.deepEqual(damage, { x: 10, y: 2, width: 24, height: 13 });
  assert.equal(addDamage(damage, undefined), FULL_DAMAGE);
  assert.equal(addDamage(FULL_DAMAGE, { x: 0, y: 0, width: 1, height: 1 }), FULL_DAMAGE);
  // Fractional rectangles round outward, so no changed pixel is left out.
  assert.deepEqual(addDamage(null, { x: 1.5, y: 1.5, width: 2.2, height: 1 }), { x: 1, y: 1, width: 3, height: 1 });
});

test("a patch needs the viewer's image to be this frame's size and the damage to be small", () => {
  const size = { width: 1000, height: 1000 };
  const small = { x: 990, y: -5, width: 50, height: 20 };
  assert.deepEqual(patchRect(small, size, size), { x: 990, y: 0, width: 10, height: 15 });
  assert.equal(patchRect(small, size, null), null, "nothing drawn yet");
  assert.equal(patchRect(small, size, { width: 999, height: 1000 }), null, "another size on screen");
  assert.equal(patchRect(FULL_DAMAGE, size, size), null);
  assert.equal(patchRect({ x: 0, y: 0, width: 1000, height: 500 }, size, size), null, "half the frame");
  assert.equal(patchRect({ x: 2000, y: 0, width: 5, height: 5 }, size, size), null, "outside the frame");
});
