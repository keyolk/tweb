"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  wrapTmuxPassthrough, parseOuterTmux, outerTmuxPath, terminalSequence, screenOrigin,
  createOuterTmuxSource, describeOuterTmux, outerTmuxShows, outerTmuxTransition, STALE_AFTER_SECONDS,
} = require("./outer-tmux.cjs");
const { patchCursorMove } = require("./patch-geometry.cjs");

const ESC = "\x1b";
const AT = 1796313568;
const OUTER = { left: 12, top: 1, visible: true, at: AT };
const PUT = `${ESC}_Ga=p,i=7,p=1,q=2${ESC}\\`;

// What main.cjs wrote before outer-tmux.cjs existed, copied rather than imported: these are the
// bytes a pane with no laptop tmux must keep getting.
function legacyWrap(sequence) {
  return `${ESC}Ptmux;${sequence.split(ESC).join(ESC + ESC)}${ESC}\\`;
}
function legacyAnchor(sequence, origin) {
  if (!origin) return legacyWrap(sequence);
  return legacyWrap(`${ESC}7${ESC}[${origin.top + 1};${origin.left + 1}H${sequence}${ESC}8`);
}

test("without a laptop tmux every path is byte-identical to the single-tmux and bare ones", () => {
  const origin = { left: 40, top: 3 };
  assert.equal(terminalSequence(PUT, { innerTmux: true, origin, outer: null }), legacyAnchor(PUT, origin));
  assert.equal(terminalSequence(PUT, { innerTmux: true, origin: null, outer: null }), legacyAnchor(PUT, null));
  assert.equal(terminalSequence(PUT, { innerTmux: true, outer: null, anchor: false }), legacyWrap(PUT));
  // No tmux at all: the sequence as it is, anchored or not.
  assert.equal(terminalSequence(PUT, { innerTmux: false, origin, outer: null }), PUT);
  assert.equal(terminalSequence(PUT, { innerTmux: false, outer: null, anchor: false }), PUT);
  assert.equal(wrapTmuxPassthrough(PUT), legacyWrap(PUT));
  // And the patch walk is computed from the same origin it always was.
  assert.equal(screenOrigin({ innerTmux: true, origin, outer: null }), origin);
  assert.equal(screenOrigin({ innerTmux: false, origin: null, outer: null }), null);
});

test("through both tmuxes a graphics sequence is wrapped twice and anchored on the terminal's screen", () => {
  // The workspace pane at 40,3 of its tmux client; that client in a laptop pane at 12,1.
  const got = terminalSequence(PUT, { innerTmux: true, origin: { left: 40, top: 3 }, outer: OUTER });
  // The laptop tmux opens the inner wrap and hands Ghostty this: row 3+1+1, column 40+12+1.
  const forTerminal = `${ESC}7${ESC}[5;53H${PUT}${ESC}8`;
  const forLaptopTmux = `${ESC}Ptmux;${forTerminal.split(ESC).join(ESC + ESC)}${ESC}\\`;
  const forWorkspaceTmux = `${ESC}Ptmux;${forLaptopTmux.split(ESC).join(ESC + ESC)}${ESC}\\`;
  assert.equal(got, forWorkspaceTmux);
  // Spelled out once, so a change to the helper above cannot hide a change to the bytes.
  assert.equal(got,
    "\x1bPtmux;\x1b\x1bPtmux;"
    + "\x1b\x1b\x1b\x1b7\x1b\x1b\x1b\x1b[5;53H"
    + "\x1b\x1b\x1b\x1b_Ga=p,i=7,p=1,q=2\x1b\x1b\x1b\x1b\\"
    + "\x1b\x1b\x1b\x1b8"
    + "\x1b\x1b\\\x1b\\");
});

test("a sequence that positions nothing is wrapped once per tmux and never anchored", () => {
  const osc = `${ESC}]22;pointer${ESC}\\`;
  assert.equal(terminalSequence(osc, { innerTmux: true, origin: { left: 4, top: 4 }, outer: OUTER, anchor: false }),
    legacyWrap(legacyWrap(osc)));
  // A write straight to a client tty of the workspace tmux: past it, so only the laptop's wrap.
  assert.equal(terminalSequence(osc, { innerTmux: false, outer: OUTER, anchor: false }), legacyWrap(osc));
});

test("a pane outside any local tmux under a laptop tmux is anchored at the laptop pane", () => {
  assert.deepEqual(screenOrigin({ innerTmux: false, origin: null, outer: OUTER }), { left: 12, top: 1 });
  assert.equal(terminalSequence(PUT, { innerTmux: false, outer: OUTER }),
    legacyWrap(`${ESC}7${ESC}[2;13H${PUT}${ESC}8`));
  // An inner tmux whose origin is not known yet stays unanchored, as it always did.
  assert.equal(screenOrigin({ innerTmux: true, origin: null, outer: OUTER }), null);
  assert.equal(terminalSequence(PUT, { innerTmux: true, origin: null, outer: OUTER }), legacyWrap(legacyWrap(PUT)));
});

test("an absolute patch walks to its cell on the terminal's screen, and back to the pane origin", () => {
  const origin = screenOrigin({ innerTmux: true, origin: { left: 40, top: 3 }, outer: OUTER });
  const move = patchCursorMove({ col: 2, row: 5 }, origin, { cols: 80, rows: 24 });
  assert.equal(move.prefix, `${ESC}[10;55H`);
  assert.equal(move.suffix, `${ESC}[5;53H`);
});

test("the file warren writes parses, and a broken or stale one is no laptop tmux", () => {
  const text = `{"left":12,"top":1,"visible":true,"at":${AT}}`;
  assert.deepEqual(parseOuterTmux(text, AT + 3), OUTER);
  assert.deepEqual(parseOuterTmux(text, AT + STALE_AFTER_SECONDS), OUTER);
  assert.equal(parseOuterTmux(text, AT + STALE_AFTER_SECONDS + 1), null);
  // A laptop clock ahead of the workspace's is not staleness.
  assert.deepEqual(parseOuterTmux(text, AT - 300), OUTER);
  assert.equal(parseOuterTmux("", AT), null);
  assert.equal(parseOuterTmux("{\"left\":12", AT), null);
  assert.equal(parseOuterTmux("null", AT), null);
  assert.equal(parseOuterTmux(`{"left":-1,"top":1,"visible":true,"at":${AT}}`, AT), null);
  assert.equal(parseOuterTmux(`{"left":1.5,"top":1,"visible":true,"at":${AT}}`, AT), null);
  assert.equal(parseOuterTmux(`{"left":1,"top":1,"visible":"yes","at":${AT}}`, AT), null);
  assert.equal(parseOuterTmux(`{"left":1,"top":1,"visible":true}`, AT), null);
});

test("the watched path comes from the frontend and TWEB_OUTER_TMUX=0 turns it off", () => {
  assert.equal(outerTmuxPath({ TWEB_OUTER_TMUX_FILE: "/w/.warren/outer-tmux" }), "/w/.warren/outer-tmux");
  assert.equal(outerTmuxPath({ TWEB_OUTER_TMUX_FILE: "/w/.warren/outer-tmux", TWEB_OUTER_TMUX: "0" }), null);
  assert.equal(outerTmuxPath({}), null);
});

test("the source follows the file: appears, moves, hides, goes stale, goes away", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tweb-outer-tmux-"));
  try {
    const file = path.join(dir, "outer-tmux");
    let now = AT;
    // mtime has a coarse grain on some filesystems; the size changes with every write below, so
    // a rewrite inside one mtime tick is still seen.
    const write = (value) => fs.writeFileSync(file, JSON.stringify(value));
    const source = createOuterTmuxSource({ path: file, now: () => now });
    assert.equal(source.current(), null);
    assert.equal(source.refresh(), false, "still nothing is no change");

    write(OUTER);
    assert.equal(source.refresh(), true);
    assert.deepEqual(source.current(), OUTER);
    assert.equal(source.refresh(), false, "the same file is no change");

    write({ ...OUTER, left: 100 });
    assert.equal(source.refresh(), true);
    assert.equal(source.current().left, 100);

    write({ ...OUTER, left: 100, visible: false, at: AT + 1 });
    assert.equal(source.refresh(), true);
    assert.equal(source.current().visible, false);

    // A refresh of `at` alone is not a change anyone acts on.
    write({ ...OUTER, left: 100, visible: false, at: AT + 20 });
    assert.equal(source.refresh(), false);

    // Nobody rewrites it: it goes stale on its own.
    now = AT + 20 + STALE_AFTER_SECONDS + 1;
    assert.equal(source.refresh(), true);
    assert.equal(source.current(), null);

    write({ ...OUTER, at: now });
    assert.equal(source.refresh(), true);
    fs.unlinkSync(file);
    assert.equal(source.refresh(), true);
    assert.equal(source.current(), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no path means nothing is ever read", () => {
  const touched = [];
  const fsSpy = { statSync: (p) => touched.push(p), readFileSync: (p) => touched.push(p) };
  const source = createOuterTmuxSource({ path: null, fs: fsSpy });
  assert.equal(source.refresh(), false);
  assert.equal(source.current(), null);
  assert.deepEqual(touched, []);
  assert.equal(describeOuterTmux(null, null), "off");
});

test("the description says where the laptop pane is and whether it is hidden", () => {
  assert.equal(describeOuterTmux(OUTER, "/h/.warren/outer-tmux"), "laptop tmux pane at 12,1 (/h/.warren/outer-tmux)");
  assert.equal(describeOuterTmux({ ...OUTER, visible: false }, "/f"), "laptop tmux pane at 12,1, hidden (/f)");
  assert.equal(describeOuterTmux(null, "/f"), "none (/f)");
});

test("a hidden laptop pane gets nothing; shown again it gets a whole frame", () => {
  assert.equal(outerTmuxShows(null), true, "no laptop tmux hides nothing");
  assert.equal(outerTmuxShows(OUTER), true);
  assert.equal(outerTmuxShows({ ...OUTER, visible: false }), false);

  const hidden = { ...OUTER, visible: false };
  // Going hidden: the placed picture would stay over the laptop window shown instead.
  assert.deepEqual(outerTmuxTransition(OUTER, hidden, { visible: true, placeholders: false }),
    { moved: false, deleteImage: true });
  // Shown again: nothing left to delete; the reveal repaints.
  assert.deepEqual(outerTmuxTransition(hidden, OUTER, { visible: false, placeholders: false }),
    { moved: false, deleteImage: false });
  // Moved: the old address is wrong.
  assert.deepEqual(outerTmuxTransition(OUTER, { ...OUTER, top: 20 }, { visible: true, placeholders: false }),
    { moved: true, deleteImage: true });
  // The file appearing or going changes the path itself.
  assert.deepEqual(outerTmuxTransition(null, OUTER, { visible: true, placeholders: false }),
    { moved: true, deleteImage: true });
  assert.deepEqual(outerTmuxTransition(OUTER, null, { visible: true, placeholders: true }),
    { moved: true, deleteImage: true });
  // Placeholder cells move and hide with the tmuxes themselves.
  assert.deepEqual(outerTmuxTransition(OUTER, { ...OUTER, left: 0, visible: false }, { visible: true, placeholders: true }),
    { moved: true, deleteImage: false });
});

// main.cjs is not loadable outside Electron, so the wiring is checked in its source, the way
// preload-regression.test.cjs checks the rest of it.
test("main.cjs routes visibility and every terminal-bound write through outer-tmux.cjs", () => {
  const main = fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8");
  // Both places tmux visibility is recorded fold the laptop pane in.
  assert.equal((main.match(/recordVisibility\(currentPane\(\), paneShown\(currentPane\(\)\)\)/g) || []).length, 2);
  assert.match(main, /function paneShown\(record = currentPane\(\)\) \{\n  return record\.tmuxShown !== false && outerTmuxShows\(outerTmuxState\(\)\);/);
  // No wrap of its own is left in main.cjs: the rule is in one place.
  assert.doesNotMatch(main, /Ptmux;/);
  assert.doesNotMatch(main, /function wrapTmuxPassthrough/);
  // The absolute patch walk starts from the terminal's origin, not the tmux client's.
  assert.match(main, /patchCursorMove\(place, terminalOrigin\(frames\), frames\.cells, ESC\)/);
  // A client tty is past the pane's tmux: only a laptop tmux's wrap.
  assert.match(main, /writeSync\(fd, unanchoredPassthrough\(rawKittyDelete\(\), false\)\)/);
});
