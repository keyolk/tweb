"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  clampFps, fitWithin, sendDelay, windowPoint, refusesAgentInput, paintMatchesSurface, DEFAULT_FPS, MAX_FPS,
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
