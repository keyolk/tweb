"use strict";

// A canvas app that never answers `tweb:targets` is offered to `f` as a grid, and a picked cell is
// narrowed until its centre is a deliberate click. Reported on a brief's architecture atlas: the
// whole map was one canvas with `cursor: grab`, and `f` drew no badge on it at all.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "preload.cjs"), "utf8");
const slice = (from, to) => source.slice(source.indexOf(from), source.indexOf(to));

// The grid's pure parts (which canvas, how many cells, how a cell splits) run against fakes.
function load({ box, styles = [{}], viewport = { width: 1100, height: 660 }, top = true }) {
  const body = slice("const GRID_CANVAS_MIN", "  function canvasGridTargets(roots)");
  const split = slice("  function gridSplit(rect)", "  function drawGridRefine()");
  const constants = slice("  const GRID_CLICK_SIZE", "  let gridState = null;");
  const factory = new Function("visibleRect", "ownerView", "isTag", "innerWidth", "innerHeight", "topFrame",
    `${body}; ${constants}; ${split}; return { gridCanvasRect, gridCells, gridSplit, GRID_CLICK_SIZE };`);
  return factory(() => box, (node) => ({ getComputedStyle: () => node.style }),
    (element, tag) => element.localName === tag, viewport.width, viewport.height, top);
}

// A canvas `depth` levels deep, each level with the computed style given for it.
function canvas(styles, attributes = {}) {
  let parent = null;
  for (let index = styles.length - 1; index >= 1; index -= 1) {
    parent = { style: { cursor: "auto", touchAction: "auto", ...styles[index] }, parentElement: parent };
  }
  return {
    localName: "canvas",
    style: { cursor: "auto", touchAction: "auto", ...styles[0] },
    parentElement: parent,
    hasAttribute: (name) => name in attributes,
  };
}

const atlas = { left: 0, top: 110, right: 1086, bottom: 659, width: 1086, height: 549 };

test("an app canvas that declared nothing is gridded where it shows", () => {
  const grid = load({ box: atlas });
  // The atlas: `cursor: grab` and `touch-action: none`, never asked for hints.
  const rect = grid.gridCanvasRect(canvas([{ cursor: "grab", touchAction: "none" }]));
  assert.deepEqual([rect.left, rect.top, rect.width, Math.round(rect.height)], [0, 110, 1086, 549]);
  // Scrolled half away: only the part in the viewport is gridded.
  const scrolled = load({ box: { ...atlas, top: -300, bottom: 249 } })
    .gridCanvasRect(canvas([{ cursor: "grab" }]));
  assert.deepEqual([scrolled.top, scrolled.height], [0, 249]);
});

test("touch-action on a wrapper counts, as Excalidraw-style apps set it on the container", () => {
  const grid = load({ box: atlas });
  assert.ok(grid.gridCanvasRect(canvas([{}, { touchAction: "none" }])));
  // Three levels up is as far as it looks.
  assert.equal(grid.gridCanvasRect(canvas([{}, {}, {}, { touchAction: "none" }])), null);
});

test("a decorative, small, declared or subframe canvas gets no grid", () => {
  assert.equal(load({ box: atlas }).gridCanvasRect(canvas([{}])), null, "default cursor, takes no touches");
  assert.equal(load({ box: atlas }).gridCanvasRect(canvas([{ cursor: "default" }])), null);
  assert.equal(load({ box: { ...atlas, width: 200, right: 200 } }).gridCanvasRect(canvas([{ cursor: "grab" }])), null);
  assert.equal(load({ box: { ...atlas, top: 560 } }).gridCanvasRect(canvas([{ cursor: "grab" }])), null,
    "only 100px of it in view");
  // Even an empty answer is an answer: the page said where its targets are.
  assert.equal(load({ box: atlas }).gridCanvasRect(canvas([{ cursor: "grab" }], { "data-tweb-targets": "[]" })), null);
  assert.equal(load({ box: atlas, top: false }).gridCanvasRect(canvas([{ cursor: "grab" }])), null);
  assert.equal(load({ box: null }).gridCanvasRect(canvas([{ cursor: "grab" }])), null, "hidden");
});

test("cells tile the rect and are clicked at their centres", () => {
  const { gridCells } = load({ box: atlas });
  const element = {};
  const cells = gridCells(element, { left: 0, top: 100, width: 300, height: 200 }, 3, 2);
  assert.equal(cells.length, 6);
  assert.deepEqual(cells[0].rect, { left: 0, top: 100, right: 100, bottom: 200, width: 100, height: 100, x: 0, y: 100 });
  assert.deepEqual(cells[5].nativePoint, { x: 250, y: 250 });
  assert.ok(cells.every((cell) => cell.gridCell && cell.element === element));
});

test("a picked atlas cell is hit precisely in three picks", () => {
  const { gridSplit, gridCells, GRID_CLICK_SIZE } = load({ box: atlas });
  // The atlas round: 1086x549 at a 160px target is 7x3 cells of 155x183.
  let rect = { left: 0, top: 110, width: 1086 / 7, height: 549 / 3 };
  const sizes = [];
  for (;;) {
    const { cols, rows } = gridSplit(rect);
    const part = gridCells({}, rect, cols, rows)[0];
    sizes.push([Math.round(part.rect.width), Math.round(part.rect.height)]);
    if (part.rect.width <= GRID_CLICK_SIZE && part.rect.height <= GRID_CLICK_SIZE) break;
    rect = part.rect;
  }
  assert.deepEqual(sizes, [[39, 46], [19, 15]]);
  // A sliver is never split into parts thinner than a badge.
  assert.deepEqual(gridSplit({ width: 20, height: 400 }), { cols: 1, rows: 4 });
});

test("the round offers the grid only to `f`, and a cell pick narrows instead of clicking", () => {
  const start = slice("  function startHints(newTab)", "  // `v` as a round shared");
  assert.match(start, /pendingHintTargets = hintTargets\(\);/);
  const draw = slice("  function drawHints(space)", "  // --- agent bridge ---");
  assert.match(draw, /: hintTargets\(\);/);
  assert.match(draw, /if \(item\.gridCell\) \{\s+send\("hint-done"\);\s+startGridRefine\(item\);/);
  // `v` and snapshot keep reading interactiveTargets: an arbitrary cell names nothing.
  assert.doesNotMatch(slice("  function visualTargets()", "  // Comment panels, sidebars"), /hintTargets/);
  // The canvas's own badge gives way to its grid; a declared target never does.
  assert.match(slice("  function hintTargets()", "  // --- canvas grid refine ---"),
    /targets\.filter\(\(item\) => item\.declared \|\| !gridded\.has\(item\.element\)\)/);
  // Its keys come before the page's and Escape closes it like any overlay.
  assert.match(source, /if \(handlePickerKey\(event, key\)\) return;\n\s+if \(handleGridKey\(event, key\)\) return;/);
  assert.match(slice("  function hasTransientMode()", "  // Spends one allowance"), /gridState/);
  assert.match(slice("  function cancelTransient(", "    let restoredContextFocus"), /cancelGrid\(false\);/);
});

test("a declared target's text is what `v` copies and `tweb text` reads", () => {
  const picked = slice("  function pickedText(item)", "  function imageSize(");
  assert.match(picked, /if \(item\.declared\) return item\.text \|\| item\.label \|\| "";/);
  assert.match(source, /if \(item\?\.declared\) return \{ text: item\.text \|\| item\.label \|\| "" \};/);
  assert.match(slice("  function declaredTargets(element)", "  // Every declared target in the roots"),
    /text: typeof entry\.text === "string" \? entry\.text\.slice\(0, DECLARED_TEXT_MAX\) : ""/);
});
