"use strict";

// One hint per corner cell, and a candidate that cannot be clicked must not hold the cell.
//
// Reported 2026-12-08 on a Google results page: no thumbnail in the Images row had a badge. Each
// card is an `<a href=/goto…>` over the whole card and, as its sibling, the thumbnail's
// `div[role=button]`. Both start at the card's top-left corner, both rank as controls, and the
// `<a>` comes first, so it kept the cell. Its centre is under the thumbnail, so the reachability
// check after the dedup dropped it, and the button it had beaten was already gone.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "preload.cjs"), "utf8");
const slice = (from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `slice ${from}`);
  return source.slice(start, end);
};

function load() {
  const body = slice("  function targetRank(element, opaqueFrames) {", "  // `<form>` exposes its controls as own properties");
  const factory = new Function("controlSelector", "handlerSelector", "isElement", "isTag", "visibleRect",
    "innerWidth", "innerHeight", `${body}; return uniqueVisibleTargets;`);
  return factory("control", "handler", () => true, (element, tag) => element.tag === tag,
    (element) => element.rect, 1000, 800);
}

const box = (left, top, width, height) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });

function fake(name, tag, rank, rect) {
  return {
    name, tag, rect,
    matches(selector) {
      if (selector === "control") return rank === 2;
      if (selector === "handler") return rank === 1;
      return false;
    },
  };
}

test("a covered link sharing a corner does not take the thumbnail's badge with it", () => {
  const uniqueVisibleTargets = load();
  const link = fake("card link", "a", 2, box(84, 343, 204, 242));
  const wrapper = fake("wrapper", "div", 0, box(84, 343, 204, 192));
  const thumbnail = fake("thumbnail", "div", 2, box(84, 343, 204, 192));
  const covered = new Set([link]);
  const accept = (item) => !covered.has(item.element);
  const picked = uniqueVisibleTargets([link, wrapper, thumbnail], null, null, accept).map((item) => item.element.name);
  assert.deepEqual(picked, ["thumbnail"]);
  // Without the check the first control keeps the cell, which is what the caller then dropped.
  assert.deepEqual(uniqueVisibleTargets([link, wrapper, thumbnail]).map((item) => item.element.name), ["card link"]);
});

test("the strongest reachable candidate still wins the cell, and ties keep document order", () => {
  const uniqueVisibleTargets = load();
  const wrapper = fake("wrapper", "div", 1, box(10, 10, 100, 40));
  const first = fake("first", "button", 2, box(10, 10, 50, 40));
  const second = fake("second", "button", 2, box(11, 11, 50, 40));
  const elsewhere = fake("elsewhere", "button", 2, box(200, 10, 50, 40));
  const picked = uniqueVisibleTargets([wrapper, first, second, elsewhere], null, null, () => true)
    .map((item) => item.element.name);
  assert.deepEqual(picked, ["first", "elsewhere"]);
});

test("the hint pass hands its click checks to the dedup instead of filtering after it", () => {
  const targets = slice("  function interactiveTargets() {", "  function resourceUrl(value, element)");
  assert.match(targets, /\}\), opaqueFrames, \(item\) => !item\.element\.matches\("video,audio"\)/);
  assert.doesNotMatch(targets, /\}\), opaqueFrames\)\.filter\(/);
});

// The card's link keeps the strip below the thumbnail — its title and source line — so the title
// gets its own badge, while a cover over the whole box still drops the target.
function loadClickable(hits) {
  const body = slice("  const CLICKABLE_STRIP_MIN = 8;", "  // Click targets a surface draws itself");
  const factory = new Function("reachableAt", "frameOffset", "innerWidth", "innerHeight",
    `${body}; return clickableRect;`);
  const inside = (rect, x, y) => x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
  const at = (x, y) => hits.find((hit) => inside(hit.rect, x, y))?.node || null;
  const reachableAt = (item) => {
    const node = at(item.rect.left + item.rect.width / 2, item.rect.top + item.rect.height / 2);
    return !node || node === item.element || node.within === item.element;
  };
  return factory(reachableAt, () => ({ x: 0, y: 0 }), 1000, 800);
}

test("a link whose centre is under a thumbnail is placed on the strip below it", () => {
  const link = { name: "card link" };
  const thumbnailBox = box(84, 343, 204, 192);
  const thumbnail = { name: "thumbnail", getBoundingClientRect: () => thumbnailBox };
  const title = { name: "title", within: link };
  link.ownerDocument = {
    elementFromPoint: (x, y) => [[thumbnailBox, thumbnail], [box(84, 535, 204, 50), title]]
      .find(([rect]) => x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom)?.[1] || null,
  };
  const clickableRect = loadClickable([
    { rect: thumbnailBox, node: thumbnail },
    { rect: box(84, 535, 204, 50), node: title },
  ]);
  const placed = clickableRect({ element: link, rect: box(84, 343, 204, 242) });
  assert.deepEqual([placed.rect.left, placed.rect.top, placed.rect.width, placed.rect.height], [84, 535, 204, 50]);
  // And the strip's corner is a different cell from the thumbnail's.
  assert.notEqual(Math.round(placed.rect.top / 4), Math.round(thumbnailBox.top / 4));
});

test("a target covered everywhere is still dropped, and a free centre keeps the whole box", () => {
  const button = { name: "button" };
  const modalBox = box(0, 0, 1000, 800);
  const modal = { name: "modal", getBoundingClientRect: () => modalBox };
  button.ownerDocument = { elementFromPoint: () => modal };
  const covered = loadClickable([{ rect: modalBox, node: modal }]);
  assert.equal(covered({ element: button, rect: box(100, 100, 80, 30) }), false);
  const free = loadClickable([]);
  assert.equal(free({ element: button, rect: box(100, 100, 80, 30) }), true);
});
