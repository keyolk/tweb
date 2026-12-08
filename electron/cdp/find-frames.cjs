"use strict";

// Find-in-page across every frame of a Chrome-engine tab.
//
// Chrome has no find-in-page over CDP, so the engine runs `window.find` itself. Run in the main
// frame alone, as it was, it never saw an iframe: `document.body.innerText` stops at the
// <iframe> element and `window.find` does not descend into one. A page whose content lives in an
// iframe — a claude.ai artifact is one cross-origin iframe under a toolbar — counted 0/0 for text
// in plain view, while the Electron engine, whose find is Chromium's own, found it.
//
// So each frame counts its own matches, the tab's ordinal walks them in frame order, and the
// frame holding the wanted match selects it. Frame order is the main frame, then each subtree
// depth first in the order Chrome attached the frames — document order for static iframes,
// which is what a person stepping with `n` expects.

/**
 * Which frame and which of its matches the tab's next ordinal lands on.
 *
 * `counts` is each frame's match count, in frame order. `ordinal` is the tab's current one
 * (1-based, 0 for none yet). Returns the new ordinal, the frame index and the 1-based match
 * inside that frame, or null when nothing matches anywhere.
 */
function findTarget(counts, ordinal, forward) {
  const total = counts.reduce((sum, count) => sum + Math.max(0, count | 0), 0);
  if (total === 0) return null;
  const current = Number.isInteger(ordinal) && ordinal > 0 && ordinal <= total ? ordinal : 0;
  let next;
  if (forward) next = current >= total ? 1 : current + 1;
  else next = current <= 1 ? total : current - 1;
  let before = 0;
  for (let frame = 0; frame < counts.length; frame += 1) {
    const count = Math.max(0, counts[frame] | 0);
    if (next <= before + count) return { total, ordinal: next, frame, local: next - before };
    before += count;
  }
  return null;
}

/** Counts `query` in the frame's rendered text, the same text the old main-frame count used. */
function countScript(query, matchCase) {
  return `(() => {
    const body = document.body ? document.body.innerText : "";
    const haystack = ${matchCase} ? body : body.toLowerCase();
    const needle = ${matchCase} ? ${JSON.stringify(query)} : ${JSON.stringify(query)}.toLowerCase();
    let matches = 0;
    if (needle) for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length)) matches += 1;
    return matches;
  })()`;
}

/**
 * Selects a match in this frame and scrolls it into view.
 *
 * `step` is one `window.find` from the current selection — the next or previous match in the
 * same frame, the common `n`. Otherwise the selection is cleared and the frame is walked from
 * the top to match number `local`, which is what landing in a frame from another one needs.
 */
function selectScript(query, matchCase, { local, forward, step }) {
  return `(() => {
    const query = ${JSON.stringify(query)};
    const matchCase = ${matchCase};
    const selection = getSelection();
    let found = false;
    if (${Boolean(step)}) {
      found = window.find(query, matchCase, ${!forward}, false, false, false, false);
    } else {
      selection && selection.removeAllRanges();
      for (let index = 0; index < ${Math.max(1, local | 0)}; index += 1) {
        found = window.find(query, matchCase, false, false, false, false, false);
        if (!found) break;
      }
    }
    let rect = { x: 0, y: 0, width: 0, height: 0 };
    if (found && selection && selection.rangeCount) {
      const r = selection.getRangeAt(0).getBoundingClientRect();
      rect = { x: r.x, y: r.y, width: r.width, height: r.height };
      const node = selection.anchorNode && (selection.anchorNode.nodeType === 1 ? selection.anchorNode : selection.anchorNode.parentElement);
      node && node.scrollIntoView && node.scrollIntoView({ block: "center", inline: "nearest" });
    }
    return { found, rect };
  })()`;
}

const CLEAR_SCRIPT = "getSelection().removeAllRanges()";
const NO_RECT = Object.freeze({ x: 0, y: 0, width: 0, height: 0 });

/**
 * One find request over `frames`, each `{ key, evaluate(code) }` in frame order. `previous` is
 * the state the last request left (null after a clear). Returns the next state and the
 * `found-in-page` fields. A frame that fails to answer counts as having no matches.
 */
async function runFrameFind(previous, frames, query, options = {}) {
  const forward = options.forward !== false;
  const matchCase = Boolean(options.matchCase);
  // Electron's `findNext` is true for the request that OPENS a session (find-session.cjs), not
  // for "the next match". A new session for the query the last one ended on (`n` after Escape
  // kept its selection) carries on from it, as Chromium's does; any other starts at the top.
  const same = Boolean(previous && previous.query === query && previous.matchCase === matchCase);
  const ordinal = options.findNext && !same ? 0 : previous?.ordinal || 0;
  const counts = await Promise.all(frames.map((frame) =>
    frame.evaluate(countScript(query, matchCase)).then((count) => Number(count) || 0, () => 0)));
  const target = findTarget(counts, ordinal, forward);
  const previousFrame = previous?.frameKey != null ? frames.find((frame) => frame.key === previous.frameKey) : null;
  const clear = (frame) => frame.evaluate(CLEAR_SCRIPT).catch(() => {});
  if (!target) {
    if (previousFrame) await clear(previousFrame);
    return { state: { query, matchCase, ordinal: 0, frameKey: null, local: 0 }, result: { matches: 0, activeMatchOrdinal: 0, selectionArea: NO_RECT } };
  }
  const frame = frames[target.frame];
  // The selection a frame keeps is what a person sees as the current match, so the frame the last
  // one was in lets go of it when the match moves to another frame.
  if (previousFrame && previousFrame !== frame) await clear(previousFrame);
  const step = same && previous.frameKey === frame.key && ordinal > 0
    && target.local === previous.local + (forward ? 1 : -1);
  const selected = await frame.evaluate(selectScript(query, matchCase, { local: target.local, forward, step })).catch(() => null);
  const found = Boolean(selected?.found);
  return {
    state: { query, matchCase, ordinal: found ? target.ordinal : 0, frameKey: found ? frame.key : null, local: found ? target.local : 0 },
    result: { matches: target.total, activeMatchOrdinal: found ? target.ordinal : 0, selectionArea: selected?.rect || NO_RECT },
  };
}

/**
 * Find-in-page for an engine without Chromium's: `findInPage`/`stopFindInPage` over whatever
 * frames `frames()` lists. Requests run one after another — every typed letter sends one and each
 * is several frame round trips, so two in flight would select out of order and report a stale
 * count. `emit` gets the `found-in-page` fields.
 */
class FrameFind {
  constructor(frames, emit) {
    this.frames = frames;
    this.emit = emit;
    this.state = null;
    this.requestId = 0;
    this.chain = Promise.resolve();
  }

  find(text, options = {}) {
    const requestId = (this.requestId += 1);
    const run = () => runFrameFind(this.state, this.frames(), String(text), options)
      .then(({ state, result }) => { this.state = state; return result; },
        () => ({ matches: 0, activeMatchOrdinal: 0, selectionArea: NO_RECT }))
      .then((result) => this.emit({ requestId, finalUpdate: true, ...result }));
    this.chain = this.chain.then(run, run);
    return requestId;
  }

  // After any find still running, or it would select again behind the clear. Every frame,
  // because the selection may sit in any of them.
  stop(action = "clearSelection") {
    if (action === "keepSelection") return;
    const clear = () => {
      this.state = null;
      for (const frame of this.frames()) void frame.evaluate(CLEAR_SCRIPT).catch(() => {});
    };
    this.chain = this.chain.then(clear, clear);
  }
}

module.exports = { findTarget, countScript, selectScript, runFrameFind, FrameFind, CLEAR_SCRIPT };
