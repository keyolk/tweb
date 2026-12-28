"use strict";

// Identical log lines in a row are written once and then counted.
//
// Measured 2026-12-28: a hosted engine wrote `tweb: capture failed Page.captureScreenshot: CDP
// connection closed` ~50,000 times a second for thirteen days, and engine-hosted.log reached 12.7GB
// on a disk that was 97% full. The loop itself is fixed in cdp/web-contents.cjs; this is so the next
// loop nobody has found yet costs a line every few seconds instead of the disk.
//
// The count is written from inside `log`, never from a timer. The case that matters most is a loop
// that starves the event loop, and there a timer never runs: the summary has to ride on the very
// calls it is counting. A run that ends is summarised by the next different line, or by `flush`
// (main.cjs calls it on exit).

const DEFAULT_SUMMARY_MS = 10_000;

/**
 * @param {object} options
 * @param {(line: string) => void} options.write where a line actually goes
 * @param {() => number} [options.now] the clock, injected for tests
 * @param {number} [options.summaryMs] how often a run that has not ended is summarised
 * @returns {{ log: (line: string) => void, flush: () => void }}
 */
function createLogCollapser({ write, now = Date.now, summaryMs = DEFAULT_SUMMARY_MS }) {
  let last = null;
  // Repeats of `last` not written yet.
  let pending = 0;
  let summarisedAt = 0;
  // Whether this run has already been summarised once: from then on its repeats are only counts.
  let summarised = false;

  function writeCount() {
    if (pending === 0) return;
    // A single repeat reads better as itself than as "repeated 1 times" — but not after a periodic
    // summary, where the line itself would read as a fresh occurrence.
    write(pending === 1 && !summarised ? last : `tweb: (last message repeated ${pending} times)`);
    pending = 0;
  }

  return {
    log(line) {
      const text = String(line);
      if (text === last) {
        pending += 1;
        const at = now();
        if (at - summarisedAt >= summaryMs) {
          summarised = true;
          writeCount();
          summarisedAt = at;
        }
        return;
      }
      writeCount();
      last = text;
      summarised = false;
      summarisedAt = now();
      write(text);
    },
    flush: writeCount,
  };
}

module.exports = { createLogCollapser, DEFAULT_SUMMARY_MS };
