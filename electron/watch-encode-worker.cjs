"use strict";

// PNG encodes for `tweb watch`, off the engine's main thread.
//
// `toPNG()` there blocks input for as long as it runs: 400ms p50 for a 2560x1312 frame on a loaded
// warren workspace (#325). A watch is a second consumer of every paint, so encoding there would
// slow the agent's own pane to show a person the same page. The bitmap is copied out on the main
// thread (`toBitmap()`, a few ms) and encoded here.

const { parentPort } = require("node:worker_threads");
const { encodePng } = require("./png-encode.cjs");

parentPort.on("message", (message) => {
  try {
    const bitmap = Buffer.from(message.bitmap);
    const { png } = encodePng(bitmap, message.width, message.height, { level: 3 });
    parentPort.postMessage({ id: message.id, png: png.toString("base64") });
  } catch (error) {
    parentPort.postMessage({ id: message.id, error: String(error?.message || error) });
  }
});
