"use strict";

// The orphan watchdog, run on its own thread.
//
// `orphan-watch.cjs` decides WHEN an engine is orphaned; this decides who gets to act on it. It used
// to be a `setInterval` on the main thread, and on 2026-12-28 that was found not to run at all: a
// hosted engine's main thread was in a loop of microtasks (a capture retried on a closed CDP link,
// see cdp/web-contents.cjs `captureFailed`), and a loop of microtasks never lets a timer run. The
// engine sat at ppid 1 for thirteen days at ~98% CPU, and SIGTERM — which Electron also turns into
// a task for the same main thread — did nothing either; it took SIGKILL. Reproduced on Electron
// 43.2.0: with the loop running, the watchdog's ticks stop and the engine survives both orphaning
// and SIGTERM; without it, the same engine quits within a second of being orphaned.
//
// A worker thread has its own event loop, so whatever the main thread is doing the check still
// runs. It asks first: `onOrphaned` (main.cjs calls `app.quit()`, which removes the pane images on
// the way out). If the process is still alive `graceMs` later, the quit did not happen — the main
// thread is stuck, or the quit was cancelled — and the worker kills the process. `process.exit()`
// would not do: in a worker it ends the worker thread only. SIGKILL skips the teardown, so it is
// the backstop, not the path.
//
// One file for both sides, the worker started from `__filename`: the bundle (crates/tweb-pane
// engine_app.rs) is checked for every `require("./…")` an embedded module makes, and a worker
// script named only in a `new Worker(path)` is not a require, so a separate file could ship
// missing without any test noticing.

const fs = require("node:fs");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const { isOrphaned, INIT_PID } = require("./orphan-watch.cjs");

const DEFAULT_INTERVAL_MS = 1000;
// Long enough for a healthy quit (main.cjs's own quit path gives the page backend 3s), short enough
// that a stuck orphan is gone in seconds rather than days.
const DEFAULT_GRACE_MS = 5000;

/**
 * One tick of the reaper. Pure, so the order — ask, wait, then kill — is testable without threads.
 *
 * @param {{ orphanedAt: number|null }} state carried between ticks
 * @param {{ orphaned: boolean, now: number, graceMs: number }} tick
 * @returns {"notify"|"kill"|null} what to do now
 */
function reaperStep(state, { orphaned, now, graceMs }) {
  if (!orphaned) return null;
  if (state.orphanedAt === null) {
    state.orphanedAt = now;
    return "notify";
  }
  return now - state.orphanedAt >= graceMs ? "kill" : null;
}

/**
 * Starts the watchdog thread.
 *
 * @param {object} options
 * @param {number|null} options.ownerPid see `orphan-watch.cjs` `watchedPid`; nothing is started without one
 * @param {() => void} options.onOrphaned called on the main thread, once, when the owner is gone
 * @param {number} [options.intervalMs] how often the parent is checked
 * @param {number} [options.graceMs] how long `onOrphaned` gets before the process is killed
 * @returns {{ stop: () => void }}
 */
function startOrphanReaper({ ownerPid, onOrphaned, intervalMs = DEFAULT_INTERVAL_MS, graceMs = DEFAULT_GRACE_MS }) {
  // No owner: started by hand or by a test, and `isOrphaned` would never say yes anyway.
  const owner = Number(ownerPid);
  if (!Number.isSafeInteger(owner) || owner <= INIT_PID) return { stop() {} };
  const worker = new Worker(__filename, { workerData: { orphanReaper: { ownerPid: owner, intervalMs, graceMs } } });
  worker.on("message", (message) => {
    if (message?.type === "orphaned") onOrphaned();
  });
  // A watchdog that fails to start must not take the engine with it; the engine then runs without
  // one, which is what it did before this thread existed.
  worker.on("error", (error) => console.error(`tweb: orphan reaper failed: ${error.message}`));
  // Never what keeps the process alive.
  worker.unref();
  return { stop: () => { void worker.terminate(); } };
}

function runWorker({ ownerPid, intervalMs, graceMs }) {
  const state = { orphanedAt: null };
  setInterval(() => {
    const action = reaperStep(state, { orphaned: isOrphaned(ownerPid, process.ppid), now: Date.now(), graceMs });
    if (action === "notify") {
      parentPort.postMessage({ type: "orphaned" });
    } else if (action === "kill") {
      // Straight to the descriptor: console.error in a worker is relayed through the main thread,
      // which is the thread that is stuck.
      try {
        fs.writeSync(2, `tweb: owner is gone and the engine did not quit within ${graceMs}ms; killing it\n`);
      } catch (_) { /* nobody is reading stderr; the kill matters, not the line */ }
      process.kill(process.pid, "SIGKILL");
    }
  }, intervalMs);
}

if (!isMainThread && workerData?.orphanReaper) runWorker(workerData.orphanReaper);

module.exports = { startOrphanReaper, reaperStep, DEFAULT_GRACE_MS, DEFAULT_INTERVAL_MS };
