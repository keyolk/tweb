"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const vm = require("node:vm");
const { findTarget } = require("./find-frames.cjs");
const { CdpWebContents } = require("./web-contents.cjs");

test("the tab ordinal walks frames in order and wraps both ways", () => {
  // main 0, iframe A 2, iframe B 1
  assert.deepStrictEqual(findTarget([0, 2, 1], 0, true), { total: 3, ordinal: 1, frame: 1, local: 1 });
  assert.deepStrictEqual(findTarget([0, 2, 1], 2, true), { total: 3, ordinal: 3, frame: 2, local: 1 });
  assert.deepStrictEqual(findTarget([0, 2, 1], 3, true), { total: 3, ordinal: 1, frame: 1, local: 1 });
  assert.deepStrictEqual(findTarget([0, 2, 1], 1, false), { total: 3, ordinal: 3, frame: 2, local: 1 });
  assert.deepStrictEqual(findTarget([0, 2, 1], 0, false), { total: 3, ordinal: 3, frame: 2, local: 1 });
  assert.strictEqual(findTarget([0, 0], 0, true), null);
  // An ordinal past a total that shrank (the page changed) starts over.
  assert.deepStrictEqual(findTarget([1], 5, true), { total: 1, ordinal: 1, frame: 0, local: 1 });
});

// A frame as find sees it: its rendered text, and a selection that `window.find` moves the way
// Chromium's does — from the current selection, or from the top when there is none.
function fakeFrame(text) {
  const state = { text, selected: -1, scrolled: 0 };
  const matchesOf = (query, matchCase) => {
    const hay = matchCase ? state.text : state.text.toLowerCase();
    const needle = matchCase ? query : query.toLowerCase();
    const at = [];
    for (let i = hay.indexOf(needle); needle && i >= 0; i = hay.indexOf(needle, i + needle.length)) at.push(i);
    return at;
  };
  const selection = {
    get rangeCount() { return state.selected >= 0 ? 1 : 0; },
    removeAllRanges() { state.selected = -1; },
    getRangeAt() { return { getBoundingClientRect: () => ({ x: 1, y: 2, width: 3, height: 4 }) }; },
    get anchorNode() { return { nodeType: 1, scrollIntoView() { state.scrolled += 1; } }; },
    toString() { return ""; },
  };
  const context = vm.createContext({
    document: { body: { get innerText() { return state.text; } } },
    getSelection: () => selection,
    window: {
      find(query, matchCase, backwards) {
        const at = matchesOf(query, matchCase);
        if (!at.length) return false;
        let next;
        if (state.selected < 0) next = backwards ? at.length - 1 : 0;
        else next = state.selected + (backwards ? -1 : 1);
        if (next < 0 || next >= at.length) return false;
        state.selected = next;
        return true;
      },
    },
  });
  return { state, run: (code) => vm.runInContext(code, context) };
}

function tabWith(texts) {
  const engine = { connection: { send: async () => ({}) }, windowFor: () => null };
  const session = { id: "S", on() {}, send: async () => ({}) };
  const contents = new CdpWebContents(engine, "MAIN", session);
  const fakes = new Map();
  texts.forEach((text, index) => {
    const id = index === 0 ? "MAIN" : `F${index}`;
    const frame = contents.ensureFrame(id, index === 0 ? "S" : `OOPIF${index}`);
    frame.parentId = index === 0 ? null : "MAIN";
    frame.mainContextId = 10 + index;
    fakes.set(frame.mainContextId, fakeFrame(text));
  });
  contents.mainFrameId = "MAIN";
  contents.evaluateIn = async (_session, contextId, code) => fakes.get(contextId).run(code);
  const results = [];
  contents.on("found-in-page", (_event, result) => results.push(result));
  const find = async (query, options) => {
    contents.findInPage(query, options);
    await contents.frameFind.chain;
    return results.at(-1);
  };
  return { contents, fakes, find };
}

// What made `/` read 0/0 on a claude.ai artifact: the text is all in one cross-origin iframe.
test("text only inside an iframe is found and selected there", async () => {
  const { fakes, find } = tabWith(["Home toolbar", "A4 중형 리전 and A4 again"]);
  const typed = await find("A4", { findNext: true, forward: true });
  assert.strictEqual(typed.matches, 2);
  assert.strictEqual(typed.activeMatchOrdinal, 1);
  assert.strictEqual(fakes.get(11).state.selected, 0);
  assert.strictEqual(fakes.get(11).state.scrolled, 1);
  const enter = await find("A4", { findNext: false, forward: true });
  assert.strictEqual(enter.activeMatchOrdinal, 2);
  assert.strictEqual(fakes.get(11).state.selected, 1);
  const wrapped = await find("A4", { findNext: false, forward: true });
  assert.strictEqual(wrapped.activeMatchOrdinal, 1);
  assert.strictEqual(fakes.get(11).state.selected, 0);
});

test("stepping from the main frame into an iframe moves the selection with it", async () => {
  const { fakes, find } = tabWith(["kbtest in the page", "mesg-kbtest-prod"]);
  assert.strictEqual((await find("kbtest", { findNext: true, forward: true })).activeMatchOrdinal, 1);
  assert.strictEqual(fakes.get(10).state.selected, 0);
  const next = await find("kbtest", { findNext: false, forward: true });
  assert.deepStrictEqual([next.matches, next.activeMatchOrdinal], [2, 2]);
  assert.strictEqual(fakes.get(10).state.selected, -1, "the main frame let go of the old match");
  assert.strictEqual(fakes.get(11).state.selected, 0);
  const back = await find("kbtest", { findNext: false, forward: false });
  assert.strictEqual(back.activeMatchOrdinal, 1);
  assert.strictEqual(fakes.get(11).state.selected, -1);
  assert.strictEqual(fakes.get(10).state.selected, 0);
});

test("a new query starts at the top; n after Escape carries on; clearing starts over", async () => {
  const { contents, find } = tabWith(["one two one", "one"]);
  await find("one", { findNext: true, forward: true });
  await find("one", { findNext: false, forward: true });
  // Escape kept the selection and ended the session; `n` opens a new one for the same query.
  contents.stopFindInPage("keepSelection");
  assert.strictEqual((await find("one", { findNext: true, forward: true })).activeMatchOrdinal, 3);
  contents.stopFindInPage("clearSelection");
  await contents.frameFind.chain;
  assert.strictEqual((await find("one", { findNext: true, forward: true })).activeMatchOrdinal, 1);
  assert.strictEqual((await find("two", { findNext: true, forward: true })).activeMatchOrdinal, 1);
});

test("nothing anywhere reports 0/0 and clears the old selection", async () => {
  const { fakes, find } = tabWith(["alpha", "beta"]);
  await find("beta", { findNext: true, forward: true });
  assert.strictEqual(fakes.get(11).state.selected, 0);
  const none = await find("betax", { findNext: true, forward: true });
  assert.deepStrictEqual([none.matches, none.activeMatchOrdinal], [0, 0]);
  assert.strictEqual(fakes.get(11).state.selected, -1);
});

test("a frame that fails to answer counts as no matches instead of failing the find", async () => {
  const { contents, find } = tabWith(["gamma", "gamma"]);
  const evaluate = contents.evaluateIn;
  contents.evaluateIn = async (session, contextId, code) => {
    if (contextId === 10) throw new Error("Cannot find context");
    return evaluate(session, contextId, code);
  };
  const result = await find("gamma", { findNext: true, forward: true });
  assert.deepStrictEqual([result.matches, result.activeMatchOrdinal], [1, 1]);
});

test("requests typed in a burst are answered in order", async () => {
  const { contents } = tabWith(["", "abc abd"]);
  const seen = [];
  contents.on("found-in-page", (_event, result) => seen.push([result.requestId, result.matches]));
  contents.findInPage("a", { findNext: true });
  contents.findInPage("ab", { findNext: true });
  contents.findInPage("abc", { findNext: true });
  await contents.frameFind.chain;
  assert.deepStrictEqual(seen.map(([, matches]) => matches), [2, 2, 1]);
  assert.deepStrictEqual(seen.map(([id]) => id), [...seen.map(([id]) => id)].sort((a, b) => a - b));
});

// The WebKit engine had the same main-frame-only find; it walks its frames the same way.
test("the WebKit engine finds text inside an iframe too", async () => {
  const { WebKitWebContents, WebKitFrame } = require("../webkit/web-contents.cjs");
  const engine = { request: async () => ({}), command() {}, windowFor: () => null };
  const contents = new WebKitWebContents(engine, 7);
  const main = fakeFrame("Home toolbar");
  const inner = fakeFrame("A4 중형 리전");
  contents.frames.set("7", new WebKitFrame(contents, "7", 7, false));
  contents.evalIn = async (frame, _world, code) => (frame.isMain ? main : inner).run(code);
  const results = [];
  contents.on("found-in-page", (_event, result) => results.push(result));
  contents.findInPage("A4", { findNext: true, forward: true });
  await contents.frameFind.chain;
  assert.deepStrictEqual([results.at(-1).matches, results.at(-1).activeMatchOrdinal], [1, 1]);
  assert.strictEqual(inner.state.selected, 0);
});
