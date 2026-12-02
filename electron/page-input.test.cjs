"use strict";

// Two ways a page can be told less than the truth about the pointer, both of which
// present to the user as "the click did nothing".

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const main = fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8");
const preload = fs.readFileSync(path.join(__dirname, "preload.cjs"), "utf8");

function body(name, end) {
  const from = main.indexOf(name);
  assert.notEqual(from, -1, `${name} is gone`);
  const to = main.indexOf(end, from);
  assert.notEqual(to, -1, `${name} no longer reaches ${end}`);
  return main.slice(from, to);
}

// --- a held button has to reach the page ---
//
// `MouseEvent.buttons` is what a page reads to tell a drag from a pointer merely travelling, and
// it is filled in from the held-button state rather than from the event's `button` field. A move
// sent without it reads as an idle pointer. Every site that implements its own drag — a canvas, a
// slider, a whiteboard, a text selection — gated on exactly that, and saw nothing.

test("the held-button modifiers are the names Chromium accepts", () => {
  // Lowercase. Electron's InputEvent.modifiers enumerates them that way, and an
  // unrecognised modifier is dropped silently — which is the failure this pins.
  assert.match(main, /left: "leftbuttondown"/);
  assert.match(main, /middle: "middlebuttondown"/);
  assert.match(main, /right: "rightbuttondown"/);
  // And they are applied on the direct path, which is the one that takes modifiers at all.
  assert.match(main, /function sendPointerEventDirect\(contents, event\)/);
  assert.match(main, /\? withButtonDown\(base\.modifiers, event\.button\)/);
});

test("a terminal drag says the button is held, and a release says it is not", () => {
  const dispatch = body("function dispatchMouse(cb, rawX, rawY, release)", "const KITTY_KEYS");
  assert.match(dispatch, /held: type !== "mouseUp",/);
  assert.match(dispatch, /sendPointerEvent\(currentWindows\(\)\.win, \{/);
});

test("an agent drag says so through every intermediate move", () => {
  const drag = body('case "native-drag": {', 'case "frame-mode":');
  // The press, and the one loop that issues all three interpolated moves. The release
  // deliberately says nothing, because by then the button is no longer down.
  assert.equal((drag.match(/held: true/g) || []).length, 2);
  assert.match(drag, /type: "mouseDown".*held: true/);
  assert.doesNotMatch(drag, /type: "mouseUp".*held: true/);
});

// --- and it has to reach a frame in another process ---
//
// `sendInputEvent` delivers into the root frame's widget and nothing hit-tests past a process
// boundary from there, so a click over a cross-SITE iframe stopped at the `<iframe>` element in
// the parent. Measured in the pane with two local servers: same-site (differing only by port)
// the child saw the click; cross-site it saw nothing and the parent saw target "f".

test("every pointer path goes through the router rather than straight at the widget", () => {
  // The four callers: the terminal's own mouse, the hint click, the agent, the float viewer.
  for (const site of [
    "function dispatchMouse", 'case "native-click":', "function agentNativeClick", "relayInputEvents(kind,",
  ]) {
    assert.ok(main.includes(site), `${site} is gone`);
  }
  // No mouse event may be sent directly any more, except from inside the fallback itself.
  const direct = main.match(/\.sendInputEvent\(\{\s*\n?\s*type: "mouse[A-Za-z]+"/g) || [];
  assert.deepEqual(direct, [], "a mouse event still bypasses sendPointerEvent");
});

test("the router prefers CDP and falls back to the direct path", () => {
  const router = body("function sendPointerEvent(tab, event)", "// The pre-CDP path");
  assert.match(router, /if \(params && ensureDebugger\(tab\)\) \{/);
  assert.match(router, /Input\.dispatchMouseEvent/);
  // A failed CDP command must still deliver the event rather than dropping it.
  assert.match(router, /\.catch\(\(error\) => \{[^]*?sendPointerEventDirect\(contents, event\);/);
  // And when the debugger cannot be had at all.
  assert.match(router, /\}\s*\n\s*sendPointerEventDirect\(contents, event\);\s*\n\}/);
});

// The two routes do not take the same coordinates. `sendInputEvent` wants unzoomed window DIPs,
// which is what every caller here produces; CDP wants CSS pixels in the top frame's viewport.
// This pane runs at 0.8 by default, so sending one where the other is expected puts every click
// a fifth of the way off target — far enough to miss the control and land on the page behind it.
test("CDP gets CSS pixels, not the window DIPs the direct path takes", () => {
  const router = body("function sendPointerEvent(tab, event)", "// The pre-CDP path");
  assert.match(router, /const zoom = contents\.getZoomFactor\(\) \|\| 1;/);
  assert.match(router, /x: Math\.round\(event\.x \/ zoom\)/);
  assert.match(router, /y: Math\.round\(event\.y \/ zoom\)/);
  // And the fallback keeps the unconverted point.
  assert.match(router, /sendPointerEventDirect\(contents, event\)/);
});

// The root session was not enough — but it must not get the event as WELL. Sending to the root and
// to the frame both made the root page see a click on the `<iframe>`, which focused the parent and
// blurred the frame: measured on the Google Meet whiteboard, two `blur`s 5ms after every
// pointerdown, and Excalidraw abandoned the stroke in progress each time.
test("an event over a frame goes to that frame alone, not to the root as well", () => {
  const router = body("function sendPointerEvent(tab, event)", "// The pre-CDP path");
  assert.match(router, /target = pointerTarget\(oopifSessions\(tab\), point, applied\);/);
  // The root only when no frame takes it.
  assert.match(router, /if \(!target\) \{[^]*?sendCommand\("Input\.dispatchMouseEvent", params\)[^]*?return;\s*\n\s*\}/);
  assert.match(router, /\{ \.\.\.params, x: target\.x, y: target\.y \},\s*\n\s*target\.sessionId,/);
  // And the drag stays with the frame that took the press.
  assert.match(router, /pointerCaptures\.set\(tab, nextCapture\(captured, params\.type, target\)\);/);
});

// Chrome hit-tests a root-session event across the frame tree itself, overlays included. Routing
// by the frame's box sent every click on claude.ai's share popover — drawn over the artifact
// iframe — into the artifact instead.
test("an engine that hit-tests frames itself gets every pointer event on the root", () => {
  const router = body("function sendPointerEvent(tab, event)", "// The pre-CDP path");
  assert.match(router, /let target = null;\s*\n(\s*\/\/.*\n)*\s*if \(!capability\(contents, "hitTestsFrames"\)\) \{/);
  // The boxes are still read: a hint clicked inside a frame is placed with them.
  assert.match(router, /if \(params\.type === "mouseMoved"\) scheduleOopifRectRefresh\(tab\);/);
});

// The same bug on Electron: a frame's box contains the popover drawn over it. The parent is asked
// what is really at the point before a frame gets the event.
test("a frame only takes an event when the parent shows that frame at the point", () => {
  const router = body("function sendPointerEvent(tab, event)", "// The pre-CDP path");
  assert.match(router, /if \(target && !applied && !\(await frameOnTop\(tab, target\.sessionId, point, params\.type\)\)\) \{\s*\n\s*target = null;/);
  const check = body("async function frameOnTop(tab, sessionId, point, type)", "function dispatchPointer");
  assert.match(check, /sendCommand\("DOM\.getNodeForLocation", \{/);
  assert.match(check, /ignorePointerEventsNone: false/);
  assert.match(check, /const onTop = hit\?\.backendNodeId === ownerNode;/);
  // No owner read yet, or no answer in time: the box decides, as before.
  assert.match(check, /if \(!ownerNode\) return true;/);
  assert.match(check, /catch \(error\) \{[^]*?return true;/);
  // In order: a check must not let a later event overtake an earlier one.
  assert.match(router, /const chain = \(pointerChains\.get\(tab\) \|\| Promise\.resolve\(\)\)\.then\(step, step\);/);
});

test("sessions are flattened onto this connection, with the DOM domain they need", () => {
  // Without `flatten` each child session would need its own transport.
  assert.match(main, /autoAttach: true, waitForDebuggerOnStart: false, flatten: true,/);
  // `DOM.getFrameOwner`/`getBoxModel` answer nothing until DOM is enabled — measured: every
  // rect stayed null and no frame was ever aimed at.
  assert.match(main, /sendCommand\("DOM\.enable"\)/);
  // Only iframes. A worker has a session too and no place on screen.
  assert.match(main, /if \(params\?\.targetInfo\?\.type !== "iframe"\) return;/);
});

test("attaching happens on dom-ready, not on the first click", () => {
  // Measured: attaching lazily meant the first click went out before any session existed and
  // reached nobody, while the second landed.
  const domReady = body('onContents("dom-ready", () => {', "// Gone on the way out");
  assert.match(domReady, /if \(ensureDebugger\(tab\)\) watchOopifSessions\(tab\);/);
});

test("frame boxes are refreshed on the move, which is what precedes every click", () => {
  const router = body("function sendPointerEvent(tab, event)", "// The pre-CDP path");
  // Not on the press: this path is synchronous and cannot await the read, so a refresh started
  // there would still be in flight when the press is routed.
  assert.match(router, /if \(params\.type === "mouseMoved"\) scheduleOopifRectRefresh\(tab\);/);
  assert.doesNotMatch(router, /if \(params\.type === "mousePressed"\) void refreshOopifRects/);
  // Throttled, because two CDP round trips per motion report is not affordable.
  assert.match(main, /if \(now - \(oopifRectRefreshAt\.get\(tab\) \|\| 0\) < 250\) return;/);
});

// Only the top frame answers an agent request — refs are the `f` hint labels, and a subframe's
// would collide. Sending to the FOCUSED frame therefore gets no reply whenever focus is inside a
// subframe, which it is as soon as someone clicks an embedded app.
//
// Survivable while a cross-origin subframe could not register as a shortcut frame: delivery fell
// back to the main frame by itself. Once every frame registers, this became "every agent call
// times out while the page is plainly alive" — measured on a Google Meet add-on panel, `snapshot`
// at 10s and `page-diag` at 3s, with `eval` answering fine because it takes another path.
test("an agent request goes to the main frame, which is the only one that answers", () => {
  assert.match(main, /sendToMainTabFrame\(tab, "tweb-agent-request", \{ id, method, params \}\)/);
  assert.doesNotMatch(main, /sendToFocusedTabFrame\(tab, "tweb-agent-request"/);
});

// Getting INTO an embedded app takes three things, and all three were measured missing.
//
// End to end on a two-deep cross-origin panel (the shape Google Meet's add-ons have): `f` hints
// the frame, the pick focuses it, the next `f` runs INSIDE it, and picking there opened the
// popup — `tab opened 2`. Each assertion below is one of the steps that was broken.

test("a click into an out-of-process frame also gives it focus, unless it already has it", () => {
  const router = body("function sendPointerEvent(tab, event)", "// The pre-CDP path");
  assert.match(router, /Emulation\.setFocusEmulationEnabled/);
  // `document.hasFocus()` is true while focus is anywhere inside the frame, same-origin children
  // included. Calling `focus()` then pulls it up out of the child — measured: every release blurred
  // the whiteboard's same-origin canvas iframe and the next stroke drew nothing.
  assert.match(router, /expression: "document\.hasFocus\(\) \|\| window\.focus\(\)"/);
});

test("a subframe's click point is moved into the top frame's viewport", () => {
  const helper = body("function frameViewportPoint(tab, sourceFrame, point)", "// Send one pointer event");
  assert.match(helper, /return \{ x: point\.x \+ info\.rect\.x, y: point\.y \+ info\.rect\.y \};/);
  // The main frame already reports top-viewport coordinates and must not be shifted.
  assert.match(helper, /if \(!sourceFrame \|\| sourceFrame === tab\.webContents\.mainFrame\) return point;/);
  // And the hint click is what passes the source frame through.
  assert.match(main, /pageToWindowPoint\(contents, frameViewportPoint\(tab, sourceFrame, value\)\)/);
});

test("a frame's URL is re-read once it has one", () => {
  // `Target.attachedToTarget` fires before the frame has a URL, so the value stored then is
  // empty — and `frameViewportPoint` matches on exactly that.
  const refresh = body("async function refreshOopifRects(tab)", "function sendPointerEvent");
  assert.match(refresh, /expression: "location\.href", returnByValue: true,/);
  // Re-read from the live entry rather than the one captured before the awaits: a refresh is
  // asynchronous and an attach may have landed in between.
  assert.match(refresh, /sessions\.set\(sessionId, \{ \.\.\.sessions\.get\(sessionId\), url, rect, ownerNode: ownerNodes\.get\(sessionId\) \}\)/);
});

// A frame nested inside ANOTHER out-of-process frame — which is the shape a Google Meet add-on
// has — could not be placed at all, and an unplaced frame is never aimed at. Two reasons, both
// measured on the live panel, both of which this covers:
//
//   `DOM.getFrameOwner` was asked of the ROOT session, and the owning `<iframe>` lives in the
//   intermediate frame's process. Every call answered `Could not compute box model`, so every
//   rect stayed null.
//
//   And the box, once obtained, is in the coordinates of whichever document holds the element.
//   An add-on panel sits in a plain `<iframe>` with no src, so a box measured there is off by
//   wherever that panel is on screen.
test("a frame is measured by the session that holds it, and composed up the tree", () => {
  const refresh = body("async function refreshOopifRects(tab)", "function sendPointerEvent");
  // Asked of the parent, not the root.
  assert.match(refresh, /"DOM\.getFrameOwner", \{ frameId: info\.frameId \}, info\.parent/);
  // A backend node id cannot be called on, so it is resolved first and measured in the page —
  // `getBoundingClientRect` is the coordinate space the mouse router works in.
  assert.match(refresh, /"DOM\.resolveNode"/);
  assert.match(refresh, /"Runtime\.callFunctionOn"/);
  assert.match(refresh, /this\.getBoundingClientRect\(\)/);
  // The same-origin frames in between are added by walking up from the owner's own document.
  assert.match(refresh, /win\.frameElement\.getBoundingClientRect\(\)/);
  // And when that walk stopped at a process boundary, the parent's rect completes it.
  assert.match(refresh, /if \(!box\.atTop\) \{/);
  assert.match(refresh, /x: rect\.x \+ outer\.x, y: rect\.y \+ outer\.y/);
});

test("the parent session is recorded at attach, which is the only time it is told", () => {
  // The session a `Target.attachedToTarget` arrives on is the one whose document holds the
  // frame. It is the fourth argument of the message event and was being dropped.
  assert.match(main, /\(_event, method, params, parentSessionId\) => \{/);
  assert.match(main, /parent: String\(parentSessionId \|\| ""\),/);
  // Each child session needs its own DOM domain, or it cannot resolve a frame nested below it.
  assert.match(main, /for \(const domain of \["Runtime\.enable", "DOM\.enable"\]\)/);
});

test("the file chooser no longer treats 'attached' as 'wired up'", () => {
  // The mouse router attaches the same debugger now, so `isAttached()` stopped implying that
  // the chooser's own listeners had been registered — it would have skipped registering them.
  assert.match(main, /const chooserWiredTabs = new WeakSet\(\);/);
  assert.match(main, /if \(chooserWiredTabs\.has\(tab\)\) return true;/);
  assert.match(main, /chooserWiredTabs\.delete\(tab\);/);
});

// --- a script-opened popup keeps its opener; a link-opened one does not ---
//
// Denying every `window.open` breaks every popup-based sign-in twice over: the opener gets null
// so the flow cannot start, and a popup that runs anyway cannot deliver its result. Measured on
// the live Google Meet Whiteboard add-on, which signs in through Google Identity Services — the
// callback `accounts.google.com/gsi/transform` is a UI-less page that posts the credential to
// its opener and closes itself, so with a null opener it throws and stays a blank white tab.
// That was the whole of "로그인 진행하니까 그냥 빈 흰색 화면".

test("a script-opened popup is allowed, and gets this pane's window options", () => {
  const handler = body("setWindowOpenHandler((details) => {", 'onContents("did-create-window"');
  assert.match(handler, /if \(details\.disposition === "new-window"\) \{/);
  // The overrides are the point. An Electron popup with none is not an offscreen window, so it
  // has no display to paint into — that is the `innerWidth: 0, screen: 0x0` tab that froze the
  // pane when allowing was tried before. With them: `inner=1800x1125 screen=1440x900`.
  // On the opener's engine: `window.opener` cannot cross engines.
  assert.match(handler, /action: "allow", overrideBrowserWindowOptions: browserWindowOptions\(undefined, tabEngine\(tab\)\)/);
  // Everything else still opens as a fresh tab, on the engine its site is pinned to if any.
  assert.match(handler, /setImmediate\(\(\) => openTabRouted\(tab, target, activate\)\)/);
  assert.match(handler, /action: "deny"/);
});

// A plain `<a target="_blank">` and `window.open(url, "_blank")` with no features both arrive as
// `foreground-tab` with identical details — measured, they cannot be told apart. Chrome gives the
// link no opener (implicit `noopener`) and the script call one, so allowing that disposition
// would hand an opener to every link on a guess, which is reverse tabnabbing. A popup-based
// sign-in always passes features (GSI passes `toolbar=no,location=no,...`), so nothing is lost.
test("the ambiguous disposition is not allowed through", () => {
  const handler = body("setWindowOpenHandler((details) => {", 'onContents("did-create-window"');
  assert.doesNotMatch(handler, /foreground-tab/);
});

test("the window Electron made for an opener is taken into the tab list", () => {
  // Created hidden and offscreen like every tab here, so unadopted it is a window the user can
  // neither see nor close.
  const adopt = body('onContents("did-create-window", (child, details) => {', 'onContents("did-start-navigation"');
  assert.match(adopt, /adoptTab\(child, details\.url \|\| want\?\.url \|\| "about:blank"/);
  // Sized here rather than left to the reconciler a second later: the first frames of a wrongly
  // sized window are dropped, and this is the active tab by then.
  assert.match(adopt, /child\.setContentSize\(logical\.width, logical\.height\)/);
});

test("a page cannot resize or move its own window", () => {
  // A popup's `resizeTo` left the offscreen view painting at the page's size while the window
  // still reported the pane's, so every frame was dropped and the pane stayed blank.
  const refuse = body('onContents("content-bounds-updated", (event, bounds) => {', 'onContents("did-create-window"');
  assert.match(refuse, /event\.preventDefault\(\);/);
});

// Electron 43 never resizes an offscreen popup after creation, and a popup opened by a popup
// paints at deviceScaleFactor 1, so a popup's frames are scaled to the pane rather than dropped.
test("a popup's frames are scaled to the pane instead of dropped", () => {
  const adopt = body('onContents("did-create-window", (child, details) => {', 'onContents("did-start-navigation"');
  assert.match(adopt, /popupTabs\.add\(child\);[^]*?\n\s*adoptTab\(child/);
  const queue = body("function queueFrame(tab, image", "function repaintActiveTab");
  const scaled = queue.indexOf("image.resize(");
  const dropped = queue.indexOf("tweb: frame dropped");
  assert.ok(scaled !== -1 && scaled < dropped, "a popup's frame is scaled before the size check drops it");
  assert.match(queue, /popupTabs\.has\(tab\)/);
  // The damage rect is in the popup's pixels, so a scaled frame goes out whole.
  assert.match(queue, /dirty = null;/);
});

// Electron 43 never paints a popup whose first page shares its opener's renderer (0x0, no
// `paint`): Naver Pay's password keypad. Its first navigation is stopped and issued again from a
// committed about:blank, which gives the page a widget of its own. See popup-fresh-document.cjs.
test("a same-site popup loads its first page over a fresh document", () => {
  const adopt = body('onContents("did-create-window", (child, details) => {', 'onContents("did-start-navigation"');
  // Armed before the popup's first navigation starts, which is after this handler returns.
  assert.match(adopt, /if \(popupNeedsFreshDocument\(details\)\) loadPopupOverFreshDocument\(child, details\);\s*adoptTab\(child/);
  const load = body("function loadPopupOverFreshDocument(", "\n}\n");
  const stopped = load.indexOf("event.preventDefault()");
  const blank = load.indexOf('retryLoad(() => contents.loadURL("about:blank")');
  const again = load.indexOf("contents.loadURL(url, options)");
  assert.match(load, /contents\.on\("will-frame-navigate", intercept\)/);
  assert.ok(stopped !== -1 && stopped < blank && blank < again,
    "the first navigation is stopped, about:blank commits, then the same URL loads");
  // Only the page window.open asked for: anything else may carry a body.
  assert.match(load, /if \(event\.url !== url\) return;/);
  // One shot: the popup's later navigations are its own.
  assert.match(load, /contents\.off\("will-frame-navigate", intercept\)/);
  // The referrer goes along, and the about:blank entry does not stay in Back.
  assert.match(load, /httpReferrer: referrer/);
  assert.match(load, /removeEntryAtIndex\(0\)/);
});

test("pointer input lands on the popup's real size, not the pane's", () => {
  for (const fn of ["function logicalMousePoint(", "function nativePanePoint(", "function cellMetrics("]) {
    const source = body(fn, "\n}\n");
    assert.match(source, /tabLogicalSize\(currentWindows\(\)\.win,/, `${fn} maps onto the tab's own size`);
  }
  assert.match(body("function tabLogicalSize(", "\n}\n"), /popupWindowSizes\.get\(tab\)/);
  // Measured from the page: `getContentSize()` reports what was asked for, not what the popup is.
  assert.match(body("async function measurePopupSize(", "\n}\n"), /\[outerWidth, outerHeight\]/);
});

test("middle-click still does not steal focus, while window.open does", () => {
  const handler = body("setWindowOpenHandler((details) => {", 'onContents("did-create-window"');
  assert.match(handler, /const activate = details\.disposition !== "background-tab";/);
});

// --- tmux quantises the pointer, so the gap between two reports is filled ---
//
// A pane asks for pixel-resolution mouse reporting (`\033[?1016h`) and inside tmux never gets
// it: tmux 3.5a does not know that mode. `input.c` handles 1000, 1001, 1002, 1003, 1004, 1005,
// 1006, 1047 and 1049, and the string "1016" appears in none of `tty-keys.c`, `input.c`, `tty.c`
// or `screen.c`. The request is swallowed rather than forwarded to the outer terminal, so every
// coordinate arrives snapped to the cell grid — about 5 CSS px across and 11 to 19 down.
//
// Horizontally that is fine. Vertically the pointer cannot move until it has crossed a whole
// cell, so a diagonal drag arrives as a staircase and a whiteboard draws a staircase. Measured
// in the pane: nothing is LOST — `getCoalescedEvents()` returned exactly as many points as were
// sent, every one with `buttons: 1` — the samples are simply too far apart.

test("the gap is filled only while a button is held, and only inside tmux", () => {
  const dispatch = body("function dispatchMouse(cb, rawX, rawY, release)", "const KITTY_KEYS");
  // And not when the point is the native pointer's own: its moves already are the path.
  assert.match(dispatch, /if \(type === "mouseMove" && button && paneIsInTmux\(\) && !native\)/);
  // A hover is quantised too, and nothing reads the path of one — filling it would be three
  // times the hit-testing for no visible difference.
  assert.doesNotMatch(dispatch, /if \(type === "mouseMove" && paneIsInTmux\(\)\)/);
});

test("the cell size comes from the same numbers that quantised the point", () => {
  const dispatch = body("function dispatchMouse(cb, rawX, rawY, release)", "const KITTY_KEYS");
  // `logicalMousePoint`'s tmux branch divides by exactly these, so a cell here is the step the
  // grid actually takes. Anything else would fill gaps that are not there, or miss real ones.
  assert.match(dispatch, /const cell = \{ x: logical\.width \/ vp\.cols, y: logical\.height \/ vp\.rows \};/);
  assert.match(dispatch, /interpolatePoints\(state\.lastDragPoint, \{ x, y \}, cell\)/);
});

test("the inserted points say the button is held, and carry no click count", () => {
  const dispatch = body("function dispatchMouse(cb, rawX, rawY, release)", "const KITTY_KEYS");
  // Without `held` each one reads as `buttons: 0` and the page treats the drag as finished —
  // the same failure the modifiers fix above addressed, reintroduced one line lower.
  assert.match(dispatch, /type: "mouseMove", x: point\.x, y: point\.y, button, modifiers, held: true, clickCount: 0,/);
});

test("a drag does not begin from wherever the pointer was before it", () => {
  const dispatch = body("function dispatchMouse(cb, rawX, rawY, release)", "const KITTY_KEYS");
  // Cleared on release and whenever no button is down, so the first motion of a drag has
  // nothing to interpolate from and the press position is not joined to a stale point.
  assert.match(dispatch, /state\.lastDragPoint = type === "mouseUp" \|\| !button \? null : \{ x, y \};/);
});

// --- `f` hints every frame at once ---
//
// A frame can only collect its OWN targets: a cross-origin frame's contents are unreachable
// from the parent by construction. So an embedded app — a Google Meet add-on panel — was
// hinted as ONE badge over the whole panel, and reaching a button inside it took a second `f`
// after picking that badge. Two steps for one intention, and the first step put a badge over a
// panel rather than over its controls.
//
// Every frame draws its own badges simultaneously now. Measured on a three-deep chain of
// differing sites: one `f` lit 2 badges in the top frame, 1 in the middle and 2 in the
// innermost, with labels `s,d` / `a` / `f,g` — no collision — and `f` then `g` clicked the
// innermost button directly.

test("the engine opens a round and asks every ready frame, not just the focused one", () => {
  assert.match(main, /function startHintRound\(tab\)/);
  // Every frame in the subtree that has registered, rather than `focusedFrame`.
  assert.match(main, /const frames = \[mainFrame, \.\.\.\(mainFrame\?\.framesInSubtree \|\| \[\]\)\]/);
  assert.match(main, /if \(ready\.has\(key\)\) expected\.add\(key\)/);
  // And `f` itself reaches all of them, since each has to answer with its own count.
  const key = body("function routeHintShortcut(tab, key, modifiers)", "function dispatchNamedKey(");
  assert.match(key, /startHintRound\(tab\);/);
  assert.match(key, /sendToTabFrames\(tab, "tweb-terminal-key"/);
  // Both key sources open the round: the pane, and the float viewer. The viewer used to send `f`
  // straight to the page, the count arrived with no round open, and no badge was drawn.
  assert.match(body("function dispatchNamedKey(", "const text = eventKind"),
    /routeHintShortcut\(currentWindows\(\)\.win, key, modifiers\)/);
  const viewer = body('ipcMain.on("tweb-float-input"', 'ipcMain.on("tweb-float-resized"');
  assert.ok(viewer.indexOf("routeHintShortcut(tab,") !== -1, "the float viewer skips the hint round");
  assert.ok(viewer.indexOf("routeHintShortcut(tab,") < viewer.indexOf("relayInputEvents("),
    "the viewer relays `f` to the page before the round is open");
});

test("the labels are divided so no two frames produce the same one", () => {
  assert.match(main, /const \{ shareLabels \} = require\("\.\/hint-labels\.cjs"\)/);
  const close = body("function closeHintRound(tab)", "// `f`. Ask every frame");
  assert.match(close, /shareLabels\(entries\.map\(/);
  assert.match(close, /entry\.frame\.send\("tweb-hint-space", \{ offset: offsets\[key\], count: entry\.count, total, round: round\.id \}\)/);
  // A round nobody has targets for ends rather than leaving every frame waiting.
  assert.match(close, /if \(total === 0\) \{/);
});

test("a key during a round goes to every frame, because the badge may be in any of them", () => {
  const route = body("function routeHintKey(tab, key)", "// --- agent bridge ---");
  assert.match(route, /sendToTabFrames\(tab, "tweb-hint-key", key, round\.id\)/);
  assert.match(route, /if \(key === "Escape"\) \{\s*\n\s*endHintRound\(tab\);/);
  assert.doesNotMatch(route, /sendToFocusedTabFrame/);
});

// A frame whose block does not match what has been typed is the ORDINARY case — the label
// belongs to another frame. Cancelling on it would tear that frame's badges down mid-round,
// so the frame reports the miss and the engine ends the round only when every frame has.
test("a miss ends the round only when no frame matched", () => {
  const miss = body('    case "hint-miss": {', 'case "native-hover":');
  // Counted against the frames that DREW badges. Counting every frame asked meant a frame with
  // nothing to hint — two of three on Google Meet — could never report, so a wrong letter left the
  // round open with every badge hidden and each later `f` was appended to the label (`zf`, `zff`).
  assert.match(miss, /round\.missed\.add\(frameKey\(sourceFrame\)\);/);
  assert.match(miss, /if \(round\.missed\.size >= round\.drawn\) endHintRound\(tab\);/);
  assert.doesNotMatch(miss, /round\.counts\.size/);
  // A miss for a prefix that is no longer the one typed is stale and must not count.
  assert.match(miss, /if \(String\(value\?\.typed \?\? ""\) !== round\.typed\) break;/);
  // Only frames that will report are counted as drawing.
  assert.match(main, /if \(entry\.count > 0\) \{\s*\n\s*round\.drawn \+= 1;\s*\n\s*round\.drawnKeys\.add\(key\);/);
  // Each keystroke starts the tally over.
  assert.match(main, /round\.missed\.clear\(\);/);
  // And the badges come down everywhere at once, not just where the pick happened.
  assert.match(main, /sendToTabFrames\(tab, "tweb-hint-end"\)/);
});

// Measured on gestalt: a frame's badges went away without a pick (the page side tore the picker
// down), the engine never heard, and the open round claimed every key — `f` and every shortcut
// were appended to the typed label until Escape. A frame that drew has to say it lost them.
test("a frame that drew badges and lost them ends the round", () => {
  const lost = body('    case "hint-lost": {', 'case "native-hover":');
  // Only for THIS round, so a frame tearing down the previous round's badges cannot end the next.
  assert.match(lost, /value\?\.round !== round\.id\) break;/);
  // Only from a frame that drew — a frame with nothing to hint has no badges to lose.
  // Or when the frame that drew is gone: a reload hands the new document a new frame token, so
  // the report comes from a key the round never saw.
  assert.match(lost, /if \(round\.drawnKeys\.has\(frameKey\(sourceFrame\)\) \|\| drawnFrameGone\(tab, round\)\) endHintRound\(tab\);/);
  assert.match(main, /return \[\.\.\.round\.drawnKeys\]\.some\(\(key\) => !live\.has\(key\)\);/);
  assert.match(main, /id: \+\+hintRoundSerial,/);
  // Two ways the preload finds out: its own picker going away, and a round key arriving
  // at a document that has no picker (a reload replaced it, so nothing could be sent).
  assert.match(preload, /if \(reportLoss && pickerState\?\.mode === "hint" && pickerState\.shared\) \{\s*\n\s*send\("hint-lost", \{ round: pickerState\.round \}\);/);
  assert.match(preload, /ipcRenderer\.on\("tweb-hint-key", \(_event, key, round\) => \{\s*\n(\s*\/\/.*\n)*\s*if \(pickerState\?\.mode !== "hint"\) \{\s*\n\s*if \(Number\.isFinite\(round\)\) send\("hint-lost", \{ round \}\);/);
  // A pick and the engine's own end are not losses.
  assert.match(preload, /cancelPicker\(false, false\);\s*\n\s*onPick\(selected\);/);
  assert.match(preload, /if \(pickerState\?\.mode === "hint"\) cancelPicker\(true, false\);/);
});

test("a subframe that answers late is left out rather than holding the hints back", () => {
  assert.match(main, /const HINT_ROUND_WAIT_MS = 120;/);
  assert.match(main, /round\.timer = setTimeout\(\(\) => hintRoundWaitElapsed\(tab\), HINT_ROUND_WAIT_MS\)/);
});

test("the main frame is waited for, since a round without it draws nothing", () => {
  // On YouTube the main frame took 225ms to count while a video played; the round closed at
  // 120ms with only an ad frame's 0 and `f` showed nothing.
  const elapsed = body("function hintRoundWaitElapsed(tab)", "function closeHintRound(tab)");
  assert.match(elapsed, /if \(!round\.mainKey \|\| round\.counts\.has\(round\.mainKey\)\) \{\s*\n\s*closeHintRound\(tab\);/);
  assert.match(elapsed, /setTimeout\(\(\) => closeHintRound\(tab\),\s*\n?\s*HINT_ROUND_MAIN_FRAME_CAP_MS - HINT_ROUND_WAIT_MS\)/);
  const note = body("function noteHintCount(tab, frame, count)", "function hintRoundWaitElapsed(tab)");
  assert.match(note, /else if \(round\.waitElapsed && key === round\.mainKey\) closeHintRound\(tab\);/);
});

// --- a frame that does not answer must not hold the engine ---
//
// A frame that is still being created, or has just navigated, can leave a CDP command
// unanswered rather than failing it. Measured on a Google Meet add-on panel: one
// `Runtime.evaluate` never came back, and because the read that issued it was awaited with no
// bound, `diag` never returned — every later call queued behind it.

test("every command on a frame's session is bounded", () => {
  assert.match(main, /const OOPIF_COMMAND_TIMEOUT_MS = 800;/);
  const helper = body("function sessionCommand(contents, method, params, sessionId)", "// How many hint badges");
  assert.match(helper, /Promise\.race\(\[contents\.debugger\.sendCommand\(method, params, sessionId \|\| undefined\), deadline\]\)/);
  // A timeout rejects; a caller must not mistake "no answer" for "nothing there".
  assert.match(helper, /reject\(new Error\(/);
  assert.match(helper, /\.finally\(\(\) => clearTimeout\(timer\)\)/);
});

test("the picker read and the rect refresh both go through the bound", () => {
  const pickers = body("async function refreshOopifPickers(tab)", "async function refreshOopifRects");
  assert.match(pickers, /sessionCommand\(contents, "Runtime\.evaluate"/);
  assert.doesNotMatch(pickers, /contents\.debugger\.sendCommand\(/);
  // And in parallel, so one slow frame does not add its timeout to every other frame's.
  assert.match(pickers, /await Promise\.all\(/);
  const rects = body("async function refreshOopifRects(tab)", "function sendPointerEvent");
  assert.match(rects, /const send = \(method, params, sessionId\) => sessionCommand\(contents, method, params, sessionId\);/);
});

// --- a large patch must not block the main thread ---
//
// The immediate patch path is unpaced and writes synchronously to the pane's tty. That is right
// for a caret — a few KB, the moment it is painted. A whiteboard being drawn on paints 360-430KB
// of damage just as often; the tty could not drain it, the write blocked in the kernel, and the
// engine's main thread stopped with it. Sampled while stuck: 100% of the main thread was a timer
// callback inside `write()`. The board greyed out and every agent call timed out.

// The budget itself (a stream is held back, a single menu-sized patch goes) is patch-budget.test.cjs.
test("a patch over the immediate budget is handed to the paced path", () => {
  assert.match(main, /const immediatePatchBudget = createPatchBudget\(\);/);
  const patch = body("function sendPatch(image, dirty, generation", "  return true;\n}");
  // Checked after the encode — the size is only known then — and before anything is written.
  const check = patch.indexOf("if (!immediatePatchBudget.allows(png.length)) return false;");
  const write = patch.indexOf("writeGfxChunked(");
  const note = patch.indexOf("immediatePatchBudget.note(png.length);");
  assert.ok(check > 0, "the size check is gone");
  assert.ok(check < write, "the size check must come before the write, or the write has already blocked");
  assert.ok(note > write, "a written patch has to be counted, or a stream is never held back");
});

// A page that changes its own hash (the briefs index's tag buttons set `#t=`) left Electron
// reporting a zoom of 1 while it rendered at the pane's 80%. Every click tweb places converts a
// page point with that factor, so from the second `f` pick on each click landed a quarter past its
// target. The factor is put back after every same-document navigation of the main frame.
test("the pane's zoom is put back after a same-document navigation", () => {
  const handler = body('onContents("did-navigate-in-page"', "let initialZoomApplied");
  assert.match(handler, /if \(!isMainFrame\) return;/);
  assert.match(handler, /const zoomFactor = effectiveZoomFactor\(tab\);\s*\n\s*if \(contents\.getZoomFactor\(\) !== zoomFactor\) contents\.setZoomFactor\(zoomFactor\);/);
});

// A host's own TMUX_PANE is the daemon's, so `ownTmuxPane` is null there, and every passthrough
// path used to return on it: in a hosted pane Ctrl-; switched the engine to edit mode but never set
// `@tweb_edit` or put the client on the passthrough table, so tmux kept the prefix and its own root
// bindings. The pane being served is asked instead, and each pane restores only the clients it armed.
test("edit mode reaches tmux in a pane a host serves", () => {
  const resolver = body("function tmuxPaneId()", "function switchTmuxClientTable(");
  assert.match(resolver, /if \(ownTmuxPane\) return ownTmuxPane;/);
  assert.match(resolver, /currentPane\(\)\?\.paneId/);
  const reconcile = body("function reconcileTmuxPassthrough(", "// `@tweb_edit` on this pane");
  assert.match(reconcile, /const paneId = tmuxPaneId\(\);\s*\n\s*if \(!paneId\) return;/);
  assert.match(reconcile, /setPaneEditOption\(paneId, inputState\(\)\.bypass\);/);
  assert.match(reconcile, /if \(entry\.paneId !== paneId\) continue;/);
  assert.match(reconcile, /passthroughClientTables\.set\(tty, \{ paneId, table: originalTable \|\| "root" \}\);/);
  assert.doesNotMatch(reconcile, /ownTmuxPane/);
  const close = body("function closePaneOnce(record, reason)", "settleWindowSession();");
  assert.match(close, /restoreTmuxPassthroughClients\(record\.paneId\);/);
});
