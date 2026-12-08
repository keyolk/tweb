"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const { settleAudioFocus } = require("./audio-focus.cjs");

// Runs passes the way the engine does, feeding each result into the next.
function run(passes) {
  let state = { owner: null, muted: new Set(), viewed: new Set(), audible: new Set() };
  const results = [];
  for (const pass of passes) {
    const next = settleAudioFocus({ ...state, ...pass });
    state = { owner: next.owner, muted: next.muted, viewed: next.viewed, audible: next.audible };
    results.push({ owner: next.owner, muted: [...next.muted].sort(), took: next.took });
  }
  return results;
}

const tab = (key, viewed, audible) => ({ key, viewed, audible });

test("the watched tab starting sound mutes the background tab that was playing", () => {
  const [before, after] = run([
    { entries: [tab("music", false, true), tab("video", true, false)] },
    { entries: [tab("music", false, true), tab("video", true, true)] },
  ]);
  assert.deepStrictEqual(before.muted, []);
  assert.deepStrictEqual(after, { owner: "video", muted: ["music"], took: "video" });
});

test("a background tab starting while the watched one plays is muted; nothing unmutes on its own", () => {
  const results = run([
    { entries: [tab("video", true, true), tab("ad", false, false)] },
    { entries: [tab("video", true, true), tab("ad", false, true)] },
    // The watched tab goes quiet: the muted one stays muted.
    { entries: [tab("video", true, false), tab("ad", false, true)] },
  ]);
  assert.deepStrictEqual(results[1].muted, ["ad"]);
  assert.deepStrictEqual(results[2].muted, ["ad"]);
});

test("going back to a muted tab gives it the speakers again", () => {
  const results = run([
    { entries: [tab("music", false, true), tab("video", true, true)] },
    // The person switches to the music tab.
    { entries: [tab("music", true, true), tab("video", false, true)] },
  ]);
  assert.deepStrictEqual(results[0].muted, ["music"]);
  assert.deepStrictEqual(results[1], { owner: "music", muted: ["video"], took: "music" });
});

test("a muted tab that is visited while silent is unmuted, and takes over when it plays", () => {
  const results = run([
    { entries: [tab("a", false, true), tab("b", true, true)] },
    { entries: [tab("a", true, false), tab("b", false, true)] },
    { entries: [tab("a", true, true), tab("b", false, true)] },
  ]);
  assert.deepStrictEqual(results[1].muted, [], "a is unmuted on arrival; b keeps playing until a makes sound");
  assert.deepStrictEqual(results[2], { owner: "a", muted: ["b"], took: "a" });
});

test("two visible panes both playing do not trade the speakers on every pass", () => {
  const both = [tab("left", true, true), tab("right", true, true)];
  const results = run([{ entries: both }, { entries: both }, { entries: both }]);
  assert.deepStrictEqual(results.map((r) => r.owner), ["left", "left", "left"]);
  assert.deepStrictEqual(results.map((r) => r.took), ["left", null, null]);
  assert.deepStrictEqual(results[2].muted, ["right"]);
});

test("ga gives the speakers to the tab it was pressed in", () => {
  const results = run([
    { entries: [tab("music", false, true), tab("video", true, true)] },
    { entries: [tab("music", false, true), tab("video", true, true)], force: "music" },
  ]);
  assert.deepStrictEqual(results[1], { owner: "music", muted: ["video"], took: "music" });
});

test("closed tabs leave the state", () => {
  const results = run([
    { entries: [tab("music", false, true), tab("video", true, true)] },
    { entries: [tab("video", true, true)] },
  ]);
  assert.deepStrictEqual(results[1].muted, []);
  assert.strictEqual(results[1].owner, "video");
});

// A per-pane engine cannot see another engine's tabs: it learns it lost the speakers only from the
// claim. Its own tab is still its owner, so returning to it or pressing play there must take again.
test("the owner tab taken back on arrival or on starting to play, so the caller claims again", () => {
  const results = run([
    { entries: [tab("mine", true, true)] },
    { entries: [tab("mine", false, true)] },
    { entries: [tab("mine", true, true)] },
    { entries: [tab("mine", true, false)] },
    { entries: [tab("mine", true, true)] },
    { entries: [tab("mine", true, true)] },
  ]);
  assert.deepStrictEqual(results.map((r) => r.took), ["mine", null, "mine", null, "mine", null]);
});
