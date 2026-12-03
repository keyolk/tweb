"use strict";

// A second tmux between this pane and the terminal: the path to the terminal, in one place.
//
// THE CHAIN. Ghostty on a laptop runs tmux; one of its panes runs `warren ssh`, which attaches the
// workspace's tmux; tweb runs in a pane of THAT tmux. Kitty graphics wrapped once (`ESC P tmux;`)
// get through the workspace tmux, which unwraps them and writes the raw APC to its client — the
// laptop tmux pane. The laptop tmux drops a raw APC, and it reads the anchoring CUP as a cursor
// move inside its own pane. So nothing appears.
//
// What reaches the terminal through N tmuxes has to be wrapped N times: each tmux strips one
// `ESC P tmux; … ESC \` and doubles nothing back, so the innermost wrap is the one the tmux
// nearest the terminal opens. And every absolute CUP is an address on the TERMINAL's screen, which
// the laptop pane starts at (left, top) of — so the anchor adds that origin as well.
//
// WHERE THE OUTER ORIGIN COMES FROM. Nothing inside the workspace can see the laptop tmux. The
// laptop's `warren ssh` writes `$HOME/.warren/outer-tmux` in the workspace while its terminal is in
// tmux: `{"left":12,"top":1,"visible":true,"at":1796313568}`, `left`/`top` the laptop pane's
// `pane_left`/`pane_top`, `visible` whether that pane is on screen, `at` the last write (refreshed
// at least every 20s, removed when `warren ssh` ends). Written by hand for any other setup.
// `TWEB_OUTER_TMUX_FILE` names another path, `TWEB_OUTER_TMUX=0` turns all of this off.
//
// Absent, unparsable or stale (`at` more than 60s old), the file means "no outer tmux" and every
// byte this module produces is what main.cjs wrote before it existed.

const ESC = "\x1b";

// A file not rewritten for this long belongs to a `warren ssh` that died without removing it.
const STALE_AFTER_SECONDS = 60;
// How often the file is looked at. One stat a second; a person moving a laptop pane waits at most
// this long for the page to follow.
const POLL_MS = 1000;

/** One tmux passthrough: each ESC doubled, the whole wrapped in `ESC P tmux; … ESC \`. */
function wrapTmuxPassthrough(sequence) {
  const escaped = sequence.split(ESC).join(ESC + ESC);
  return `${ESC}Ptmux;${escaped}${ESC}\\`;
}

/**
 * The outer-tmux file's contents, or null when they do not describe a live laptop pane.
 *
 * @param {string} text the file's contents
 * @param {number} nowSeconds unix seconds
 * @returns {{left: number, top: number, visible: boolean, at: number} | null}
 */
function parseOuterTmux(text, nowSeconds) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const { left, top, visible, at } = value;
  const cell = (n) => Number.isSafeInteger(n) && n >= 0;
  if (!cell(left) || !cell(top) || typeof visible !== "boolean" || !Number.isFinite(at)) return null;
  // Only an old `at` is stale. One from the future is a laptop clock ahead of the workspace's, and
  // the file is still being refreshed by someone.
  if (nowSeconds - at > STALE_AFTER_SECONDS) return null;
  return { left, top, visible, at };
}

/** The file to watch, from the engine's environment, or null when nesting is off. */
function outerTmuxPath(env = process.env) {
  if (env.TWEB_OUTER_TMUX === "0") return null;
  return env.TWEB_OUTER_TMUX_FILE || null;
}

/**
 * The bytes for one terminal-bound sequence, given every tmux on the way.
 *
 * `innerTmux`: the pane is inside a tmux on this machine. `origin`: the pane's origin in that
 * tmux's client (null when not known — the sequence then goes unanchored, as it always did).
 * `outer`: the laptop tmux pane, or null. `anchor: false` for a sequence that positions nothing
 * (a delete, an OSC), which is wrapped but never moves the cursor.
 *
 * With no outer tmux this is exactly the old `anchorTmuxGraphics`/`wrapTmuxPassthrough` pair.
 */
function terminalSequence(sequence, { innerTmux, origin = null, outer = null, anchor = true }) {
  const layers = (innerTmux ? 1 : 0) + (outer ? 1 : 0);
  if (layers === 0) return sequence;
  let body = sequence;
  if (anchor) {
    const at = screenOrigin({ innerTmux, origin, outer });
    if (at) body = `${ESC}7${ESC}[${at.top + 1};${at.left + 1}H${body}${ESC}8`;
  }
  for (let layer = 0; layer < layers; layer += 1) body = wrapTmuxPassthrough(body);
  return body;
}

/**
 * Where the pane's top-left cell is on the TERMINAL's screen, 0-based, or null when unknown.
 *
 * Inside a local tmux that is the pane's origin there, moved by the laptop pane's origin when
 * there is one. Outside a local tmux the pane is the whole of whatever holds it: the terminal's
 * top-left (null, as before), or the laptop pane's.
 */
function screenOrigin({ innerTmux, origin = null, outer = null }) {
  if (innerTmux) {
    if (!origin) return null;
    if (!outer) return origin;
    return { left: origin.left + outer.left, top: origin.top + outer.top };
  }
  return outer ? { left: outer.left, top: outer.top } : null;
}

/**
 * Watches the outer-tmux file. `refresh()` stats it and reports whether what it says changed;
 * `current()` is the last answer. Stats are cheap; the file is read only when its mtime or size
 * moved, and its freshness is re-judged on every refresh so a file nobody rewrites goes stale.
 */
function createOuterTmuxSource({ path, fs = require("node:fs"), now = () => Date.now() / 1000 } = {}) {
  let stamp = null;
  let parsedText = null;
  let state = null;
  const same = (a, b) => (a === b)
    || (a && b && a.left === b.left && a.top === b.top && a.visible === b.visible);
  function refresh() {
    if (!path) return false;
    let next = null;
    try {
      const stat = fs.statSync(path);
      const nextStamp = `${stat.mtimeMs}:${stat.size}`;
      if (nextStamp !== stamp) {
        stamp = nextStamp;
        parsedText = fs.readFileSync(path, "utf8");
      }
      next = parseOuterTmux(parsedText, now());
    } catch {
      stamp = null;
      parsedText = null;
    }
    const changed = !same(state, next);
    state = next;
    return changed;
  }
  refresh();
  return {
    path,
    refresh,
    current: () => state,
  };
}

/**
 * Whether the laptop tmux lets this pane be seen. Hidden there, it gets no frames: that tmux runs
 * `allow-passthrough all`, which forwards a hidden pane's passthrough to whatever window IS on
 * screen, so a frame sent then is drawn over another window.
 */
function outerTmuxShows(outer) {
  return !outer || outer.visible;
}

/**
 * What a change in the laptop tmux pane asks of a pane: whether the picture it placed has to be
 * deleted, and whether its address on the terminal moved (so a whole frame has to go out again).
 *
 * A picture is at an address on the terminal's screen, through one path. When the laptop pane
 * moves, or the path appears or goes, that address and path are wrong. A hide deletes too: tmux
 * redraws the laptop window it switched to, but a Kitty placement is not its to redraw. A
 * placeholder pane's page is cells, which both tmuxes move and hide themselves; only a new path
 * leaves it without the image data its cells draw from.
 *
 * @returns {{moved: boolean, deleteImage: boolean}}
 */
function outerTmuxTransition(previous, next, { visible, placeholders }) {
  const pathChanged = !previous !== !next;
  const moved = pathChanged || Boolean(previous && next
    && (previous.left !== next.left || previous.top !== next.top));
  const hiding = Boolean(visible && next && !next.visible);
  return { moved, deleteImage: placeholders ? pathChanged : (moved || hiding) };
}

/** One line for logs and `tweb diag`. */
function describeOuterTmux(state, path) {
  if (!path) return "off";
  if (!state) return `none (${path})`;
  return `laptop tmux pane at ${state.left},${state.top}${state.visible ? "" : ", hidden"} (${path})`;
}

module.exports = {
  wrapTmuxPassthrough, parseOuterTmux, outerTmuxPath, terminalSequence, screenOrigin,
  createOuterTmuxSource, describeOuterTmux, outerTmuxShows, outerTmuxTransition,
  STALE_AFTER_SECONDS, POLL_MS,
};
