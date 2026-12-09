"use strict";

// The `v` key panel names what each key does for the current pick. These run the real
// `visualKeyRows` out of preload.cjs: which keys each kind of pick shows, and that the rows and
// the handler they describe cannot drift apart (a key handled with no row, or a row for a key
// nothing handles).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const preload = fs.readFileSync(path.join(__dirname, "preload.cjs"), "utf8");

function slice(from, to) {
  const start = preload.indexOf(from);
  const end = preload.indexOf(to, start);
  assert.ok(start > 0 && end > start, `${from} is gone`);
  return preload.slice(start, end);
}

const rowsSource = slice("  const VISUAL_MOTIONS = [", "  const visualKeyName = ");
const visualKeyRows = new Function(`${rowsSource}; return visualKeyRows;`)();

const keys = (rows) => rows.actions.map((row) => row.key);
const label = (rows, key) => rows.actions.find((row) => row.key === key)?.label;

test("a picked link names click, open, copy, URL, caret, inspect and leave, and nothing it cannot do", () => {
  const rows = visualKeyRows({ kind: "link", url: "https://example.com/" });
  assert.deepEqual(keys(rows), ["Enter", "t", "T", "y", "Y", "u", "c", "I", "Escape"]);
  assert.equal(label(rows, "T"), "open in new tab");
  assert.equal(label(rows, "y"), "copy…");
  assert.equal(rows.title, "picked link");
  assert.deepEqual(rows.motions, [], "nothing is selected, so there is nothing to move");
});

test("a block with no link shows no open or URL keys", () => {
  const rows = visualKeyRows({ kind: "control" });
  for (const key of ["t", "T", "u", "D", "p", "o", "v"]) assert.ok(!keys(rows).includes(key), key);
});

test("an image adds download and copies its own URL", () => {
  const rows = visualKeyRows({ kind: "image", url: "https://example.com/a.png", imageURL: "https://example.com/a.png" });
  assert.ok(keys(rows).includes("D"));
  assert.ok(keys(rows).includes("u"));
  assert.equal(label(rows, "D"), "download");
});

test("a field adds paste", () => {
  assert.ok(keys(visualKeyRows({ kind: "editable" })).includes("p"));
  assert.ok(!keys(visualKeyRows({ kind: "text" })).includes("p"));
});

test("selected text copies the selection, swaps ends, and extends by every motion", () => {
  const rows = visualKeyRows({ kind: "text", textSelected: true, chars: 42 });
  assert.equal(label(rows, "y"), "copy selection");
  assert.equal(label(rows, "o"), "swap ends");
  assert.equal(label(rows, "c"), "caret at start");
  assert.ok(!keys(rows).includes("Y"), "y already copies the selection");
  assert.equal(rows.title, "42 chars selected");
  assert.equal(rows.motionLabel, "extend");
  assert.deepEqual(rows.motions.map((row) => row.key), ["h l", "j k", "w b e", "0 $", "{ }"]);
});

test("a caret starts a selection with v and moves; Enter and c do nothing there", () => {
  const rows = visualKeyRows({ kind: "text", caret: true });
  assert.equal(keys(rows)[0], "v");
  assert.ok(!keys(rows).includes("Enter"));
  assert.ok(!keys(rows).includes("c"));
  assert.equal(rows.title, "caret");
  assert.equal(rows.motionLabel, "move");
});

test("the whole page selected has nothing to click or inspect", () => {
  const rows = visualKeyRows({ kind: "text", pageSelection: true, textSelected: true, chars: 1 });
  assert.ok(!keys(rows).includes("Enter"));
  assert.ok(!keys(rows).includes("I"));
  assert.equal(rows.title, "1 char selected");
});

test("every key the visual handler acts on has a row, and every row is a handled key", () => {
  const handler = slice("  function handleVisualKey(event, key) {", "  // --- visual key panel (`v`) ---");
  const motionsTable = slice("    const motions = {", "    };");
  const handled = new Set([...handler.matchAll(/key === "([^"]+)"/g)].map((match) => match[1]));
  for (const match of motionsTable.matchAll(/^\s*(?:"([^"]+)"|(\w)):/gm)) handled.add(match[1] || match[2]);
  handled.add("o"); // moveVisualSelection's own swap, before the table

  const states = [
    { kind: "link", url: "u" },
    { kind: "image", url: "u", imageURL: "u" },
    { kind: "editable" },
    { kind: "text", textSelected: true, chars: 2 },
    { kind: "text", caret: true },
  ];
  const shown = new Set();
  for (const state of states) {
    const rows = visualKeyRows(state);
    for (const row of rows.actions) shown.add(row.key);
    for (const row of rows.motions) for (const key of row.key.split(" ")) shown.add(key);
  }
  assert.deepEqual([...handled].filter((key) => !shown.has(key)).sort(), [], "handled but never shown");
  assert.deepEqual([...shown].filter((key) => !handled.has(key)).sort(), [], "shown but not handled");
});

test("the badge no longer spells the keys out as glyphs; the panel is drawn from the rows", () => {
  const update = slice("  function updateVisualSelection() {", "  function enterCaret() {");
  assert.doesNotMatch(update, /setMode\("visual"/);
  assert.match(update, /showVisualKeys\(selection\.toString\(\)\.length\)/);
  const enter = slice("  function enterVisual(item) {", "  function startVisual() {");
  assert.doesNotMatch(enter, /setMode\("visual"/);
  assert.match(enter, /else showVisualKeys\(\);/);
  assert.match(slice("  function cancelVisual(", "  function enterVisual("), /hideVisualKeys\(\);/);
});
