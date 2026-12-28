"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const { createLogCollapser } = require("./log-collapse.cjs");

// A clock the test moves by hand, and a sink that keeps what was written.
function harness(options = {}) {
  let now = 0;
  const lines = [];
  const collapser = createLogCollapser({ write: (line) => lines.push(line), now: () => now, ...options });
  return { collapser, lines, advance: (ms) => { now += ms; } };
}

// 2026-12-28: one line, `tweb: capture failed Page.captureScreenshot: CDP connection closed`,
// written ~50,000 times a second for thirteen days filled engine-hosted.log to 12.7GB.
test("a line repeated many times is written once, then as a count", () => {
  const { collapser, lines } = harness();
  for (let i = 0; i < 100_000; i += 1) collapser.log("tweb: capture failed Page.captureScreenshot: CDP connection closed");
  collapser.flush();
  assert.deepStrictEqual(lines, [
    "tweb: capture failed Page.captureScreenshot: CDP connection closed",
    "tweb: (last message repeated 99999 times)",
  ]);
});

test("a different line ends the run: its count is written first, in order", () => {
  const { collapser, lines } = harness();
  collapser.log("a");
  collapser.log("a");
  collapser.log("a");
  collapser.log("b");
  collapser.log("a");
  assert.deepStrictEqual(lines, ["a", "tweb: (last message repeated 2 times)", "b", "a"]);
});

test("one repeat is written as itself, not as a count", () => {
  const { collapser, lines } = harness();
  collapser.log("a");
  collapser.log("a");
  collapser.log("b");
  assert.deepStrictEqual(lines, ["a", "a", "b"]);
});

// A loop that never logs anything else must still say it is going on, or the log looks quiet while
// the engine burns. The count is written as the repeats happen, never from a timer: the worst case
// is exactly a loop that starves the timers.
test("a run that does not end is summarised periodically while it lasts", () => {
  const { collapser, lines, advance } = harness({ summaryMs: 10_000 });
  collapser.log("x");
  for (let second = 0; second < 25; second += 1) {
    for (let i = 0; i < 1000; i += 1) collapser.log("x");
    advance(1000);
  }
  // The first line, then one summary each time 10s had passed, and nothing else.
  assert.strictEqual(lines[0], "x");
  const summaries = lines.slice(1);
  assert.strictEqual(summaries.length, 2, `expected 2 periodic summaries, got ${JSON.stringify(summaries)}`);
  for (const line of summaries) assert.match(line, /^tweb: \(last message repeated \d+ times\)$/);
  collapser.flush();
  const counted = lines.slice(1).reduce((sum, line) => sum + Number(/(\d+) times/.exec(line)[1]), 0);
  assert.strictEqual(counted, 25_000, "every repeat is counted exactly once");
});

test("flush with nothing pending writes nothing", () => {
  const { collapser, lines } = harness();
  collapser.flush();
  collapser.log("a");
  collapser.flush();
  collapser.flush();
  assert.deepStrictEqual(lines, ["a"]);
});
