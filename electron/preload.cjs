const { ipcRenderer, webFrame } = require("electron");

// window.print() must never reach Chromium's own handler.
//
// Chromium services a print by opening the platform's print sheet. This window is
// offscreen and `show: false`, so the sheet has nowhere to appear — and the call never
// returns. Measured: the renderer's main thread blocks permanently, `eval` and page-diag
// both time out, the real key path dies, and the pane keeps painting its last frame so it
// still LOOKS healthy. Killing the pane then leaves the frontend orphaned at PPID 1. Sites
// call `window.print()` from their own Print buttons, so a user reaches this without ever
// pressing Ctrl-P.
//
// The replacement has to live in the PAGE's world, not the preload's: with
// contextIsolation the preload's `window` is a different object, so assigning to it leaves
// the page's own `print` untouched. `webFrame.executeJavaScript` runs in the main world.
//
// The script is spelled out here rather than shared with main.cjs because THIS PRELOAD IS
// SANDBOXED: `require` reaches Electron's builtins and nothing else, and requiring a local
// module fails the whole preload with "module not found" — measured, and it takes every
// shortcut and overlay down with it. main.cjs keeps its own copy for the frames it reaches.
//
// The accessor patch is what covers a child frame. Electron's `frame-created` is too late:
// a page that does `f.contentWindow.document.write(...); f.contentWindow.print()` in ONE
// TICK wedges the renderer before an async shim can land, and writing a receipt into a
// hidden iframe and printing THAT is a common real-site pattern. Patching the accessors
// the page must go through to reach a child shims it synchronously, on the very access
// that precedes the call.
//
// `printToPDF` on the engine side does not go through the page and is unaffected.
function installPrintShim() {
  try {
    webFrame.executeJavaScript(`(() => {
      if (window.__twebPrintShim) return "already";
      window.__twebPrintShim = true;
      const notify = () => window.dispatchEvent(new CustomEvent("tweb-print-request"));
      // Configurable so a page that assigns its own print() still can, and writable so the
      // assignment does not throw in strict mode.
      const define = (target) => Object.defineProperty(target, "print", {
        configurable: true,
        writable: true,
        value: function print() { notify(); },
      });
      define(window);
      const shimChild = (child) => {
        try {
          if (!child || child.__twebPrintShim) return;
          child.__twebPrintShim = true;
          Object.defineProperty(child, "print", {
            configurable: true,
            writable: true,
            value: function print() { notify(); },
          });
        } catch (error) {
          // Cross-origin: unreachable from here, and it gets its own preload instead.
        }
      };
      for (const [proto, property] of [
        [window.HTMLIFrameElement && window.HTMLIFrameElement.prototype, "contentWindow"],
        [window.HTMLIFrameElement && window.HTMLIFrameElement.prototype, "contentDocument"],
        [window.HTMLObjectElement && window.HTMLObjectElement.prototype, "contentWindow"],
      ]) {
        if (!proto) continue;
        const descriptor = Object.getOwnPropertyDescriptor(proto, property);
        if (!descriptor || !descriptor.get) continue;
        Object.defineProperty(proto, property, { ...descriptor, get() {
          const value = descriptor.get.call(this);
          shimChild(property === "contentDocument" ? value && value.defaultView : value);
          return value;
        } });
      }
      return "installed";
    })()`);
  } catch (error) {
    // A frame that is already gone cannot be shimmed, and there is nothing to protect.
    void error;
  }
}
installPrintShim();

{
  const topFrame = window.top === window;
  // Every frame runs shortcuts, cross-origin ones included.
  //
  // This used to be `topFrame || sameOriginFrame`, which left a cross-origin subframe
  // completely inert: it ignored `f`, and `sendToFocusedTabFrame` saw it was not a
  // shortcut frame and handed the key back to the main frame. The main frame's own pass
  // cannot reach into it either — a cross-origin document is not a root `collectRoots`
  // can read — so between the two, an embedded app was unhintable. Measured on a Google
  // Meet call: the Whiteboard add-on is `meet.whiteboard.sdix.io` in a nested iframe and
  // `snapshot` returned not one element of it, only the Meet chrome around it.
  //
  // A frame draws its own hints in its own coordinates, which is where its badges belong
  // and where the boundary clips them anyway. Only the click point has to be absolute,
  // and `topViewportPoint` gets there by asking the parent rather than by a walk the
  // boundary blocks.
  const shortcutFrame = true;
  // Mirrors the engine's two flags: vimium normal-mode keys and Cmd bypass.
  let vimiumEnabled = true;
  let bypassEnabled = false;
  // The old shortcutsEnabled folded into vimiumEnabled — bypass does not gate the
  // preload directly (the engine delivers Cmd natively), so only vimium matters here.
  let insertMode = false;
  let mediaHoverTimer = null;
  let mediaHoverNudge = 0;
  let passThroughEscape = false;
  // Keys an agent `press`/`type` is sending, by name with a count, and when they stop counting.
  // See `allowAgentKeys` in main.cjs: the same sendInputEvent carries the person's keys, so the
  // engine says which ones are the agent's.
  const agentKeys = new Map();
  let agentKeysUntil = 0;
  let passThroughEscapeTimer = null;
  let scrollTarget = null;
  let panTarget = null;
  // The video or audio element picked with `f` or `v`: while it is held, the media keys
  // (`handleMediaKey`) act on it, and Esc lets it go. See `holdMedia`.
  let mediaTarget = null;
  let mediaTargetWatch = null;
  // The page the media was held on (`heldPage`). A single-page site keeps its <video> in the
  // document when it moves to another page, so being connected is not enough to stay held.
  let mediaHeldPage = null;
  // Whether the media is held only because the page went fullscreen on it, so that leaving
  // fullscreen lets it go again. A video the person picked with f or v stays held.
  let mediaHeldByFullscreen = false;
  let tabListRefresh = false;
  let pendingG = false;
  // The `y` copy menu while it is open (startCopyMenu).
  let copyMenuState = null;
  let pendingGTimer = null;
  let pendingZ = false;
  let pendingZTimer = null;
  let pickerState = null;
  // The command palette: a fixed-position menu of actions, opened with `c`. Unlike the
  // hint picker this is a static list, not a DOM scan — see DESIGN §15.
  // The palette is a fuzzy-search menu: type letters to filter by label, and the
  // match runs immediately. `j`/`k` + `Enter` is the fallback when the filter
  // leaves more than one entry. There are no keyboard-shortcut hints in the
  // list — shortcuts like `gd`/`gh`/`T` already work from normal mode, and
  // listing them here would only duplicate them. The palette is for actions
  // that do not have a key: "Open in Chrome" is the reason it exists.
  let commandPaletteState = null;
  // `name` is what `:` calls the entry. It is on the entry rather than in a second table so a
  // new action cannot end up reachable from one surface and not the other — DESIGN.md 16.2 makes
  // the palette's list an implementation detail rather than a ceiling, and that only holds if
  // both surfaces read the same rows.
  const commandPaletteEntries = [
    { name: "chrome", label: "Open in Chrome", action: () => send("chrome-current") },
    // The same page in a Chrome-engine pane beside this one: for a site listed in
    // `engine.chrome_sites` reached by a link, which is told to the user but not moved for them.
    { name: "chrome-pane", label: "Reopen in Chrome pane", action: () => send("chrome-pane") },
    // This tab on another page engine, in place (the engine badge's menu does the same). The
    // page is reloaded there and signed out of whatever only the old engine's cookies held.
    { name: "engine-electron", label: "Switch tab engine: Electron", action: () => send("switch-engine", "electron") },
    { name: "engine-chrome", label: "Switch tab engine: Chrome", action: () => send("switch-engine", "chrome") },
    { name: "engine-webkit", label: "Switch tab engine: WebKit", action: () => send("switch-engine", "webkit") },
    // Chrome's DevTools in a pane beside this one, or Safari's Web Inspector for a WebKit tab. It
    // was CLI-only (`tweb devtools`), so the page in front of the user had no way to reach it.
    { name: "devtools", label: "Open DevTools", action: () => send("open-devtools") },
    { name: "fullscreen", label: "Fullscreen", action: () => send("toggle-fullscreen") },
    // Starts a recording, or stops one and pastes its timeline into the agent pane (`gr`).
    { name: "record", label: "Record for agent (start / stop)", action: () => send("record-toggle") },
    // The same, recorded to be learned: the stop asks the agent to write the site's playbook (`gR`).
    { name: "learn", label: "Learn a flow (record; stop asks for the playbook)", action: () => send("learn-toggle") },
    // An agent asked to be shown something (`tweb learn`) and the user will not: it is told so.
    { name: "decline", label: "Decline the agent's request to be shown", action: () => send("learn-decline") },
    // Moving focus between the floating window and its pane, without closing either. Losing
    // one of them on a busy desktop is the case these exist for.
    { name: "terminal", label: "Focus terminal", action: () => send("focus-terminal") },
    { name: "window", label: "Focus float window", action: () => send("focus-float") },
    // Vimium has no key for adding a bookmark, so tweb gives it none either: a named command and a
    // palette row. `:bookmark name` names it; alone it takes the page title. Same URL → renamed.
    { name: "bookmark", label: "Bookmark this page", argumentOptional: "name", action: (value) => send("bookmark-add", value || "") },
  ];
  // Commands with no palette row. These are the ones that already have a key — listing them in
  // the palette would duplicate the key (DESIGN.md 15.3), but `:` is reached by name and a name
  // is exactly what someone who cannot remember the key is looking for.
  const namedCommands = [
    { name: "reload", help: "reload the page (r)", action: () => send("reload") },
    { name: "float", help: "float the page into a desktop window, or back (W)", action: () => send("toggle-float") },
    { name: "back", help: "history back (H)", action: () => send("history-back") },
    { name: "forward", help: "history forward (L)", action: () => send("history-forward") },
    { name: "tabs", help: "search open tabs (T)", action: () => showTabList() },
    { name: "bookmarks", help: "search bookmarks (b · B for a new tab)", action: () => showBookmarks(false) },
    // In-page overlays, not shortcut sends — `gh`/`gd` reach these same functions.
    { name: "history", help: "history page (gh)", action: () => showHistory() },
    { name: "downloads", help: "downloads (gd)", action: () => showDownloads() },
    { name: "close", help: "close this tab (x)", action: () => send("close-tab") },
    { name: "url", help: "copy the page URL (yy)", action: () => send("copy-url") },
    { name: "print", help: "print on paper with lpr (gp)", action: () => send("print-paper") },
    { name: "zoom", help: "reset zoom (zz)", action: () => send("zoom-reset") },
    // The two that take a value. They report their own error when it is missing, since
    // `:open` with nothing to open is a mistake worth naming rather than a silent no-op.
    { name: "open", help: "open a URL or search here", argument: "url", action: (value) => send("navigate", value) },
    { name: "tab", help: "open a URL or search in a new tab", argument: "url", action: (value) => send("new-tab", value) },
    { name: "engine", help: "move this tab to another page engine", argument: "electron, chrome or webkit", action: (value) => send("switch-engine", value) },
    // What this site may use (site-permissions.cjs). `:permissions reset` forgets the site.
    { name: "permit", help: "let this site use a device or API", argument: "camera, mic, notifications, clipboard or midi", action: (value) => send("site-permission", { op: "permit", argument: value }) },
    { name: "forbid", help: "stop this site using a device or API", argument: "camera, mic, notifications, clipboard or midi", action: (value) => send("site-permission", { op: "forbid", argument: value }) },
    { name: "permissions", help: 'list what this site may use · "reset" forgets the site', action: (value) => send("site-permission", { op: "list", argument: value }) },
    // Narrowest first. `:clear-data` alone reports what `all` would do rather than doing it.
    { name: "clear-site", help: "clear this site’s cookies and storage", action: () => send("clear-data", { scope: "site" }) },
    { name: "clear-cache", help: "clear the HTTP cache", action: () => send("clear-data", { scope: "cache" }) },
    { name: "clear-data", help: 'clear browsing data by scope — alone, says what "all" would clear', action: (value) => send("clear-data", { scope: value }) },
  ];
  // Both tables, by name. Palette rows win a collision, since a row the user can see is the one
  // they will expect `:` to reach.
  const commandsByName = new Map(
    [...namedCommands, ...commandPaletteEntries]
      .filter((entry) => entry.name)
      .map((entry) => [entry.name, entry]),
  );
  // The command-line parse, inlined rather than required.
  //
  // WHY inlined. The preload runs SANDBOXED — Electron 20+ makes that the default and nothing
  // here turns it off — and a sandboxed preload resolves no relative `require`. Measured under
  // Electron 43.2.0: `require("./mod.cjs")` from a preload fails with "module not found" even
  // when the file sits beside it. The cost of getting this wrong is not the feature failing, it
  // is the preload throwing WHILE IT LOADS, which takes every shortcut in the pane down with it —
  // observed live as `Unable to load preload script` with `f`, `w` and `c` all dead.
  //
  // The logic is duplicated in command-line.cjs, which is where it is unit-tested; a regression
  // test compares the two so they cannot drift.
  const SCRIPT_PREFIXES = ["js", "!"];
  const RESULT_LIMIT = 2000;

  function parseCommandLine(input) {
    const line = String(input == null ? "" : input).trim();
    if (!line) return { kind: "empty" };
    const body = line.startsWith(":") ? line.slice(1).trim() : line;
    if (!body) return { kind: "empty" };
    if (body.startsWith("!")) return { kind: "script", source: body.slice(1).trim() };
    const separator = body.search(/\s/);
    const head = (separator === -1 ? body : body.slice(0, separator)).toLowerCase();
    const rest = separator === -1 ? "" : body.slice(separator + 1).trim();
    if (SCRIPT_PREFIXES.includes(head)) return { kind: "script", source: rest };
    return { kind: "command", name: head, argument: rest };
  }

  function truncateResult(text) {
    const string = String(text);
    return string.length <= RESULT_LIMIT ? string : `${string.slice(0, RESULT_LIMIT)}… (${string.length} chars)`;
  }

  function formatResult(value) {
    if (value === undefined) return "undefined";
    if (value === null) return "null";
    if (typeof value === "string") return truncateResult(value);
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    try {
      return truncateResult(JSON.stringify(value) ?? String(value));
    } catch (error) {
      void error;
      const name = value?.constructor?.name;
      return truncateResult(name ? `[${name}]` : String(value));
    }
  }

  function completeCommand(input, names) {
    const parsed = parseCommandLine(input);
    if (parsed.kind !== "command") return { names: [], common: "" };
    const line = String(input == null ? "" : input).trim();
    const body = line.startsWith(":") ? line.slice(1).trim() : line;
    if (/\s/.test(body)) return { names: [], common: "" };
    const matches = names.filter((name) => name.startsWith(parsed.name)).sort();
    return { names: matches, common: longestCommonPrefix(matches) };
  }

  function longestCommonPrefix(values) {
    if (!values.length) return "";
    let prefix = values[0];
    for (const value of values.slice(1)) {
      let index = 0;
      while (index < prefix.length && index < value.length && prefix[index] === value[index]) index += 1;
      prefix = prefix.slice(0, index);
      if (!prefix) break;
    }
    return prefix;
  }

  function pushHistory(history, line, limit = 50) {
    const value = String(line == null ? "" : line).trim();
    if (!value) return history.slice(0, limit);
    return [value, ...history.filter((entry) => entry !== value)].slice(0, limit);
  }

  function historyStep(history, index, direction) {
    if (!history.length) return { index: -1, line: null };
    const next = index + (direction === "older" ? 1 : -1);
    if (next < 0) return { index: -1, line: "" };
    if (next >= history.length) return { index: history.length - 1, line: history[history.length - 1] };
    return { index: next, line: history[next] };
  }

  let commandLineState = null;
  // Per pane and per process, deliberately not persisted — DESIGN.md 16.5.
  let commandLineHistory = [];
  let promptHost = null;
  // What the open omnibox has to undo when it goes: its suggestion listener and pending request.
  let promptCleanup = null;
  let searchState = null;
  // Requests still waiting for a result, and the backstop that un-hides the bar if one
  // never arrives, and the backstop that closes a bar whose Enter never landed.
  let searchPending = 0;
  let searchRestoreTimer = null;
  // What the engine says about the tab's search, whichever frame's bar it came from: `bar` while
  // a bar is open somewhere in the tab, `lit` while a find session holds its highlights, and
  // the last query. A frame other than the bar's own needs all three, because Chromium's find
  // moves focus to the frame holding the match it activates. With the bar in the top document
  // and the match inside a cross-origin iframe, every key after the first went to the iframe,
  // which knew of no search: measured on a claude.ai artifact, typing stopped reaching the
  // query after one letter, the rest ran as normal-mode commands, and Enter, `n` and `N` did
  // nothing at all.
  let findState = { bar: false, lit: false, query: "" };
  const FIND_PLACEHOLDER = "Find in page";
  let visualState = null;
  let inspectState = null;
  // The element context the user picked in inspect mode, kept so an agent that
  // asks for it later still gets it. Set by the pick, cleared by `Esc` — the keys that act on
  // the pick close inspect mode, and they used to clear it on the way out, so
  // `tweb inspect-element` answered "no element picked" for every pick ever made.
  let lastInspectPayload = null;
  // The live element behind it, so a later request reports where it is NOW.
  let lastInspectElement = null;
  let tabListState = null;
  let historyState = null;
  // The `b` / `B` bookmark list while it is open (showBookmarks).
  let bookmarksState = null;
  let helpHost = null;
  let helpScroller = null;
  let helpRuntimeInfo = null;
  // The `/` filter over the help rows while the panel is open; see `filterHelp`.
  let helpSearch = null;
  let contextMenuReturnFocus = null;
  let selectListState = null;
  let indicatorHost = null;
  let indicatorLabel = null;
  let inputBadge = null;
  let audioBadge = null;
  let audioState = { muted: false, owner: null };
  let transferBadge = null;
  let recordBadge = null;
  let agentBadge = null;
  // The engine caught an exception (main.cjs `noteUncaught`): shown for a few seconds, red, without
  // touching the mode — a dialog used to say this, and silence would hide it.
  let errorBadge = null;
  let engineError = null;
  let engineErrorTimer = null;
  const ENGINE_ERROR_SHOW_MS = 8000;
  // Whether this pane is being recorded (`gr`, `tweb record`). The engine says so on every new
  // document; while it is on, clicks and committed field changes are reported (see recordClick).
  let recordingOn = false;
  // What the recording is for: learned (`gR`), and what an agent asked to be shown (`tweb learn`).
  let recordingLearn = false;
  let recordingGoal = null;
  let transferState = null;
  // Who else is at this pane (agent-presence.cjs), from the tab state.
  let presenceState = null;
  let downloadsState = null;
  let fileChooserState = null;
  let tabBadge = null;
  let tabPopover = null;
  // The page engine of this tab and the switch menu behind it (engine-routing.cjs builds the
  // model). `pinRows` is the pin table the link check below reads: most specific site first.
  let engineBadge = null;
  let enginePopover = null;
  let engineState = null;
  let pinRows = [];
  let tabPopoverPinned = false;
  let tabPopoverTimer = null;
  let indicatorMode = "normal";
  let indicatorDetail = "";
  let tabState = { activeIndex: 0, count: 1, tabs: [{ index: 0, title: "New tab" }] };
  let lastSearch = "";

  const hintAlphabet = "asdfghjklqwertyuiopzxcvbnm";
  const modeLabels = {
    normal: "N",
    insert: "E",
    hint: "H",
    search: "/",
    visual: "V",
    media: "♪",
    inspect: "I",
    tabs: "T",
    history: "≡",
    bookmarks: "★",
    downloads: "⇣",
    chooser: "⇡",
    omnibox: "O",
    help: "?",
  };

  function send(action, value) {
    ipcRenderer.send("tweb-shortcut", { action, value });
  }
  // The copy menu's owner, told to the engine. Keys go to the FOCUSED frame, and the menu may be
  // up in another one — the top frame, opened there because `y` was pressed inside an ad iframe
  // (see `copyMenuBelongsHere`). While it is up the engine sends keys to the frame that owns it.
  function noteCopyMenuOwner(open) {
    send("copy-menu-owner", Boolean(open));
  }


  // Overlays are only worth drawing if they reach the terminal promptly; the
  // frame clock alone can hold them back by a whole idle interval.
  function paintNow() {
    send("repaint");
  }

  function isEditable(element) {
    if (!(isElement(element))) return false;
    if (element.isContentEditable) return true;
    if (isTag(element, "textarea") || isTag(element, "select")) return true;
    if (isTag(element, "input")) {
      return !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(element.type);
    }
    return false;
  }

  // A same-origin iframe usually shares its parent's renderer process, and in that case
  // Electron never starts this preload in it: the frame logs `Cannot destructure property
  // 'preloadScripts' of 'binding.startupData' as it is null` and runs bare. It never
  // registers, so the engine hands its keys to the main frame — which saw only the IFRAME
  // element as active, decided nothing editable had focus, and ran `b` and `f` as commands
  // while the user was typing in the frame's input. The main frame can read such a frame,
  // so it follows focus into it. A frame whose own preload did start marks its document,
  // and is left to handle its own keys.
  const watchedChildDocuments = new WeakSet();
  function preloadlessChildDocument(element) {
    if (!isTag(element, "iframe", "frame")) return null;
    let doc = null;
    try {
      doc = element.contentDocument;
    } catch (_) {
      return null;
    }
    if (!doc || doc.documentElement?.dataset.twebPreload) return null;
    // Focus moving between fields inside the frame fires nothing in this document, so the
    // mode indicator listens in the frame's document too. So does the key handler: the real
    // Escape `dismissPageOverlay` asks for lands in the frame, and without it Escape left
    // the caret in the field.
    if (!watchedChildDocuments.has(doc)) {
      watchedChildDocuments.add(doc);
      doc.addEventListener("focusin", handleFocusIn, true);
      doc.addEventListener("focusout", handleFocusOut, true);
      doc.addEventListener("keydown", handleNormalKey, true);
    }
    return doc;
  }

  function activeElement() {
    let active = document.activeElement;
    for (;;) {
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      const inner = preloadlessChildDocument(active)?.activeElement;
      if (!inner || inner === inner.ownerDocument.body) return active;
      active = inner;
    }
  }

  // Whether THIS frame is the one holding the caret, for the editing commands the engine
  // drives directly (`tweb-select-all`, `tweb-caret-motion`). Those go to every frame in the
  // tab, so each has to decide for itself whether the command was meant for it.
  //
  // Not `document.hasFocus()`, which was the test here and is always false in this browser:
  // every page renders into an offscreen window, and an offscreen window never holds OS
  // focus. Measured — an offscreen BrowserWindow with an input focused reports
  // `{hasFocus: false, activeElement: "input"}`. So a subframe returned early every time,
  // while the main frame yields as soon as its activeElement is the iframe. Between the two
  // guards, a caret inside any iframe was reachable by nobody: Cmd-A did nothing at all.
  //
  // The document's own `activeElement` is the right question and needs no OS focus. A frame
  // that is not the one being typed in has `body` (or null) there, not an editable.
  function frameOwnsCaret() {
    // `activeElement` already went into a frame that has no preload of its own, so an
    // IFRAME here is one whose own preload holds the caret.
    if (topFrame && isTag(activeElement(), "iframe", "frame")) return false;
    return isEditable(activeElement()) || Boolean(topFrame);
  }

  function eventIsEditable(event) {
    return event.composedPath().some(isEditable) || isEditable(activeElement());
  }

  function requestImplicitSubmit(element) {
    const form = element?.form || element?.closest?.("form");
    if (isTag(form, "form")) {
      const submitters = [...form.elements].filter((candidate) => {
        if (candidate.disabled) return false;
        if (isTag(candidate, "button")) return candidate.type === "submit";
        return isTag(candidate, "input") && ["submit", "image"].includes(candidate.type);
      });
      const submitter = submitters.find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      if (submitter) form.requestSubmit(submitter);
      else form.requestSubmit();
      return true;
    }
    const container = element?.closest?.('[role="search"],search') || element?.parentElement;
    // The Korean literal is match data, not prose: Korean-language pages label their
    // search button in Korean, so translating it away would lose those matches.
    const submitter = container?.querySelector?.(
      'button[type="submit"]:not(:disabled),input[type="submit"]:not(:disabled),input[type="image"]:not(:disabled),button[aria-label*="Search" i]:not(:disabled),button[aria-label*="검색"]:not(:disabled)'
    );
    if (isElement(submitter)) {
      submitter.click();
      return true;
    }
    return false;
  }

  function singleLineTextarea(element) {
    if (!(isTag(element, "textarea"))) return false;
    const role = (element.getAttribute("role") || "").toLowerCase();
    const enterKeyHint = (element.enterKeyHint || element.getAttribute("enterkeyhint") || "").toLowerCase();
    return element.rows <= 1
      || ["combobox", "searchbox"].includes(role)
      || element.hasAttribute("aria-autocomplete")
      || ["done", "go", "next", "search", "send"].includes(enterKeyHint);
  }

  function previousCharacter(value, position) {
    if (position <= 0) return 0;
    const next = position - 1;
    return next > 0 && /[\uDC00-\uDFFF]/.test(value[next]) && /[\uD800-\uDBFF]/.test(value[next - 1]) ? next - 1 : next;
  }

  function nextCharacter(value, position) {
    if (position >= value.length) return value.length;
    return position + (/[\uD800-\uDBFF]/.test(value[position]) && /[\uDC00-\uDFFF]/.test(value[position + 1]) ? 2 : 1);
  }

  // The editing host the caret is in — `activeElement` when a page focuses the
  // contentEditable itself, otherwise the closest ancestor that is one.
  function contentEditableHost() {
    const active = activeElement();
    if (active?.isContentEditable) return active;
    const node = getSelection()?.anchorNode;
    const element = isElement(node) ? node : node?.parentElement;
    return element?.closest?.("[contenteditable]") || null;
  }

  // How many lines a page is worth in this field. Its own height, not the window's — the
  // key is moving a caret inside the box, and a textarea is routinely much shorter than
  // the viewport. Nine tenths, matching the page keys' own overlap on a scrolled page.
  function textControlPageLines(element) {
    const computed = getComputedStyle(element);
    const lineHeight = parseFloat(computed.lineHeight) || (parseFloat(computed.fontSize) || 13) * 1.25;
    return Math.max(1, Math.floor(element.clientHeight * 0.9 / lineHeight));
  }

  function textControlDestination(element, key, position) {
    const value = element.value;
    // Cmd-Up/Down go to the ends of the field, not of a line — the one motion the
    // per-line arrows below cannot express.
    if (key === "DocumentStart") return 0;
    if (key === "DocumentEnd") return value.length;
    if (key === "ArrowLeft") return previousCharacter(value, position);
    if (key === "ArrowRight") return nextCharacter(value, position);
    if (key === "Home") {
      return isTag(element, "textarea") ? value.lastIndexOf("\n", position - 1) + 1 : 0;
    }
    if (key === "End") {
      if (!(isTag(element, "textarea"))) return value.length;
      const end = value.indexOf("\n", position);
      return end < 0 ? value.length : end;
    }
    if (key === "PageUp" || key === "PageDown") {
      // A page of the field, not of the document. Single-line inputs have no page to move
      // through, so they answer with the ends — which is what a browser does there too.
      if (!(isTag(element, "textarea"))) return key === "PageUp" ? 0 : value.length;
      let destination = position;
      for (let line = 0; line < textControlPageLines(element); line += 1) {
        const next = textControlDestination(element, key === "PageUp" ? "ArrowUp" : "ArrowDown", destination);
        if (next === destination) break;
        destination = next;
      }
      return destination;
    }
    if (key === "ArrowUp" || key === "ArrowDown") {
      if (!(isTag(element, "textarea"))) return key === "ArrowUp" ? 0 : value.length;
      const lineStart = value.lastIndexOf("\n", position - 1) + 1;
      const column = position - lineStart;
      if (key === "ArrowUp") {
        if (lineStart === 0) return 0;
        const previousEnd = lineStart - 1;
        const previousStart = value.lastIndexOf("\n", Math.max(0, previousEnd - 1)) + 1;
        return Math.min(previousStart + column, previousEnd);
      }
      const lineEnd = value.indexOf("\n", position);
      if (lineEnd < 0) return value.length;
      const nextEnd = value.indexOf("\n", lineEnd + 1);
      return Math.min(lineEnd + 1 + column, nextEnd < 0 ? value.length : nextEnd);
    }
    return position;
  }

  function moveTextControlCaret(element, key, extend) {
    if (!(isTag(element, "input") || isTag(element, "textarea"))
      || element.selectionStart === null || element.selectionEnd === null) return false;
    const start = element.selectionStart;
    const end = element.selectionEnd;
    if (!extend) {
      const position = key === "ArrowLeft" && start !== end ? start
        : key === "ArrowRight" && start !== end ? end
        : textControlDestination(element, key, end);
      element.setSelectionRange(position, position);
      return true;
    }
    const backward = element.selectionDirection === "backward";
    const anchor = backward ? end : start;
    const focus = backward ? start : end;
    const destination = textControlDestination(element, key, focus);
    element.setSelectionRange(
      Math.min(anchor, destination),
      Math.max(anchor, destination),
      destination < anchor ? "backward" : "forward",
    );
    return true;
  }

  function moveContentEditableCaret(key, extend, doc = document) {
    const selection = (doc.defaultView || window).getSelection();
    if (!selection || typeof selection.modify !== "function") return false;
    const motion = {
      ArrowLeft: ["backward", "character"], ArrowRight: ["forward", "character"],
      ArrowUp: ["backward", "line"], ArrowDown: ["forward", "line"],
      Home: ["backward", "lineboundary"], End: ["forward", "lineboundary"],
      DocumentStart: ["backward", "documentboundary"],
      DocumentEnd: ["forward", "documentboundary"],
      PageUp: ["backward", "line"], PageDown: ["forward", "line"],
    }[key];
    if (!motion) return false;
    // `selection.modify` has no page granularity, so a page is a run of line steps — the
    // same count the text-control path uses, taken from the editing host's own height.
    const steps = key === "PageUp" || key === "PageDown"
      ? textControlPageLines(contentEditableHost() || document.documentElement)
      : 1;
    for (let step = 0; step < steps; step += 1) {
      selection.modify(extend ? "extend" : "move", motion[0], motion[1]);
    }
    return true;
  }

  function performKeyDefault(active, payload, editable) {
    // The field can be in a same-origin frame this document types into for it, and
    // `execCommand` acts on its own document's focus.
    const doc = active?.ownerDocument || document;
    const key = { Up: "ArrowUp", Down: "ArrowDown", Left: "ArrowLeft", Right: "ArrowRight" }[payload.key] || payload.key;
    if (key === "Enter") {
      if (isTag(active, "textarea")) {
        if (!payload.shiftKey && singleLineTextarea(active) && requestImplicitSubmit(active)) return;
        doc.execCommand("insertText", false, "\n");
        return;
      }
      if (active?.isContentEditable) {
        doc.execCommand("insertLineBreak", false, null);
        return;
      }
      if (isTag(active, "button")
        || isTag(active, "input") && ["button", "submit", "image", "reset"].includes(active.type)) {
        active.click();
        return;
      }
      if (isTag(active, "input")) requestImplicitSubmit(active);
      return;
    }
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(key)) {
      if (moveTextControlCaret(active, key, Boolean(payload.shiftKey))) return;
      if (active?.isContentEditable && moveContentEditableCaret(key, Boolean(payload.shiftKey), doc)) return;
      // Through the picked surface, the way `gg`/`G` and `j`/`k` already go. These four
      // called the window directly, so picking an inner pane with `s` moved the page
      // behind it instead — the one thing picking a surface exists to prevent.
      //
      // On a panned surface Home/End now do nothing, because `scrollSurfaceTo` refuses a
      // pan target: there is no "top" of a drag-panned canvas to go to. That matches
      // `gg`/`G`, which have always behaved this way.
      if (!editable && key === "Home") scrollSurfaceTo(0);
      else if (!editable && key === "End") scrollSurfaceTo(scrollSurfaceEnd());
      else if (!editable && key === "ArrowUp") scrollSurfaceBy(0, -40);
      else if (!editable && key === "ArrowDown") scrollSurfaceBy(0, 40);
      // Left/Right were missing, so a page wider than the pane (Multicampus pins its login to a
      // 1300px fixed layout) could be panned with h/l but not with the arrows.
      else if (!editable && key === "ArrowLeft") scrollSurfaceBy(-40, 0);
      else if (!editable && key === "ArrowRight") scrollSurfaceBy(40, 0);
      return;
    }
    if (key === "PageUp" || key === "PageDown") {
      // A focused field gets the caret motion, exactly as the arrows above do. These two
      // skipped that step and scrolled the page from inside a textarea, which is not what
      // any other editor does with them. A single-line input has no page of its own, so
      // `textControlDestination` answers with the ends there.
      if (moveTextControlCaret(active, key, Boolean(payload.shiftKey))) return;
      if (active?.isContentEditable && moveContentEditableCaret(key, Boolean(payload.shiftKey), doc)) return;
      // A page, not a line. 90px is the line step `j`/`k` use, which made these two keys
      // do the same thing as the ones right next to them. Measured against the scroll
      // surface like `d`/`u`, so an inner pane pages by its own height rather than the
      // window's. Nine tenths rather than the whole thing: browsers leave a few lines of
      // the previous screen behind so the reader can pick the thread back up.
      scrollSurfacePage(key === "PageUp" ? -0.9 : 0.9);
      return;
    }
    if (editable && typeof payload.text === "string" && payload.text) {
      doc.execCommand("insertText", false, payload.text);
    } else if (editable && key === "Backspace") {
      doc.execCommand("delete", false, null);
    }
  }

  function hideTabPopover() {
    clearTimeout(tabPopoverTimer);
    tabPopoverTimer = null;
    tabPopoverPinned = false;
    if (tabPopover) tabPopover.style.display = "none";
    if (tabBadge) tabBadge.setAttribute("aria-expanded", "false");
    if (document.documentElement) document.documentElement.dataset.twebTabPopover = "closed";
    paintNow();
  }

  function scheduleTabPopoverHide() {
    clearTimeout(tabPopoverTimer);
    if (!tabPopoverPinned) tabPopoverTimer = setTimeout(hideTabPopover, 180);
  }

  function showTabPopover(pinned = false) {
    if (!topFrame) return;
    ensureIndicator();
    if (enginePopover) enginePopover.style.display = "none";
    clearTimeout(tabPopoverTimer);
    tabPopoverTimer = null;
    tabPopoverPinned = pinned;
    tabPopover.replaceChildren();
    for (const tab of tabState.tabs) {
      const button = document.createElement("button");
      button.type = "button";
      button.style.cssText = [
        "display:flex", "width:100%", "gap:7px", "align-items:center", "padding:5px 7px",
        "border:0", "border-radius:4px", "background:transparent", "color:#e8eaed",
        "font:12px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace", "text-align:left",
        "cursor:pointer", "white-space:nowrap",
      ].join(";");
      if (tab.index === tabState.activeIndex) button.style.background = "#8ab4f82b";
      const number = document.createElement("span");
      number.textContent = `${tab.index + 1}`;
      number.style.cssText = "flex:0 0 18px;color:#8ab4f8;text-align:right";
      const title = document.createElement("span");
      title.textContent = tab.title || "New tab";
      title.style.cssText = "min-width:0;overflow:hidden;text-overflow:ellipsis";
      title.style.flex = "1 1 auto";
      const engine = document.createElement("span");
      engine.textContent = tab.engine || "";
      engine.title = tab.engine ? `Page engine: ${tab.engine}` : "";
      engine.style.cssText = "flex:0 0 auto;color:#9aa0a6;font-size:10px";
      // A close control per row. A span rather than a nested <button>: a button inside a button
      // is invalid markup and Chromium hoists it out, which would put the control outside the
      // row it belongs to. Hidden until the row is hovered, like a browser tab's close button,
      // so the list still reads as a list of titles.
      const close = document.createElement("span");
      close.textContent = "×";
      close.setAttribute("role", "button");
      close.setAttribute("aria-label", `Close ${tab.title || "tab"}`);
      close.style.cssText = [
        "flex:0 0 auto", "margin-left:6px", "padding:0 5px", "border-radius:3px",
        "color:#9aa0a6", "font:14px/16px system-ui,-apple-system,sans-serif", "visibility:hidden",
      ].join(";");
      close.onmouseenter = () => { close.style.background = "#ffffff24"; close.style.color = "#e8eaed"; };
      close.onmouseleave = () => { close.style.background = "transparent"; close.style.color = "#9aa0a6"; };
      close.onclick = (event) => {
        // The row's own click would activate the tab being closed.
        event.preventDefault();
        event.stopPropagation();
        // Stays open on purpose, so several tabs can be closed in a row; the engine's next tab
        // state redraws it (see `updateTabState`).
        tabPopoverPinned = true;
        send("close-tab-from-badge", tab.index);
      };
      button.append(number, title, engine, close);
      button.onmouseenter = () => { button.style.background = "#ffffff18"; close.style.visibility = "visible"; };
      button.onmouseleave = () => {
        button.style.background = tab.index === tabState.activeIndex ? "#8ab4f82b" : "transparent";
        close.style.visibility = "hidden";
      };
      button.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        hideTabPopover();
        if (tab.index !== tabState.activeIndex) send("activate-tab", tab.index);
      };
      tabPopover.append(button);
    }
    tabPopover.style.display = "block";
    tabBadge.setAttribute("aria-expanded", "true");
    if (document.documentElement) document.documentElement.dataset.twebTabPopover = "open";
    paintNow();
  }

  function ensureIndicator() {
    if (!topFrame || !document.documentElement || indicatorHost?.isConnected) return;
    const host = document.createElement("div");
    host.id = "__tweb_mode__";
    // Out of the accessibility tree, as `tweb snapshot` already leaves out every `__tweb_` host:
    // an agent reading the page through agent-browser (`tweb action -- snapshot`) saw the engine
    // badge and the tab counter as two of the page's buttons.
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = "position:fixed;right:5px;bottom:5px;z-index:2147483647;display:flex;gap:4px;align-items:flex-end;pointer-events:none";
    const shadow = host.attachShadow({ mode: "closed" });
    const label = document.createElement("div");
    label.style.cssText = [
      "box-sizing:border-box", "min-width:18px", "height:18px", "padding:1px 5px",
      "border:1px solid #ffffff42", "border-radius:4px", "background:#111c", "color:#fff",
      "box-shadow:0 1px 4px #0007", "font:700 11px/14px ui-monospace,SFMono-Regular,Menlo,monospace",
      "text-align:center", "white-space:nowrap", "backdrop-filter:blur(3px)",
    ].join(";");
    const badge = document.createElement("button");
    badge.type = "button";
    badge.setAttribute("aria-haspopup", "menu");
    badge.setAttribute("aria-expanded", "false");
    badge.style.cssText = [
      "box-sizing:border-box", "height:18px", "padding:1px 6px", "border:1px solid #8ab4f866",
      "border-radius:4px", "background:#111d", "color:#8ab4f8", "box-shadow:0 1px 4px #0007",
      "font:700 11px/14px ui-monospace,SFMono-Regular,Menlo,monospace", "cursor:pointer",
      "white-space:nowrap", "pointer-events:auto", "backdrop-filter:blur(3px)",
    ].join(";");
    // The input badge is muted on purpose: it reports a setting, not what the pane is
    // doing, so it should read as an aside next to the mode rather than compete with it.
    const input = document.createElement("span");
    input.style.cssText = [
      "box-sizing:border-box", "display:none", "height:18px", "padding:1px 6px",
      "border:1px solid #9aa0a666", "border-radius:4px", "background:#111d", "color:#9aa0a6",
      "box-shadow:0 1px 4px #0007", "font:700 11px/14px ui-monospace,SFMono-Regular,Menlo,monospace",
      "white-space:nowrap", "backdrop-filter:blur(3px)",
    ].join(";");
    // Only ever shown when another pane took the speakers. An indicator that is always
    // lit says nothing, and "this pane has audio" is already answered by hearing it.
    const audio = document.createElement("span");
    audio.style.cssText = [
      "box-sizing:border-box", "display:none", "height:18px", "padding:1px 6px",
      "border:1px solid #fdd66366", "border-radius:4px", "background:#111d", "color:#fdd663",
      "box-shadow:0 1px 4px #0007", "font:700 11px/14px ui-monospace,SFMono-Regular,Menlo,monospace",
      "white-space:nowrap", "backdrop-filter:blur(3px)",
    ].join(";");
    // A transfer badge is the terminal's download shelf. It only appears while there is
    // something to say — a running transfer, or one that just finished — because the
    // point of the badge is that the user is TOLD, and a permanent one is furniture.
    const transfer = document.createElement("span");
    transfer.style.cssText = [
      "box-sizing:border-box", "display:none", "max-width:min(46ch,60vw)", "height:18px",
      "padding:1px 6px", "border:1px solid #81c99566", "border-radius:4px", "background:#111d",
      "color:#81c995", "box-shadow:0 1px 4px #0007", "overflow:hidden", "text-overflow:ellipsis",
      "font:700 11px/14px ui-monospace,SFMono-Regular,Menlo,monospace",
      "white-space:nowrap", "backdrop-filter:blur(3px)",
    ].join(";");
    const popover = document.createElement("div");
    popover.setAttribute("role", "menu");
    popover.style.cssText = [
      "display:none", "position:absolute", "right:0", "bottom:22px", "width:min(300px,calc(100vw - 10px))",
      "max-height:min(50vh,320px)", "overflow:auto", "box-sizing:border-box", "padding:5px",
      "border:1px solid #5f6368", "border-radius:6px", "background:#202124f5", "color:#e8eaed",
      "box-shadow:0 6px 22px #000a", "pointer-events:auto", "backdrop-filter:blur(5px)",
    ].join(";");
    badge.onmouseenter = () => showTabPopover(false);
    badge.onmouseleave = scheduleTabPopoverHide;
    badge.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (tabPopover.style.display !== "none" && tabPopoverPinned) hideTabPopover();
      else showTabPopover(true);
    };
    popover.onmouseenter = () => clearTimeout(tabPopoverTimer);
    popover.onmouseleave = scheduleTabPopoverHide;
    // Shown for the whole recording, so nobody types into a page without knowing it is logged.
    const record = document.createElement("span");
    record.style.cssText = [
      "box-sizing:border-box", "display:none", "max-width:min(48ch,60vw)", "height:18px", "padding:1px 6px",
      "border:1px solid #f28b8266", "border-radius:4px", "background:#111d", "color:#f28b82",
      "box-shadow:0 1px 4px #0007", "font:700 11px/14px ui-monospace,SFMono-Regular,Menlo,monospace",
      "overflow:hidden", "text-overflow:ellipsis", "white-space:nowrap", "backdrop-filter:blur(3px)",
    ].join(";");
    // An agent at the page. Linked and idle it is a quiet aside; while an agent drives it turns
    // solid, so a person about to type sees that someone else has the page. Static on purpose:
    // every pixel that changes is a frame sent to the terminal (see the loading bar).
    const agent = document.createElement("span");
    agent.style.cssText = [
      "box-sizing:border-box", "display:none", "max-width:min(30ch,40vw)", "height:18px",
      "padding:1px 6px", "border:1px solid #d9775766", "border-radius:4px", "background:#111d",
      "color:#d97757", "box-shadow:0 1px 4px #0007", "overflow:hidden", "text-overflow:ellipsis",
      "font:700 11px/14px ui-monospace,SFMono-Regular,Menlo,monospace",
      "white-space:nowrap", "backdrop-filter:blur(3px)",
    ].join(";");
    record.textContent = "● REC";
    record.title = "Recording for the agent — gr stops and sends the timeline";
    // The page engine. Quiet grey on the pane's own engine with nothing pinned; coloured when the
    // tab is on another engine, green on the engine its site is pinned to, amber when the site is
    // pinned to an engine the tab is not on. A click opens the switch menu.
    const engine = document.createElement("button");
    engine.type = "button";
    engine.setAttribute("aria-haspopup", "menu");
    engine.setAttribute("aria-expanded", "false");
    engine.style.cssText = [
      "box-sizing:border-box", "display:none", "height:18px", "padding:1px 6px",
      "border:1px solid #9aa0a666", "border-radius:4px", "background:#111d", "color:#9aa0a6",
      "box-shadow:0 1px 4px #0007", "font:700 11px/14px ui-monospace,SFMono-Regular,Menlo,monospace",
      "cursor:pointer", "white-space:nowrap", "pointer-events:auto", "backdrop-filter:blur(3px)",
    ].join(";");
    engine.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (enginePopover.style.display !== "none") hideEnginePopover();
      else showEnginePopover();
    };
    const engineMenu = document.createElement("div");
    engineMenu.setAttribute("role", "menu");
    engineMenu.style.cssText = popover.style.cssText;
    const error = document.createElement("span");
    error.style.cssText = [
      "box-sizing:border-box", "display:none", "max-width:min(40ch,50vw)", "height:18px",
      "padding:1px 6px", "border:1px solid #f28b8299", "border-radius:4px", "background:#3c1f1fdd",
      "color:#f28b82", "box-shadow:0 1px 4px #0007", "overflow:hidden", "text-overflow:ellipsis",
      "font:700 11px/14px ui-monospace,SFMono-Regular,Menlo,monospace",
      "white-space:nowrap", "backdrop-filter:blur(3px)",
    ].join(";");
    shadow.append(agent, label, input, audio, record, transfer, error, engine, badge, popover, engineMenu);
    document.documentElement.append(host);
    indicatorHost = host;
    indicatorLabel = label;
    inputBadge = input;
    audioBadge = audio;
    recordBadge = record;
    agentBadge = agent;
    transferBadge = transfer;
    errorBadge = error;
    tabBadge = badge;
    tabPopover = popover;
    engineBadge = engine;
    enginePopover = engineMenu;
  }

  const ENGINE_TONES = {
    plain: "#9aa0a6", other: "#8ab4f8", pinned: "#81c995", mismatch: "#fdd663",
  };

  function renderEngineBadge() {
    if (!engineBadge) return;
    if (!engineState) {
      engineBadge.style.display = "none";
      return;
    }
    const { engine, emphasis, pin } = engineState;
    const tone = ENGINE_TONES[emphasis] || ENGINE_TONES.plain;
    engineBadge.style.display = "";
    engineBadge.style.color = tone;
    engineBadge.style.borderColor = `${tone}66`;
    engineBadge.textContent = emphasis === "mismatch" ? `${engine} → ${pin.engine}?` : engine;
    engineBadge.title = emphasis === "mismatch"
      ? `${pin.site} is pinned to ${pin.label}, but this tab is on ${engineState.label} · click to switch`
      : emphasis === "pinned"
        ? `On ${engineState.label}, as pinned for ${pin.site} · click to switch`
        : `Page engine: ${engineState.label} · click to switch`;
  }

  function hideEnginePopover() {
    if (enginePopover) enginePopover.style.display = "none";
    if (engineBadge) engineBadge.setAttribute("aria-expanded", "false");
    paintNow();
  }

  // One row per engine: the current one marked, the pinned one named, the ones that cannot run
  // here greyed out with the reason. Choosing one reloads this tab's page on it, in place.
  function showEnginePopover() {
    if (!topFrame || !engineState) return;
    ensureIndicator();
    hideTabPopover();
    enginePopover.replaceChildren();
    const note = document.createElement("div");
    note.textContent = "Switching reloads the page there; cookies do not move.";
    note.style.cssText = "padding:3px 7px 6px;color:#9aa0a6;font:11px/1.35 system-ui,-apple-system,sans-serif";
    enginePopover.append(note);
    for (const choice of engineState.choices || []) {
      const row = document.createElement("button");
      row.type = "button";
      row.disabled = !choice.ok || choice.current;
      row.style.cssText = [
        "display:flex", "width:100%", "gap:7px", "align-items:center", "padding:5px 7px",
        "border:0", "border-radius:4px", "background:transparent", "color:#e8eaed",
        "font:12px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace", "text-align:left",
        "white-space:nowrap", choice.ok && !choice.current ? "cursor:pointer" : "cursor:default",
      ].join(";");
      if (choice.current) row.style.background = "#8ab4f82b";
      if (!choice.ok) row.style.color = "#5f6368";
      const name = document.createElement("span");
      name.textContent = `${choice.current ? "●" : " "} ${choice.label}`;
      name.style.cssText = "flex:1 1 auto";
      const detail = document.createElement("span");
      detail.textContent = !choice.ok ? choice.reason || "unavailable"
        : choice.pinned ? `pinned · ${engineState.pin.site}` : choice.current ? "current" : "";
      detail.style.cssText = `flex:0 1 auto;overflow:hidden;text-overflow:ellipsis;color:${choice.pinned && choice.ok ? "#81c995" : "#9aa0a6"}`;
      row.append(name, detail);
      if (choice.ok && !choice.current) {
        row.onmouseenter = () => { row.style.background = "#ffffff18"; };
        row.onmouseleave = () => { row.style.background = "transparent"; };
        row.onclick = (event) => {
          event.preventDefault();
          event.stopPropagation();
          hideEnginePopover();
          send("switch-engine", choice.engine);
        };
      }
      enginePopover.append(row);
    }
    enginePopover.style.display = "block";
    engineBadge.setAttribute("aria-expanded", "true");
    paintNow();
  }

  // The engine a URL is pinned to, from the table the engine sent (first covering row wins; the
  // table is ordered so that is the most specific one). null for unpinned and non-web URLs.
  function pinnedEngineFor(url) {
    let host = "";
    try {
      const parsed = new URL(url, location.href);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      host = parsed.hostname.replace(/\.$/, "").toLowerCase();
    } catch (_) {
      return null;
    }
    const row = pinRows.find(({ site }) => host === site || host.endsWith(`.${site}`));
    return row ? row.engine : null;
  }

  // A link the user follows to a site pinned to another engine, or off a pinned site to an
  // unpinned one from a tab the pin moved, is held back and handed to the engine, which reopens
  // the tab there (main.cjs `followPin`). Top frame only, and only a link
  // that replaces the page (no target, or _self/_top/_parent): tab state, and with it the pins,
  // goes to the main frame alone. A link in a frame aimed at _top is not caught; it navigates as
  // before and the badge shows the mismatch. A modified click opens a new tab, which the engine
  // routes on its own, and a click the page already handled (an SPA router) is the page's.
  // Registered on the window in the bubble phase, so the page's own handlers have run by then.
  function holdPinnedLink(event) {
    if (!topFrame || event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.composedPath().find((node) => (node?.tagName === "A" || node?.tagName === "AREA") && node.href);
    if (!anchor || anchor.hasAttribute("download")) return;
    const target = String(anchor.getAttribute("target") || "").toLowerCase();
    if (!["", "_self", "_top", "_parent"].includes(target)) return;
    const href = anchor.href;
    const here = new URL(location.href);
    const there = new URL(href, location.href);
    // A fragment on this page is not a navigation.
    if (there.origin === here.origin && there.pathname === here.pathname && there.search === here.search) return;
    const pinned = pinnedEngineFor(href);
    const current = engineState?.engine;
    if (!current || pinned === current) return;
    // An unpinned page from a tab a pin carried off the pane's engine goes back there
    // (engine-routing.cjs `routeNavigation`); one moved by hand ("other") follows links in place.
    if (!pinned && !(engineState.emphasis === "pinned" && engineState.paneEngine !== current)) return;
    event.preventDefault();
    send("pinned-link", there.href);
  }

  // A two-pixel bar across the top of the pane while a page loads.
  //
  // It grows in steps rather than animating, and the reason is not taste: in this browser a
  // pixel change is a frame to the terminal, and a continuously animating bar would push whole
  // frames for the length of every load — the cost the playback budget exists to bound. It
  // would also read as video to `settleFrameRate`, which decides a page is playing by counting
  // paints, and hold the pane at its playback rate while nothing plays.
  //
  // So the engine sends a value on lifecycle events only, and waits 250ms before the first
  // one, so a page that loads quickly never draws anything at all. Two or three paints for a
  // whole load, against a bar a person can still read as progress.
  //
  // DO NOT add a transition here. It would restore exactly the cost this shape avoids.
  let loadingHost = null;
  let loadingBar = null;

  function ensureLoadingBar() {
    if (!topFrame || !document.documentElement || loadingHost?.isConnected) return;
    const host = document.createElement("div");
    host.id = "__tweb_loading__";
    host.style.cssText = "position:fixed;left:0;top:0;right:0;height:2px;"
      + "z-index:2147483646;pointer-events:none";
    const shadow = host.attachShadow({ mode: "closed" });
    const bar = document.createElement("div");
    // The same blue the tab badge uses, so the pane's own chrome stays one palette.
    bar.style.cssText = "height:2px;width:0;background:#8ab4f8;box-shadow:0 0 4px #8ab4f899";
    shadow.append(bar);
    document.documentElement.append(host);
    loadingHost = host;
    loadingBar = bar;
  }

  function removeLoadingBar() {
    loadingHost?.remove();
    loadingHost = null;
    loadingBar = null;
  }

  function updateLoadingBar(state) {
    if (!topFrame) return;
    if (!state) {
      if (!loadingHost) return;
      removeLoadingBar();
      paintNow();
      return;
    }
    ensureLoadingBar();
    if (!loadingBar) return;
    loadingBar.style.width = `${Math.round(Math.max(0, Math.min(1, state.progress)) * 100)}%`;
    // The frame clock may be at its idle rate, and an indicator that appears a quarter second
    // after the page started loading is worse than none.
    paintNow();
  }

  ipcRenderer.on("tweb-loading", (_event, state) => updateLoadingBar(state));

  // What the input badge says, or "" for nothing to say.
  //
  // Two independent toggles: whether TWeb's shortcuts are on (Ctrl-/), and whether Cmd
  // combinations reach the page (Ctrl-;). Both are the default, so the badge only appears
  // when one is not — an indicator that is always lit says nothing. With both off, one
  // badge covers them: the pane is then simply out of the way, and two badges saying so
  // is noise.
  //
  // Neither belongs in the mode label. The mode is what the keyboard does on the page,
  // and folding these in meant a focused input showed the toggle state instead of `E`.
  //
  // `bypassEnabled` is edit mode (Ctrl-;): every key, Escape and Ctrl-C included, goes to the page
  // as a real key while this pane has focus. It is the one state that changes what most keys do,
  // so it gets the loudest badge.
  function inputBadgeState() {
    if (bypassEnabled) {
      return { text: "EDIT", title: "Edit mode — every key goes to the page while this pane has focus (Ctrl-; to leave)" };
    }
    if (!vimiumEnabled) {
      return { text: "web", title: "TWeb shortcuts off (Ctrl-/ to turn them back on)" };
    }
    return { text: "", title: "" };
  }

  function renderIndicator() {
    if (!topFrame) return;
    ensureIndicator();
    const short = modeLabels[indicatorMode] || indicatorMode.slice(0, 1).toUpperCase();
    indicatorLabel.textContent = indicatorDetail ? `${short} ${indicatorDetail}` : short;
    indicatorLabel.title = `TWeb ${indicatorMode}${indicatorDetail ? ` — ${indicatorDetail}` : ""}`;
    indicatorLabel.style.color = indicatorMode === "normal" ? "#8ab4f8"
      : indicatorMode === "insert" ? "#81c995"
      : "#fdd663";
    const input = inputBadgeState();
    inputBadge.textContent = input.text;
    // Edit mode changes what Escape and Ctrl-C do, so it must be impossible to miss.
    inputBadge.style.background = input.text === "EDIT" ? "#f28b82" : "";
    inputBadge.style.color = input.text === "EDIT" ? "#202124" : "";
    inputBadge.style.fontWeight = input.text === "EDIT" ? "700" : "";
    inputBadge.title = input.title;
    inputBadge.style.display = input.text ? "" : "none";
    // The owner's pane id is what makes the badge actionable: it says where the sound is
    // coming from, so the user knows which pane to go to instead of guessing.
    audioBadge.textContent = audioState.muted ? `🔇 ${audioState.owner || "other pane"}` : "";
    audioBadge.title = audioState.muted
      ? `Audio muted — ${audioState.owner || "another pane"} owns it · press ga to take it back`
      : "";
    audioBadge.style.display = audioState.muted ? "" : "none";
    // An agent's request stays on screen for the whole recording: the user may come back to the
    // pane long after the flash, and has to know what is being asked and how to answer it.
    recordBadge.textContent = recordingGoal ? `● SHOW ME: ${recordingGoal}` : recordingLearn ? "● LEARN" : "● REC";
    recordBadge.title = recordingGoal
      ? `The agent asked you to show it: ${recordingGoal}. Do it in this page, then gR to hand it over (:decline to refuse).`
      : recordingLearn
        ? "Recording a flow for the agent to learn — gR stops and asks for the playbook"
        : "Recording for the agent — gr stops and sends the timeline";
    recordBadge.style.display = recordingOn ? "" : "none";
    errorBadge.textContent = engineError
      ? `⚠ engine error${engineError.count > 1 ? ` ×${engineError.count}` : ""}: ${engineError.message}`
      : "";
    errorBadge.title = engineError
      ? `tweb's engine caught an exception and kept going (${engineError.total} so far) · tweb status shows them`
      : "";
    errorBadge.style.display = engineError ? "" : "none";
    renderAgentBadge();
    // The absolute path is what a terminal has instead of "Show in folder", and it is
    // strictly more useful: a path can be fed to the user's own tools, a Finder window
    // cannot. It goes in the tooltip rather than the badge because a full path would push
    // the badge across the pane, and `gd` shows it in full.
    transferBadge.textContent = transferState ? transferState.text : "";
    transferBadge.title = transferState
      ? `${transferState.path || transferState.text}${transferState.state === "progressing" ? " · Ctrl-D cancels · gd lists downloads" : " · gd lists downloads"}`
      : "";
    transferBadge.style.color = transferState?.tone === "failed" ? "#f28b82"
      : transferState?.tone === "pending" ? "#8ab4f8"
      : "#81c995";
    transferBadge.style.borderColor = transferState?.tone === "failed" ? "#f28b8266"
      : transferState?.tone === "pending" ? "#8ab4f866"
      : "#81c99566";
    transferBadge.style.display = transferState ? "" : "none";
    const active = Math.min(tabState.count, Math.max(1, tabState.activeIndex + 1));
    tabBadge.textContent = `${active}/${tabState.count}`;
    tabBadge.title = `Tab ${active}/${tabState.count} in this pane · hover/click for the list`;
    if (tabPopover.style.display !== "none") showTabPopover(tabPopoverPinned);
    renderEngineBadge();
    if (enginePopover.style.display !== "none") showEnginePopover();
  }

  function renderAgentBadge() {
    const driving = presenceState?.driving;
    const reading = presenceState?.reading;
    const link = presenceState?.link;
    agentBadge.textContent = driving ? `◐ AGENT ${driving.method}`
      : reading ? `◔ AGENT ${reading.method}`
      : link ? `⇄ ${link.owner}` : "";
    agentBadge.title = driving
      ? `An agent is driving this page (${driving.method})${link ? ` · linked: ${link.owner}` : ""} — input now races it`
      : reading ? `An agent is reading this page (${reading.method})${link ? ` · linked: ${link.owner}` : ""}`
      : link ? `Linked to ${link.owner}: it can see and drive this pane` : "";
    // Filled while driving; otherwise the badge's own dark ground and orange text. Clearing the
    // two left the reading and link badges with no background at all: dark text on the page.
    agentBadge.style.background = driving ? "#d97757" : "#111d";
    agentBadge.style.color = driving ? "#202124" : "#d97757";
    agentBadge.style.display = driving || reading || link ? "" : "none";
    renderAgentFrame(Boolean(driving));
  }

  // The page's edges, in the agent's colour, while an agent drives it. The badge sits in a corner
  // of the status line; this is in view wherever on the page the person is looking. Not a cover:
  // pointer events pass through, so the person can still take the page back.
  let agentFrame = null;
  function renderAgentFrame(on) {
    if (!topFrame) return;
    if (!on) {
      if (agentFrame) {
        agentFrame.remove();
        agentFrame = null;
        paintNow();
      }
      return;
    }
    if (agentFrame?.isConnected) return;
    agentFrame = document.createElement("div");
    agentFrame.id = "__tweb_agent_frame__";
    agentFrame.style.cssText = [
      "position:fixed", "inset:0", "z-index:2147483645", "pointer-events:none",
      "box-sizing:border-box", "border:3px solid #d97757", "box-shadow:inset 0 0 0 1px #0006",
    ].join(";");
    document.documentElement.append(agentFrame);
    paintNow();
  }

  function updateTabState(model) {
    const tabs = Array.isArray(model?.tabs) ? model.tabs.flatMap((tab, index) => {
      if (!tab || !Number.isInteger(tab.index)) return [];
      return [{ index: tab.index, title: String(tab.title || `Tab ${index + 1}`), engine: typeof tab.engine === "string" ? tab.engine : null }];
    }) : [];
    engineState = model?.engine && typeof model.engine.engine === "string" ? model.engine : null;
    presenceState = model?.presence && typeof model.presence === "object" ? model.presence : null;
    pinRows = Array.isArray(model?.pins)
      ? model.pins.filter((row) => typeof row?.site === "string" && typeof row?.engine === "string")
      : [];
    const count = tabs.length || (Number.isInteger(model?.count) && model.count > 0 ? model.count : 1);
    const activeIndex = Number.isInteger(model?.activeIndex) ? model.activeIndex : 0;
    tabState = {
      activeIndex: Math.min(count - 1, Math.max(0, activeIndex)),
      count,
      tabs: tabs.length ? tabs : Array.from({ length: count }, (_, index) => ({ index, title: `Tab ${index + 1}` })),
    };
    const root = document.documentElement;
    if (root) {
      root.dataset.twebTabIndex = String(tabState.activeIndex);
      root.dataset.twebTabCount = String(tabState.count);
    }
    renderIndicator();
    // An open popover lists tabs that may no longer exist — a close from its own × lands here
    // — so it is redrawn from the new state rather than left showing the dead row.
    if (tabPopover && tabPopover.style.display === "block") showTabPopover(tabPopoverPinned);
  }

  // Mirrors "the page should get real key events" to the engine, deduplicated so
  // a mode set on every focus change does not spam IPC.
  //
  // Only the top frame reports. `pageInsertMode` is one flag for the whole tab,
  // so a subframe blurring would otherwise disarm native delivery while the main
  // frame's input still holds focus.
  let engineNativeKeys = false;
  //
  // A subframe reports too, but only for itself and only while it has focus: an editor inside an
  // iframe (a claude.ai artifact) is where native keys matter most — the renderer path reaches
  // the focused frame's preload only on Electron, and on the Chrome engine not at all, so after
  // clicking into such an editor the arrow keys went to the top document and moved nothing. The
  // engine keeps one owner per tab, so a frame turning it off cannot disarm another's.
  function setEngineNativeKeys(enabled) {
    if (enabled === engineNativeKeys) return;
    if (!topFrame && enabled && !document.hasFocus()) return;
    engineNativeKeys = enabled;
    send("insert-mode", enabled);
  }

  let reportedTextMode = null;
  function setMode(mode, detail = "") {
    const root = document.documentElement;
    if (!root) return;
    root.dataset.twebMode = mode;
    root.dataset.twebModeDetail = detail;
    // A focused input needs native keys just as much as an explicit insert mode
    // does. Renderer-built KeyboardEvents always carry keyCode 0 — the
    // constructor cannot set it — and sites that branch on `e.keyCode === 40`
    // rather than `e.key` (search suggestion lists among them) then see nothing,
    // so ArrowDown in a suggestion box did nothing. Mirror the editable state to
    // the engine so those keys arrive natively, with their real key codes.
    setEngineNativeKeys(mode === "insert");
    // Whether typed Hangul is text or commands, and which input source the pane wants (main.cjs
    // `syncInputSource`). Only the top frame's overlays count; a subframe's field is insert-mode.
    if (topFrame && mode !== reportedTextMode) {
      reportedTextMode = mode;
      send("text-mode", mode);
    }
    if (!topFrame) {
      if (document.hasFocus()) send("frame-mode", { mode, detail });
      return;
    }
    indicatorMode = mode;
    indicatorDetail = detail;
    renderIndicator();
  }

  // The value written to dataset.twebInputMode. The two flags combine into a mode.
  function modeIndicator() {
    if (bypassEnabled) return "edit";
    return vimiumEnabled ? "shortcuts" : "web-only";
  }

  function normalMode() {
    // The mode says what the keyboard is doing on the page — normal or editing. Whether
    // TWeb's own shortcuts are on, and whether Cmd goes to the page, are separate facts
    // with their own badge: folding them in here meant a focused input showed `P` instead
    // of `E`, hiding the one thing the mode was there to say.
    if (insertMode) setMode("insert", "Esc");
    else if (isEditable(activeElement())) setMode("insert");
    else if (mediaSurface()) setMode("media", mediaStatus(mediaTarget));
    else if (panSurface()) setMode("normal", "↔ pan · Esc");
    else setMode("normal", scrollSurface() ? "⇅ inner · Esc" : "");
    // Every other caret trigger is an event on the focused field, and a field can leave
    // without firing one: Chrome does not fire blur or focusout when the focused element is
    // removed from the DOM, which is how a search overlay closes. The terminal cursor was
    // then stranded on the vanished field's last position, in normal mode, with nothing to
    // clear it until some unrelated key happened to report again. Measured on Google:
    // Escape left `caret {col:22,row:28}` with `activeElement: body`, and the next `j`
    // cleared it. A mode change is the one moment that always happens, so it reports.
    // `lastCaretReport` is invalidated with a sentinel rather than `""`, because `""` IS the
    // no-caret report: resetting to it would make dedup swallow the very send that clears
    // the cursor. `null` matches no report the function can build.
    lastCaretReport = null;
    reportCaret();
  }

  const koreanLangmap = new Map(Object.entries({
    "ㅂ": "q", "ㅃ": "Q", "ᄇ": "q", "ᄈ": "Q",
    "ㅈ": "w", "ㅉ": "W", "ᄌ": "w", "ᄍ": "W",
    "ㄷ": "e", "ㄸ": "E", "ᄃ": "e", "ᄄ": "E",
    "ㄱ": "r", "ㄲ": "R", "ᄀ": "r", "ᄁ": "R",
    "ㅅ": "t", "ㅆ": "T", "ᄉ": "t", "ᄊ": "T",
    "ㅛ": "y", "ᅭ": "y", "ㅕ": "u", "ᅧ": "u", "ㅑ": "i", "ᅣ": "i",
    "ㅐ": "o", "ㅒ": "O", "ᅢ": "o", "ᅤ": "O",
    "ㅔ": "p", "ㅖ": "P", "ᅦ": "p", "ᅨ": "P",
    "ㅁ": "a", "ᄆ": "a", "ㄴ": "s", "ᄂ": "s", "ㅇ": "d", "ᄋ": "d",
    "ㄹ": "f", "ᄅ": "f", "ㅎ": "g", "ᄒ": "g",
    "ㅗ": "h", "ᅩ": "h", "ㅓ": "j", "ᅥ": "j", "ㅏ": "k", "ᅡ": "k", "ㅣ": "l", "ᅵ": "l",
    "ㅋ": "z", "ᄏ": "z", "ㅌ": "x", "ᄐ": "x", "ㅊ": "c", "ᄎ": "c", "ㅍ": "v", "ᄑ": "v",
    "ㅠ": "b", "ᅲ": "b", "ㅜ": "n", "ᅮ": "n", "ㅡ": "m", "ᅳ": "m",
  }));

  function commandKey(value, shiftKey = false) {
    if (typeof value !== "string") return value;
    const mapped = koreanLangmap.get(value) || koreanLangmap.get(value.normalize("NFD"));
    if (!mapped) return value;
    return shiftKey && mapped.length === 1 ? mapped.toUpperCase() : mapped;
  }

  function physicalKey(event) {
    if (/^Key[A-Z]$/.test(event.code)) {
      const letter = event.code.slice(3).toLowerCase();
      return event.shiftKey ? letter.toUpperCase() : letter;
    }
    // Shifted digits are the US symbols. They used to come back as the bare digit, so `$`, `^`, `#`
    // never reached a handler: visual `$` (end of line) was dead, and Vimium's `^` / `g$` had
    // nothing to bind to.
    if (/^Digit[0-9]$/.test(event.code)) {
      const digit = event.code.slice(5);
      return event.shiftKey ? ")!@#$%^&*("[Number(digit)] : digit;
    }
    const keys = {
      Slash: event.shiftKey ? "?" : "/",
      Semicolon: event.shiftKey ? ":" : ";",
      Quote: event.shiftKey ? "\"" : "'",
      Comma: event.shiftKey ? "<" : ",",
      Period: event.shiftKey ? ">" : ".",
      BracketLeft: event.shiftKey ? "{" : "[",
      BracketRight: event.shiftKey ? "}" : "]",
      Minus: event.shiftKey ? "_" : "-",
      Equal: event.shiftKey ? "+" : "=",
      Backquote: event.shiftKey ? "~" : "`",
      Backslash: event.shiftKey ? "|" : "\\",
      Escape: "Escape",
      Backspace: "Backspace",
      Enter: "Enter",
      Space: " ",
      Tab: "Tab",
    };
    return commandKey(keys[event.code] || event.key, event.shiftKey);
  }

  // Elements inside a frame belong to that frame's realm, so `instanceof` against
  // our own constructors answers false for every one of them — which silently
  // dropped every frame target. Node types and tag names cross realms; constructors
  // do not.
  function isElement(node) {
    return node?.nodeType === Node.ELEMENT_NODE;
  }

  function isTag(node, ...names) {
    return isElement(node) && names.includes(node.localName);
  }

  // Where each same-origin iframe document sits in our viewport. Rects inside a
  // frame are measured against that frame, so everything that leaves a collector
  // has to be shifted by this — otherwise a hint lands at the wrong place, or is
  // discarded as off-screen.
  const frameOffsets = new WeakMap();

  // Where THIS frame's viewport sits inside the top frame's, for a frame that cannot
  // walk up to find out. Null until the parent says, and the top frame is its own origin.
  //
  // Only the parent can answer: the child's box is an element in the PARENT's document,
  // and nothing inside the child can measure it. `event.source` is what makes the answer
  // safe to give — it identifies the asking window across origins, so comparing it
  // against each `iframe.contentWindow` is an identity test rather than a match on a
  // name or a URL that a page could arrange to collide. A frame learns only its own
  // position, which its parent chose for it.
  let resolvedFrameOffset = topFrame ? { x: 0, y: 0 } : null;

  const FRAME_OFFSET_ASK = "tweb:where-am-i";
  const FRAME_OFFSET_TELL = "tweb:you-are-at";

  function requestFrameOffset() {
    if (topFrame) return;
    try { parent.postMessage({ __tweb: FRAME_OFFSET_ASK }, "*"); } catch (_) {}
  }

  function tellFrameOffset(target, box) {
    try {
      target.postMessage({
        __tweb: FRAME_OFFSET_TELL,
        x: resolvedFrameOffset.x + box.left,
        y: resolvedFrameOffset.y + box.top,
      }, "*");
    } catch (_) {}
  }

  // Answer one child, identified by the window that asked rather than by anything it said.
  function answerFrameOffset(source) {
    // A child cannot be placed absolutely until we are. Chase our own answer; the child
    // asks again at its next hint pass, and our broadcast below reaches it either way.
    if (!resolvedFrameOffset) { requestFrameOffset(); return; }
    if (!source) return;
    for (const frame of document.querySelectorAll("iframe,frame")) {
      if (frame.contentWindow !== source) continue;
      tellFrameOffset(source, frame.getBoundingClientRect());
      return;
    }
  }

  // Push to every child at once — used when our own offset changes, which moves all of
  // them, and after a scroll or resize, which is the other way a child's box moves
  // without the child being able to notice.
  function broadcastFrameOffsets() {
    if (!resolvedFrameOffset) return;
    for (const frame of document.querySelectorAll("iframe,frame")) {
      const target = frame.contentWindow;
      if (target) tellFrameOffset(target, frame.getBoundingClientRect());
    }
  }

  addEventListener("message", (event) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.__tweb === FRAME_OFFSET_ASK) {
      answerFrameOffset(event.source);
      return;
    }
    // Only the parent places this frame, so only the parent's answer is taken — a sibling
    // or an opener saying otherwise is ignored.
    if (data.__tweb !== FRAME_OFFSET_TELL || topFrame) return;
    if (event.source !== window.parent) return;
    if (!Number.isFinite(data.x) || !Number.isFinite(data.y)) return;
    const moved = !resolvedFrameOffset || resolvedFrameOffset.x !== data.x || resolvedFrameOffset.y !== data.y;
    resolvedFrameOffset = { x: data.x, y: data.y };
    // Our children were placed against an offset that has just changed.
    if (moved) broadcastFrameOffsets();
  });

  function ownerView(element) {
    return element?.ownerDocument?.defaultView || window;
  }

  function frameOffset(node) {
    const document_ = node?.nodeType === Node.DOCUMENT_NODE ? node : node?.ownerDocument;
    return frameOffsets.get(document_) || { x: 0, y: 0 };
  }

  // An element's boxes. A `display: contents` element has none of its own — its children are laid
  // out in its place — so it is measured as the union of theirs. Without this such an element was
  // never hinted and never in `snapshot`: SAP Concur's expense rows are `display: contents`
  // listitems whose cells sit in the parent grid, and every row reported a 0x0 box.
  function layoutRects(element, style) {
    if (style.display !== "contents") return element.getClientRects();
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
    for (const rect of range.getClientRects()) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      left = Math.min(left, rect.left);
      top = Math.min(top, rect.top);
      right = Math.max(right, rect.right);
      bottom = Math.max(bottom, rect.bottom);
    }
    if (left === Infinity) return [];
    return [{ left, top, right, bottom, width: right - left, height: bottom - top }];
  }

  function visibleRect(element) {
    // Callers reach here from optional chains — `visibleRect(panSurface())?.height` reads
    // as guarded, but `?.` protects the result and not the argument, so a null surface
    // threw out of `getComputedStyle` and took the whole key handler with it.
    if (!isElement(element)) return null;
    const style = ownerView(element).getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return null;
    const offset = frameOffset(element);
    for (const rect of layoutRects(element, style)) {
      if (rect.width < 3 || rect.height < 3) continue;
      const left = rect.left + offset.x;
      const top = rect.top + offset.y;
      const right = rect.right + offset.x;
      const bottom = rect.bottom + offset.y;
      if (right <= 0 || bottom <= 0 || left >= innerWidth || top >= innerHeight) continue;
      return { left, top, right, bottom, width: rect.width, height: rect.height,
               x: left, y: top };
    }
    return null;
  }

  function sameOriginFrameDocument(frame) {
    try {
      const inner = frame.contentDocument;
      return inner?.documentElement ? inner : null;
    } catch (_) {
      // Cross-origin: that frame has its own preload and collects for itself.
      return null;
    }
  }

  // Frames are an implementation detail of the page, not of what the user sees, so
  // a same-origin iframe's document is just another root to collect from. Without
  // this, a page whose content is entirely proxied through an iframe offered
  // nothing to hint, scroll or select unless focus happened to be inside it.
  function collectRoots() {
    const roots = [document];
    for (let index = 0; index < roots.length; index += 1) {
      const root = roots[index];
      const base = frameOffset(root.nodeType === Node.DOCUMENT_NODE ? root : root.host);
      for (const element of root.querySelectorAll("*")) {
        if (element.shadowRoot) roots.push(element.shadowRoot);
        // Tag name, not a constructor check: a frame's own elements come from its
        // realm, where our constructors do not apply.
        if (element.localName !== "iframe" && element.localName !== "frame") continue;
        const inner = sameOriginFrameDocument(element);
        if (!inner || roots.includes(inner)) continue;
        const box = element.getBoundingClientRect();
        if (box.width < 8 || box.height < 8) continue;
        frameOffsets.set(inner, { x: base.x + box.left, y: base.y + box.top });
        roots.push(inner);
      }
    }
    return roots;
  }

  // A real control: it carries the role itself, rather than a handler bolted onto a
  // layout box. `targetRank` uses the split to pick the control out of the wrapper
  // chain that shares its corner.
  const controlSelector = [
    "a[href]", "button", "input:not([type=hidden])", "textarea", "select", "summary", "label[for]",
    "[contenteditable=true]",
    "[role=button]", "[role=link]", "[role=menuitem]", "[role=menuitemcheckbox]", "[role=menuitemradio]",
    "[role=option]", "[role=tab]", "[role=checkbox]", "[role=radio]", "[role=switch]", "[role=treeitem]",
  ].join(",");

  const handlerSelector = [
    "[onclick]", "[jsaction]:not([jsaction=''])", "[aria-haspopup]", "[aria-controls]",
    "[tabindex]:not([tabindex='-1'])",
    // A selectable row: no cursor and no handler of its own (the click is delegated from the
    // root), only the selection state. SAP Concur's expense grid is all such rows.
    "[role=listitem][aria-current]", "[role=listitem][aria-selected]",
    "[role=row][aria-current]", "[role=row][aria-selected]",
  ].join(",");

  const interactiveSelector = [
    controlSelector, handlerSelector, "audio", "video", "canvas",
  ].join(",");

  function targetRank(element, opaqueFrames) {
    // An opaque frame outranks everything, including a control.
    //
    // It is the only way INTO the page it holds — nothing inside is reachable from here, and
    // without a badge on the frame itself the second `f` never becomes possible. Everything it
    // competes with is reachable some other way, so losing one of those badges costs a shortcut
    // while losing this one costs the whole embedded app.
    //
    // Measured on a Google Meet add-on: the Whiteboard panel is `meet.whiteboard.sdix.io` inside
    // a same-origin `about:blank` iframe, and BOTH share their box with the layout `<div>` that
    // wraps them. Ranked merely above a layout box it still lost, because that wrapper carries a
    // `jsaction` and ranks as a handler.
    if (opaqueFrames?.has(element)) return 3;
    // A selector this engine cannot parse must not take the hint pass down with it.
    try {
      if (element.matches(controlSelector)) return 2;
      if (element.matches(handlerSelector)) return 1;
    } catch (_) {}
    // An href-less `<a>` (see `ownsPointerIntent`) is the tab, and the bar around it is the
    // wrapper sharing the first tab's corner. At rank 0 both tied and the bar kept the cell, so
    // the first tab's badge clicked the bar's centre: the gap between the second and third tabs.
    if (isTag(element, "a")) return 1;
    return 0;
  }

  // `accept`, when given, is asked before a candidate may take a cell. A candidate it turns away
  // must not hold the cell either, or the one it beat goes with it: on Google's image results the
  // card's `<a>` shares its corner with the thumbnail's `[role=button]`, comes first and ties on
  // rank, so it kept the cell; its centre is under the thumbnail, so `reachableAt` then dropped
  // it, and no image in the row had a badge. `accept` may answer `{ rect }` instead of `true` to
  // put the candidate on a smaller box: see `clickableRect`.
  function uniqueVisibleTargets(elements, classify, opaqueFrames, accept) {
    const seen = new Set();
    // cell -> index into `targets`, so a later element can take a cell over rather
    // than merely being dropped by it.
    const occupied = new Map();
    const targets = [];
    for (const element of elements) {
      if (!(isElement(element)) || seen.has(element) || element.matches(":disabled,[aria-disabled=true],[inert]")) continue;
      let rect = visibleRect(element);
      if (!rect) continue;
      if (rect.width > innerWidth * 0.98 && rect.height > innerHeight * 0.8) continue;
      seen.add(element);
      const accepted = accept?.({ element, rect });
      if (accepted === false) continue;
      // A partly covered target is placed, keyed and clicked by the part a click still reaches.
      if (accepted?.rect) rect = accepted.rect;
      const point = `${Math.round(rect.left / 4)},${Math.round(rect.top / 4)}`;
      const held = occupied.get(point);
      // One hint per visual box — but the cell is keyed on the top-left corner, and a
      // wrapper shares that corner with its child while always coming FIRST in document
      // order. Keeping the first arrival therefore handed the cell to the wrapper every
      // time. Measured on a Google Meet call: 58 of 503 collected elements lost, among
      // them every button in the control bar (mute, share, hand, leave) and the side
      // panel's own buttons, which `snapshot` then reported as "generic" rather than
      // "button". The wrapper is also the worse click target, because its box is taller
      // than the child's and its centre can fall in the gap BETWEEN two children.
      //
      // So the cell keeps the strongest candidate instead of the earliest one. A tie
      // keeps the incumbent, which preserves document order among equals.
      if (held !== undefined) {
        if (targetRank(element, opaqueFrames) <= targetRank(targets[held].element, opaqueFrames)) continue;
        targets[held] = { element, rect, ...(classify?.(element) || {}) };
        continue;
      }
      occupied.set(point, targets.length);
      targets.push({ element, rect, ...(classify?.(element) || {}) });
    }
    return targets.sort((left, right) => left.rect.top - right.rect.top || left.rect.left - right.rect.left);
  }


  // `<form>` exposes its controls as own properties, so a form containing
  // `<input name="id">` answers `form.id` with that input rather than a string.
  // Every id read has to survive that: one such form used to throw and take the
  // whole hint pass down with it.
  function ownId(element) {
    return typeof element?.id === "string" ? element.id : "";
  }

  // `cursor` inherits, so every descendant of a pointer-styled card computes as
  // `pointer` too and the suppression below is what keeps one card from emitting
  // a hint per descendant. Telling the two apart needs the *declared* cursor,
  // which no computed style reports — so the stylesheets are read for the
  // selectors that set one. Recomputed once per hint pass because a page can
  // load or adopt a sheet between passes.
  let declaredCursorSelector;

  function declaredCursorMatcher() {
    if (declaredCursorSelector !== undefined) return declaredCursorSelector;
    // Each sheet is read once, and each selector kept once. A shadow root's `ownerDocument` is
    // the page, so walking `styleSheets` per root re-read the whole document once per shadow
    // root, and web components adopt the same sheet into every instance. Measured on a GitHub
    // repo page: 28 roots turned 452 cursor rules into 12,656 selectors (746KB). Every
    // `matches` against that took 0.17ms, the `f` pass ran ~3s, the engine stopped waiting
    // for the main frame at 1.5s, and `f` drew nothing at all.
    const declared = new Set();
    const walked = new Set();
    const walk = (rules) => {
      for (const rule of rules || []) {
        // `@media`/`@supports`/nesting hold their own lists, and real sites put
        // plenty of cursor rules under a media query.
        if (rule.cssRules) walk(rule.cssRules);
        if (rule.style?.cursor && rule.selectorText) declared.add(rule.selectorText);
      }
    };
    const walkSheet = (sheet) => {
      if (walked.has(sheet)) return;
      walked.add(sheet);
      // Cross-origin sheets throw on `cssRules`; their declarations are simply
      // invisible and such elements keep the old behaviour.
      try { walk(sheet.cssRules); } catch (_) {}
    };
    for (const root of collectRoots()) {
      const document_ = root.ownerDocument || root;
      try { for (const sheet of document_.styleSheets || []) walkSheet(sheet); } catch (_) {}
      try { for (const sheet of root.adoptedStyleSheets || []) walkSheet(sheet); } catch (_) {}
    }
    // `:is()` is forgiving, so one selector this engine cannot parse does not
    // poison the whole match.
    const selectors = [...declared];
    declaredCursorSelector = selectors.length ? `:is(${selectors.join(",")})` : "";
    return declaredCursorSelector;
  }

  function forgetDeclaredCursors() {
    declaredCursorSelector = undefined;
  }

  // An element that declares its own pointer cursor, or names itself for a
  // screen reader, is asking to be clicked in its own right — a dismiss "x" in
  // the corner of a pointer-styled ad is exactly this. Only consulted on the
  // branch that would otherwise suppress it, so the `*` sweep does not pay for
  // it.
  //
  // An `<a>` is a link by tag even without `href`. A JS-wired tab bar is exactly this:
  // Coupang's product tabs are four `<a data-navbar-value>` with no `href`, the pointer cursor
  // declared once on the sticky bar, and the click set by React as an `onclick` property. That
  // property lives in the page's world, and this script runs in an isolated one where
  // `element.onclick` reads null, so the four tabs looked like inherited-cursor text and folded
  // into one badge on the bar's corner. Reproduced with a fixture whose tabs get `onclick`
  // assigned at load: one badge for four tabs, so it is not a timing race.
  function ownsPointerIntent(element) {
    if (isTag(element, "a")) return true;
    if (element.style?.cursor === "pointer") return true;
    if (element.matches("[aria-label],[aria-labelledby],[title]")) return true;
    const selector = declaredCursorMatcher();
    if (!selector) return false;
    try { return element.matches(selector); } catch (_) { return false; }
  }

  function hasPointerIntent(element) {
    if (!(isElement(element)) || ownId(element).startsWith("__tweb_")) return false;
    const style = getComputedStyle(element);
    if (style.pointerEvents === "none") return false;
    if (element.matches(interactiveSelector) || typeof element.onclick === "function") return true;
    if ([...element.attributes].some((attribute) => /^on(?:click|mouse|pointer|touch|key)/i.test(attribute.name))) return true;
    if (style.cursor !== "pointer") return false;
    const root = element.getRootNode();
    const parent = element.parentElement || root instanceof ShadowRoot && root.host || null;
    if (!(isElement(parent)) || getComputedStyle(parent).cursor !== "pointer") return true;
    return ownsPointerIntent(element);
  }

  // `memo` holds, for every element already walked in this pass, the ancestor the walk found
  // from it. Neighbouring probe points hit the same chain of wrappers up to <body>, and each
  // step costs a computed style and a selector match — so without it the sweep paid for the
  // same ancestors hundreds of times.
  function clickableAncestor(element, memo) {
    const walked = [];
    let found = null;
    let current = element;
    while (isElement(current)) {
      if (memo?.has(current)) {
        found = memo.get(current);
        break;
      }
      walked.push(current);
      if (hasPointerIntent(current)) {
        found = current;
        break;
      }
      const root = current.getRootNode();
      current = current.parentElement || root instanceof ShadowRoot && root.host || null;
    }
    for (const node of walked) memo?.set(node, found);
    return found;
  }

  const HIT_TEST_BUDGET_MS = 400;

  function hitTestTargets(semantic) {
    const found = new Set(semantic);

    // Topmost hit targets reveal delegated click surfaces whose child owns the
    // pixels while a pointer-styled ancestor owns the interaction.
    const stepX = Math.max(32, Math.min(72, Math.floor(innerWidth / 18)));
    const stepY = Math.max(28, Math.min(64, Math.floor(innerHeight / 14)));
    const points = [];
    for (let y = stepY / 2; y < innerHeight; y += stepY) {
      for (let x = stepX / 2; x < innerWidth; x += stepX) points.push([x, y]);
    }
    for (const element of found) {
      const rect = visibleRect(element);
      if (rect) points.push([
        Math.max(0, Math.min(innerWidth - 1, rect.left + rect.width / 2)),
        Math.max(0, Math.min(innerHeight - 1, rect.top + rect.height / 2)),
      ]);
    }
    // elementsFromPoint retargets at a shadow boundary, so each root has to be
    // probed to reach delegated surfaces inside it. Sweeping every point across
    // every root is what made this slow — over a second on GitHub's 19 roots —
    // so a root only sees the points its host actually covers.
    const probes = points.slice(0, 600);
    const memo = new Map();
    // The engine stops waiting for this frame's count after 1.5s and draws the round without
    // it — so a page where the sweep runs long got no badges at all. The probes only find
    // extra surfaces on top of `semantic`; past the budget, what has been found is drawn.
    const deadline = performance.now() + HIT_TEST_BUDGET_MS;
    for (const root of collectRoots()) {
      if (performance.now() > deadline) break;
      const host = root === document ? null : (root.host || root.defaultView?.frameElement);
      const bounds = isElement(host) ? visibleRect(host) : null;
      if (host && !bounds) continue;
      // A frame document measures points against itself, so ours have to come back
      // out of our coordinates before probing it.
      const offset = frameOffset(root);
      for (const [ourX, ourY] of probes) {
        if (bounds && (ourX < bounds.left || ourX > bounds.right || ourY < bounds.top || ourY > bounds.bottom)) {
          continue;
        }
        const x = ourX - offset.x;
        const y = ourY - offset.y;
        if (performance.now() > deadline) break;
        const hits = typeof root.elementsFromPoint === "function" ? root.elementsFromPoint(x, y) : [];
        for (const hit of hits) {
          const target = clickableAncestor(hit, memo);
          if (!target) continue;
          found.add(target);
          break;
        }
      }
    }
    return [...found];
  }

  const mediaControlPresentation = {
    play: { label: "play/pause" },
    mute: { label: "mute" },
    fullscreen: { label: "fullscreen" },
    menu: { label: "menu" },
  };

  // Sites that ship their own control bar (YouTube and friends) expose real
  // buttons, and `revealMediaControls` makes them visible before hints are
  // collected, so they get ordinary hints that sit on the controls the user
  // actually sees. Only the UA shadow-DOM controls are unreachable from script
  // and still need synthetic targets at their known offsets.
  function mediaControlTargets(media) {
    const rect = visibleRect(media);
    if (!rect) return [];
    if (!media.controls || rect.width < 160 || rect.height < 70) {
      return [{
        element: media,
        rect,
        mediaRect: rect,
        nativePoint: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      }];
    }
    const y = rect.bottom - Math.min(50, Math.max(28, rect.height * 0.14));
    const controls = isTag(media, "video")
      ? [
        [26, "play"],
        [Math.max(58, rect.width - 122), "mute"],
        [Math.max(86, rect.width - 72), "fullscreen"],
        [Math.max(114, rect.width - 26), "menu"],
      ]
      : [[24, "play"], [Math.max(54, rect.width - 28), "mute"]];
    // The element itself as well, at its centre: picking it holds the media for the media
    // keys (`holdMedia`), which the per-button targets around it cannot do.
    const whole = {
      element: media,
      rect: { left: rect.left + rect.width / 2 - 8, top: rect.top + rect.height / 2 - 8,
              right: rect.left + rect.width / 2 + 8, bottom: rect.top + rect.height / 2 + 8,
              width: 16, height: 16 },
      mediaRect: rect,
      nativePoint: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
    };
    return [whole, ...controls.map(([offset, mediaControl]) => ({
      element: media,
      rect: {
        left: rect.left + offset - 8,
        top: y - 8,
        right: rect.left + offset + 8,
        bottom: y + 8,
        width: 16,
        height: 16,
      },
      mediaRect: rect,
      nativePoint: { x: rect.left + offset, y },
      mediaControl,
    }))];
  }

  // An ad's dismiss control is a pointer-styled div of ~18px with no semantic
  // role, so it matches no selector and usually falls between hit-test probes.
  // Scanning every element for pointer intent costs a few milliseconds — far
  // less than tightening the probe grid — and catches them all.
  function pointerIntentTargets(roots) {
    return roots
      .flatMap((root) => [...root.querySelectorAll("*")])
      .filter((element) => !ownId(element).startsWith("__tweb_") && hasPointerIntent(element));
  }

  const dismissNames = new Set(["close", "closable", "cancel", "dismiss", "xbutton", "closebtn", "closebutton"]);

  // Ad dismiss buttons are the one control a person actually wants and the one
  // this file cannot see: the real ones are bare `<div class="Sticky__cancel">`
  // with no cursor, no label, no attribute, and their click wired by
  // `addEventListener` — often delegated from `document`, so the element itself
  // never holds a listener at all and no amount of listener inspection would
  // find it. What it does carry is a name. Matching that name is a guess, but it
  // is the only signal such a button emits, and clicking one that turns out to
  // be inert costs nothing.
  function dismissNameTargets(roots) {
    const named = [];
    for (const root of roots) {
      for (const element of root.querySelectorAll("[class],[id]")) {
        if (ownId(element).startsWith("__tweb_")) continue;
        const box = element.getBoundingClientRect();
        // A dismiss button is small. The size bound is what keeps a
        // `.modal-close-overlay` covering the page out of the hints.
        if (box.width < 4 || box.height < 4 || box.width > 48 || box.height > 48) continue;
        // `Sticky__cancel` and `closableContainer` both have to yield their word,
        // and matching by substring would take `disclosure` for a close button.
        const words = `${element.className?.baseVal ?? (typeof element.className === "string" ? element.className : "")} ${ownId(element)}`
          .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
          .toLowerCase()
          .split(/[^a-z0-9]+/);
        if (!words.some((word) => dismissNames.has(word))) continue;
        if (getComputedStyle(element).pointerEvents === "none") continue;
        named.push(element);
      }
    }
    return named;
  }

  // A cross-origin frame's contents belong to that frame's own hint pass, which runs
  // once the frame has focus. Hinting the frame itself is how focus gets there: an
  // embedded app — Meet's whiteboard and app panels, an embedded editor, a checkout —
  // otherwise offers nothing to aim at and the second `f` never becomes reachable.
  // Same-origin frames are left out because `collectRoots` already enumerates them, so a
  // hint on the frame would sit on top of hints for its actual controls.
  function opaqueFrameTargets(roots) {
    return roots
      .flatMap((root) => [...root.querySelectorAll("iframe,frame")])
      .filter((frame) => !sameOriginFrameDocument(frame));
  }

  // The element or one of its composed ancestors. `elementFromPoint` on a document answers in that
  // document's own tree — a hit inside a shadow root comes back as its host — so an element in a
  // shadow root counts as on top when the hit is any host it sits under.
  function composedSelfOrAncestor(candidate, element) {
    for (let node = element; node; node = node.parentNode || node.host || null) {
      if (node === candidate) return true;
    }
    return false;
  }

  // Whether a click at the hint's point would reach the element. A link under a modal, a sticky
  // header or an open menu is inside the viewport and passes every visibility test, so it got a
  // badge — and typing it sent the click to whatever was on top, which reads as "the click did
  // nothing". The point tested is the one `hintClickPoint` clicks.
  //
  // Lenient on purpose: a hit on an ancestor is kept (a text gap inside a wrapped link, or a
  // cover inside the same shadow host, both read that way), and only a hit on an unrelated
  // element drops the target.
  function reachableAt(item) {
    const element = item.element;
    const document_ = element.ownerDocument;
    if (typeof document_?.elementFromPoint !== "function") return true;
    const offset = frameOffset(element);
    const x = Math.max(0, Math.min(innerWidth - 1, item.rect.left + item.rect.width / 2)) - offset.x;
    const y = Math.max(0, Math.min(innerHeight - 1, item.rect.top + item.rect.height / 2)) - offset.y;
    const hit = document_.elementFromPoint(x, y);
    if (!hit) return true;
    return composedSelfOrAncestor(hit, element) || element.contains(hit);
  }

  // Where a hint for `item` can go: `true` when its centre is clickable, `{ rect }` for the strip
  // of its box that the element covering the centre leaves free, `false` when there is none.
  //
  // A Google image card is an `<a>` over the whole card with the thumbnail's own button laid on
  // its top 192px; the title and source line below are the link's. The centre is under the
  // thumbnail, so the link was dropped, and its title had no badge. Placed on the free strip it
  // gets its own cell, clear of the thumbnail's corner, and is clicked there. A cover that leaves
  // no strip at least CLICKABLE_STRIP_MIN deep (a modal, a full overlay) still drops it.
  const CLICKABLE_STRIP_MIN = 8;

  function clickableRect(item) {
    if (reachableAt(item)) return true;
    const element = item.element;
    const document_ = element.ownerDocument;
    const box = item.rect;
    const offset = frameOffset(element);
    const hit = document_.elementFromPoint(box.left + box.width / 2 - offset.x, box.top + box.height / 2 - offset.y);
    if (!hit?.getBoundingClientRect) return false;
    const raw = hit.getBoundingClientRect();
    const cover = { left: raw.left + offset.x, top: raw.top + offset.y, right: raw.right + offset.x, bottom: raw.bottom + offset.y };
    const spansX = cover.left <= box.left + 1 && cover.right >= box.right - 1;
    const spansY = cover.top <= box.top + 1 && cover.bottom >= box.bottom - 1;
    const strips = [];
    if (spansX && cover.bottom < box.bottom) strips.push([box.left, Math.max(box.top, cover.bottom), box.right, box.bottom]);
    if (spansX && cover.top > box.top) strips.push([box.left, box.top, box.right, Math.min(box.bottom, cover.top)]);
    if (spansY && cover.right < box.right) strips.push([Math.max(box.left, cover.right), box.top, box.right, box.bottom]);
    if (spansY && cover.left > box.left) strips.push([box.left, box.top, Math.min(box.right, cover.left), box.bottom]);
    const fits = strips
      .map(([left, top, right, bottom]) => ({ left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top }))
      .filter((rect) => rect.width >= CLICKABLE_STRIP_MIN && rect.height >= CLICKABLE_STRIP_MIN
        && rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight)
      .sort((a, b) => b.width * b.height - a.width * a.height);
    for (const rect of fits) {
      if (reachableAt({ element, rect })) return { rect };
    }
    return false;
  }

  // Click targets a surface draws itself and so has no element for: the nodes of a graph on a
  // `<canvas>`, the cells of a map. No selector, cursor or hit test can see them, so the page is
  // asked. The contract, in both directions through the DOM because this script runs in an
  // isolated world and shares nothing else with the page:
  //
  //   1. A `tweb:targets` event (bubbles) is dispatched on every `<canvas>` and every element
  //      carrying `data-tweb-targets`, at the start of a hint round.
  //   2. The page answers, inside its handler (dispatch is synchronous), by writing
  //      `data-tweb-targets` on that element: a JSON array of
  //      `{ "x", "y", "w", "h", "label"?, "text"?, "action"?: "dblclick" }`, the box of each target in CSS
  //      pixels relative to the element's own box. A page whose targets never move may write the
  //      attribute once and not listen at all.
  //   3. Each box that is on screen becomes a hint, picked by a real click at its centre, so the
  //      page's own hit test decides what was clicked, exactly as for a mouse. The element's own
  //      single hint is dropped when it declared any.
  //
  // An element that never answers keeps its one hint, as before this existed. Read in full every
  // round: the boxes move with the page (a force layout, a pan), and the page is asked again.
  const DECLARED_TARGETS_MAX = 300;
  const DECLARED_TEXT_MAX = 4000;
  const DECLARED_TARGETS_SELECTOR = "canvas,[data-tweb-targets]";

  function declaredTargets(element) {
    try {
      element.dispatchEvent(new (ownerView(element).CustomEvent)("tweb:targets", { bubbles: true }));
    } catch (_) {}
    const raw = element.getAttribute("data-tweb-targets");
    if (!raw) return null;
    let list;
    try { list = JSON.parse(raw); } catch (_) { return null; }
    if (!Array.isArray(list)) return null;
    const box = visibleRect(element);
    if (!box) return [];
    const targets = [];
    for (const entry of list.slice(0, DECLARED_TARGETS_MAX)) {
      const [x, y, w, h] = [entry?.x, entry?.y, entry?.w, entry?.h].map(Number);
      if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
      const left = box.left + x;
      const top = box.top + y;
      const point = { x: left + w / 2, y: top + h / 2 };
      // Only what can be clicked where it is: inside the element's box and inside the viewport.
      if (point.x < box.left || point.x > box.right || point.y < box.top || point.y > box.bottom) continue;
      if (point.x < 0 || point.y < 0 || point.x >= innerWidth || point.y >= innerHeight) continue;
      targets.push({
        element,
        rect: { left, top, right: left + w, bottom: top + h, width: w, height: h, x: left, y: top },
        nativePoint: point,
        declared: true,
        label: typeof entry.label === "string" ? entry.label.slice(0, 200) : "",
        // What the target says, for `v` then `y`/`Y`: a canvas's text is pixels, so the page has
        // to hand it over. Longer than a label, which is a name.
        text: typeof entry.text === "string" ? entry.text.slice(0, DECLARED_TEXT_MAX) : "",
        doubleClick: entry.action === "dblclick",
      });
    }
    return targets;
  }

  // Every declared target in the roots, keyed by the element that declared them; an element that
  // declared none is left out, so it keeps its ordinary hint.
  function declaredTargetsByElement(roots) {
    const byElement = new Map();
    for (const root of roots) {
      for (const element of root.querySelectorAll(DECLARED_TARGETS_SELECTOR)) {
        if (ownId(element).startsWith("__tweb_")) continue;
        const targets = declaredTargets(element);
        if (targets?.length) byElement.set(element, targets);
      }
    }
    return byElement;
  }

  // A canvas app that never answered `tweb:targets` (Excalidraw, a map, a brief's architecture
  // atlas before it learned the contract) still has places to click; tweb just cannot know where.
  // Reported on a brief: the whole atlas was one 1086x549 canvas, `f` drew no badge on it at all
  // (its cursor is `grab`, which no hint rule reads as clickable) and the eight badges it did draw
  // were the toolbar's. So such a canvas is offered as a grid instead: its cells join the `f`
  // round, and picking one narrows to that cell (`startGridRefine`) until the cell is small enough
  // that its centre is a deliberate click.
  //
  // Only a canvas that looks like an app: big enough to hold several things, and either styled
  // for the pointer (a cursor other than the default) or taking touches itself (`touch-action:
  // none`, which a canvas that pans and pinches has to set). A decorative background canvas sets
  // neither, so it does not cover the page in labels. One that declared — even an empty list —
  // said where its targets are, and gets none. Top frame only: the refine keys go to the focused
  // frame, and a canvas in a subframe would wait for keys the top frame takes.
  const GRID_CANVAS_MIN = { width: 240, height: 160 };
  const GRID_CELL_TARGET = 160;
  const GRID_MAX_COLS = 8;
  const GRID_MAX_ROWS = 6;

  function gridCanvasRect(element) {
    if (!topFrame || !isTag(element, "canvas") || element.hasAttribute("data-tweb-targets")) return null;
    const box = visibleRect(element);
    if (!box) return null;
    // The part of it in the viewport: a tall canvas scrolled half away is gridded where it shows.
    const left = Math.max(0, box.left);
    const top = Math.max(0, box.top);
    const right = Math.min(innerWidth, box.left + box.width);
    const bottom = Math.min(innerHeight, box.top + box.height);
    if (right - left < GRID_CANVAS_MIN.width || bottom - top < GRID_CANVAS_MIN.height) return null;
    let looksInteractive = false;
    for (let node = element, depth = 0; node && depth < 3 && !looksInteractive; node = node.parentElement, depth += 1) {
      const style = ownerView(node).getComputedStyle(node);
      if (depth === 0 && style.cursor && !/^(auto|default)$/.test(style.cursor)) looksInteractive = true;
      if (style.touchAction === "none") looksInteractive = true;
    }
    if (!looksInteractive) return null;
    return { left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top };
  }

  // `cols` x `rows` cells over `rect`, as targets of `element`.
  function gridCells(element, rect, cols, rows) {
    const cells = [];
    const width = rect.width / cols;
    const height = rect.height / rows;
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        const left = rect.left + col * width;
        const top = rect.top + row * height;
        cells.push({
          element,
          rect: { left, top, right: left + width, bottom: top + height, width, height, x: left, y: top },
          nativePoint: { x: left + width / 2, y: top + height / 2 },
          gridCell: true,
        });
      }
    }
    return cells;
  }

  function canvasGridTargets(roots) {
    const cells = [];
    for (const root of roots) {
      for (const element of root.querySelectorAll("canvas")) {
        if (ownId(element).startsWith("__tweb_")) continue;
        const rect = gridCanvasRect(element);
        if (!rect) continue;
        const cols = Math.max(2, Math.min(GRID_MAX_COLS, Math.round(rect.width / GRID_CELL_TARGET)));
        const rows = Math.max(2, Math.min(GRID_MAX_ROWS, Math.round(rect.height / GRID_CELL_TARGET)));
        // A cell whose centre something else covers (a toolbar over the canvas) is not offered:
        // its click would land on the toolbar, which has badges of its own.
        cells.push(...gridCells(element, rect, cols, rows).filter(reachableAt));
      }
    }
    return cells;
  }

  // The `f` round's targets: everything `interactiveTargets` finds, and the grid of any app canvas
  // that declared nothing. Not `snapshot`'s or `v`'s: a ref or a `v` pick of an arbitrary cell
  // names nothing on the page. The canvas's own single badge, if it had one, gives way to the grid,
  // since a click at the canvas's centre is one of the cells already.
  function hintTargets() {
    const targets = interactiveTargets();
    const grid = canvasGridTargets(collectRoots());
    if (!grid.length) return targets;
    const gridded = new Set(grid.map((cell) => cell.element));
    return [...targets.filter((item) => item.declared || !gridded.has(item.element)), ...grid]
      .sort((left, right) => left.rect.top - right.rect.top || left.rect.left - right.rect.left);
  }

  // --- canvas grid refine ---
  //
  // A picked cell is split again into at most 4x4 parts, each with a one-letter label, and typing
  // one narrows to it. A part no bigger than GRID_CLICK_SIZE in both directions is clicked at its
  // centre instead: on the atlas, cells of 155x183 go 39x46 then 19x15, so a chip 17px tall is hit
  // in three picks. Enter clicks the centre of the region now shown, Backspace goes back out one
  // level, Escape gives up. The pointer moves to the region's centre at every step, so the page's
  // own hover feedback (a tooltip, a highlight, a pointer cursor) says what a click would hit.
  const GRID_CLICK_SIZE = 24;
  const GRID_PART_MIN = 13;
  let gridState = null;

  function gridSplit(rect) {
    const cols = Math.max(1, Math.min(4, Math.floor(rect.width / GRID_PART_MIN)));
    const rows = Math.max(1, Math.min(4, Math.floor(rect.height / GRID_PART_MIN)));
    return { cols, rows };
  }

  function gridCentre(rect) {
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }

  function drawGridRefine() {
    const state = gridState;
    if (!state) return;
    const rect = state.stack[state.stack.length - 1];
    const { cols, rows } = gridSplit(rect);
    state.parts = gridCells(state.element, rect, cols, rows);
    const shadow = state.shadow;
    shadow.replaceChildren();
    const frame = document.createElement("div");
    frame.style.cssText = [
      "position:fixed", `left:${rect.left}px`, `top:${rect.top}px`, `width:${rect.width}px`, `height:${rect.height}px`,
      "outline:2px solid #fdd663", "background:#fdd66314", "box-sizing:border-box",
    ].join(";");
    shadow.append(frame);
    const small = state.parts[0].rect.width < 22 || state.parts[0].rect.height < 18;
    state.parts.forEach((part, index) => {
      const label = hintAlphabet[index];
      part.label = label;
      const cell = document.createElement("div");
      cell.style.cssText = [
        "position:fixed", `left:${part.rect.left}px`, `top:${part.rect.top}px`,
        `width:${part.rect.width}px`, `height:${part.rect.height}px`, "box-sizing:border-box",
        "border:1px dashed #fdd66399", "display:flex", "align-items:center", "justify-content:center",
      ].join(";");
      const badge = document.createElement("span");
      badge.textContent = label;
      badge.style.cssText = [
        `padding:${small ? "0 2px" : "1px 4px"}`, "border:1px solid #9b6b00", "border-radius:3px", "background:#ffd75f",
        "color:#161616", "box-shadow:0 1px 4px #0008",
        `font:700 ${small ? 9 : 12}px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace`,
      ].join(";");
      cell.append(badge);
      shadow.append(cell);
    });
    send("native-hover", topViewportPoint(gridCentre(rect)));
    paintNow();
    setMode("hint", `grid ${Math.round(rect.width)}x${Math.round(rect.height)} · ⏎ click · ⌫ back`);
  }

  function startGridRefine(cell) {
    cancelTransient(false);
    const host = document.createElement("div");
    host.id = "__tweb_grid__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483646;pointer-events:none";
    const shadow = host.attachShadow({ mode: "open" });
    document.documentElement.append(host);
    gridState = { host, shadow, element: cell.element, stack: [cell.rect], parts: [] };
    drawGridRefine();
  }

  function cancelGrid(restoreMode = true) {
    if (!gridState) return;
    gridState.host.remove();
    gridState = null;
    if (restoreMode) normalMode();
  }

  function clickGridAt(rect) {
    const point = topViewportPoint(gridCentre(rect));
    cancelGrid();
    showHintFeedback({ rect, nativePoint: gridCentre(rect) });
    send("native-click", point);
  }

  function handleGridKey(event, key) {
    if (!gridState) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (key === "Escape") cancelGrid();
    else if (key === "Enter") clickGridAt(gridState.stack[gridState.stack.length - 1]);
    else if (key === "Backspace") {
      if (gridState.stack.length > 1) {
        gridState.stack.pop();
        drawGridRefine();
      } else cancelGrid();
    } else {
      const part = gridState.parts.find((item) => item.label === key.toLowerCase());
      if (!part) return true;
      if (part.rect.width <= GRID_CLICK_SIZE && part.rect.height <= GRID_CLICK_SIZE) clickGridAt(part.rect);
      else {
        gridState.stack.push(part.rect);
        drawGridRefine();
      }
    }
    return true;
  }

  // A wrapper whose own targets tile it has no point of its own left to click. Coupang's product
  // tab bar is a pointer-styled `<div>` that four tabs cover edge to edge; its top sits 2px above
  // the tabs', so the corner cells differ, `uniqueVisibleTargets` kept both, and the bar's badge
  // clicked its centre: the seam between the second and third tabs. Only a bare layout box
  // (rank 0) is dropped, and only when at least two targets inside it cover nearly all of it, so
  // a pointer-styled card holding a small "like" button keeps its own badge. Only the outermost
  // targets inside are counted, so a link and the span inside it are not counted twice.
  const TILED_WRAPPER_COVERAGE = 0.9;

  function overlapArea(a, b) {
    const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return width > 0 && height > 0 ? width * height : 0;
  }

  function dropTiledWrappers(targets, opaqueFrames) {
    return targets.filter((item) => {
      if (targetRank(item.element, opaqueFrames) > 0) return true;
      const area = (item.rect.right - item.rect.left) * (item.rect.bottom - item.rect.top);
      if (!(area > 0)) return true;
      const inside = targets.filter((other) => other.element !== item.element
        && item.element.contains(other.element));
      const outermost = inside.filter((other) => !inside.some((outer) => outer !== other
        && outer.element !== other.element && outer.element.contains(other.element)));
      if (outermost.length < 2) return true;
      const covered = outermost.reduce((sum, other) => sum + overlapArea(item.rect, other.rect), 0);
      return covered < area * TILED_WRAPPER_COVERAGE;
    });
  }

  function interactiveTargets() {
    forgetDeclaredCursors();
    const roots = collectRoots();
    const semantic = roots.flatMap((root) => [...root.querySelectorAll(interactiveSelector)]);
    const media = semantic.filter((element) => element.matches("video,audio"));
    const elements = [
      ...semantic.filter((element) => !element.matches("video,audio")),
      ...pointerIntentTargets(roots),
      ...dismissNameTargets(roots),
    ];
    const opaqueFrames = new Set(opaqueFrameTargets(roots));
    const found = uniqueVisibleTargets(hitTestTargets([...elements, ...opaqueFrames]), (element) => ({
      nativeSurface: isTag(element, "canvas"),
    }), opaqueFrames, (item) => !item.element.matches("video,audio")
      && (!item.element.matches("iframe,frame") || opaqueFrames.has(item.element))
      && clickableRect(item));
    const targets = dropTiledWrappers(found, opaqueFrames);
    const declared = declaredTargetsByElement(roots);
    const drawn = [...declared.values()].flat().filter(reachableAt);
    return [...targets.filter((item) => !declared.has(item.element)), ...drawn, ...media.flatMap(mediaControlTargets)]
      .sort((left, right) => left.rect.top - right.rect.top || left.rect.left - right.rect.left);
  }

  function resourceUrl(value, element) {
    if (!value) return "";
    try {
      return new URL(value, element?.baseURI || document.baseURI).href;
    } catch (_) {
      return "";
    }
  }

  function imageSource(image) {
    if (!image) return "";
    if (isTag(image, "img")) return resourceUrl(image.currentSrc || image.src, image);
    if (isTag(image, "video")) return resourceUrl(image.poster || image.currentSrc || image.src, image);
    const nested = image.querySelector?.("img,video");
    if (nested) return imageSource(nested);
    const background = ownerView(image).getComputedStyle(image).backgroundImage;
    const match = background?.match(/url\((['"]?)(.*?)\1\)/);
    return resourceUrl(match?.[2], image);
  }

  // Inside a rich editor the useful unit is the block: a paragraph, a list item, a heading.
  // The selector also matches every inline `code`, link and image in the text, and the editor's
  // own host — measured on a claude.ai artifact (Tiptap): 21 labels in view, a third of them on
  // inline code spans in the middle of sentences, mixed in with the paragraph labels. An editor
  // host that holds blocks is covered by them and dropped too; an empty or one-line editor keeps
  // its host as the one target.
  const EDITOR_BLOCKS = "p,li,h1,h2,h3,h4,h5,h6,pre,blockquote";
  function insideEditorButNotBlock(element) {
    if (!element.isContentEditable) return false;
    const host = element.closest("[contenteditable]:not([contenteditable=false])");
    if (element === host) return Boolean(host.querySelector(EDITOR_BLOCKS));
    return !element.matches(EDITOR_BLOCKS);
  }

  // What a `v` pick of element is: how it is coloured and what the visual keys do with it.
  function visualClass(element) {
    const link = element.closest("a[href]");
    const image = element.matches("img,picture,canvas,svg,video,[role=img]")
      ? element.querySelector?.("img,canvas,svg,video") || element
      : link?.querySelector?.("img,picture,canvas,svg,video,[role=img]") || null;
    return {
      // A video or audio is picked to be controlled, not saved: `holdMedia`.
      kind: isEditable(element) ? "editable" : isMediaElement(element) ? "media"
        : image ? "image" : link ? "link" : "text",
      link,
      image,
      imageURL: imageSource(image),
    };
  }

  // The cell `uniqueVisibleTargets` keys a box on: one badge per top-left corner.
  function targetCell(rect) {
    return `${Math.round(rect.left / 4)},${Math.round(rect.top / 4)}`;
  }

  function visualTargets() {
    const selector = [
      "a[href]", "img", "picture", "canvas", "svg", "video", "audio", "p", "li", "pre", "code", "blockquote",
      "h1", "h2", "h3", "h4", "h5", "h6", "figcaption", "article", "[role=article]", "[role=img]",
      "input:not([type=hidden])", "textarea", "[contenteditable=true]",
    ].join(",");
    const blocks = uniqueVisibleTargets(collectRoots().flatMap((root) => [...root.querySelectorAll(selector)]), visualClass)
      .filter((item) => item.kind !== "text" || item.element.innerText?.trim())
      .filter((item) => !insideEditorButNotBlock(item.element));
    // Everything `f` labels is a `v` target too. The selector above names content, so buttons,
    // tabs, rows with a click handler and the items a canvas declares (`data-tweb-targets`) had
    // no `v` label at all, while `f` labelled them: on the briefs index `f` found 119 targets and
    // 110 of them were missing from `v`, the Graph tab's nodes among them. A pick of one points
    // the mouse at it (`enterVisual`), which is the hover `f` cannot give, since `f` clicks.
    //
    // The element itself is left to the content list when it is there, since that list knows it
    // as a link, an image or a field. A video is too: `v` holds it whole, and its per-button
    // targets from `f` are pointed at like any control. A part of an element — a declared item, a
    // media button — is its own target and never stands in for the element.
    const whole = (item) => !item.declared && !item.mediaControl;
    const controls = interactiveTargets()
      .filter((item) => !(whole(item) && isMediaElement(item.element)))
      .map((item) => {
        const visual = whole(item) ? visualClass(item.element) : { kind: "control" };
        return { ...item, ...visual, kind: visual.kind === "text" ? "control" : visual.kind };
      });
    const controlElements = new Set(controls.filter(whole).map((item) => item.element));
    // A content box sharing a control's corner would put two badges on one spot, and the control
    // is what `f` shows there, so it keeps the cell.
    const controlCells = new Set(controls.map((item) => targetCell(item.rect)));
    const content = blocks.filter((item) => !controlElements.has(item.element) && !controlCells.has(targetCell(item.rect)));
    // Inner scroll and drag-pan areas share this picker: like every other `v` target, picking
    // one points the next keys at it rather than clicking it — `j`/`k` scroll that area until
    // `Esc` hands them back to the page. The page entry `scrollableTargets` adds is left out
    // for that reason. Merged by position so the content labels keep their usual order.
    const areas = scrollableTargets()
      .filter((item) => !item.page)
      .map((item) => ({ ...item, kind: "scroll" }));
    return [...controls, ...content, ...areas]
      .sort((left, right) => left.rect.top - right.rect.top || left.rect.left - right.rect.left);
  }

  // Comment panels, sidebars and chat logs scroll independently of the page and
  // only react to a wheel while the pointer is over them, so `j`/`k` on the
  // document does nothing. Large canvas/SVG apps often pan only by mouse drag;
  // expose both kinds through the `v` picker.
  function scrollableTargets() {
    const roots = collectRoots();
    const scrollable = roots
      .flatMap((root) => [...root.querySelectorAll("*")])
      .filter((element) => {
        if (ownId(element).startsWith("__tweb_")) return false;
        const overflow = ownerView(element).getComputedStyle(element);
        if (!/auto|scroll|overlay/.test(`${overflow.overflowY} ${overflow.overflowX}`)) return false;
        return scrollsAtAll(element);
      })
      .slice(0, 200);

    // A frame scrolls as a document rather than through an overflow container, so
    // its scrolling element never matches the filter above — and on a page that is
    // one big proxied iframe that leaves nothing to scroll at all.
    for (const root of roots) {
      if (root.nodeType !== Node.DOCUMENT_NODE || root === document) continue;
      const scroller = root.scrollingElement;
      if (scroller && scroller.scrollHeight > scroller.clientHeight + 8) scrollable.push(scroller);
    }

    // Not uniqueVisibleTargets: it drops anything covering the viewport, which
    // is exactly what an app shell's scroller looks like, and it dedupes by
    // top-left corner, which would hide a nested scroller behind its parent.
    const targets = [];
    const seen = new Set();
    for (const element of scrollable) {
      if (seen.has(element)) continue;
      const rect = visibleRect(element);
      if (!rect || rect.width < 80 || rect.height < 80) continue;
      seen.add(element);
      targets.push({ element, rect });
    }

    // Charts and maps commonly keep their viewport in a transform instead of DOM
    // scroll offsets. Restrict this fallback to large root drawing surfaces so icon
    // SVGs do not flood the picker. A real overflow container wins if it is both.
    for (const element of roots.flatMap((root) => [...root.querySelectorAll("canvas,svg")])) {
      if (seen.has(element) || ownId(element).startsWith("__tweb_")) continue;
      if (element.parentElement?.closest("canvas,svg")) continue;
      const rect = visibleRect(element);
      if (!rect || rect.width < 320 || rect.height < 220) continue;
      if (ownerView(element).getComputedStyle(element).pointerEvents === "none") continue;
      seen.add(element);
      targets.push({ element, rect, pan: true });
    }

    // Without the page in the list there is no way back once an inner surface is
    // picked — and on a page whose content is one big frame, the only candidate
    // would be that frame forever.
    const picked = Boolean(scrollTarget || panTarget);
    const page = document.scrollingElement;
    if (page && (picked || scrollsAtAll(page))) {
      const entry = { element: page, page: true,
                      rect: { left: 2, top: 2, right: 40, bottom: 20, width: 38, height: 18, x: 2, y: 2 } };
      // Picked something already? Then getting back out is the likely intent.
      if (picked) targets.unshift(entry);
      else targets.push(entry);
    }

    // Innermost first: that is usually the one under discussion.
    return targets.sort((left, right) => {
      if (left.page !== right.page) return left.page ? (picked ? -1 : 1) : (picked ? 1 : -1);
      const related = left.element.ownerDocument === right.element.ownerDocument
        && right.element.compareDocumentPosition(left.element) & Node.DOCUMENT_POSITION_CONTAINED_BY;
      if (related) return -1;
      return left.rect.top - right.rect.top || left.rect.left - right.rect.left;
    });
  }

  function scrollsAtAll(element) {
    return element.scrollHeight > element.clientHeight + 8
      || element.scrollWidth > element.clientWidth + 8;
  }

  function scrollSurface() {
    // Visibility is the wrong test here: a scrolled document root — which is what
    // a frame offers — has its box above the viewport, so requiring a visible rect
    // dropped the surface the moment it was used, leaving the keys on the page and
    // the indicator claiming nothing was picked. What matters is that it scrolls.
    if (scrollTarget?.isConnected && scrollsAtAll(scrollTarget)) return scrollTarget;
    scrollTarget = null;
    return null;
  }

  function panSurface() {
    if (panTarget?.isConnected && visibleRect(panTarget)) return panTarget;
    panTarget = null;
    return null;
  }

  function panSurfaceBy(left, top) {
    const target = panSurface();
    if (!target) return false;
    const rect = visibleRect(target);
    const dx = Math.max(-rect.width * 0.35, Math.min(rect.width * 0.35, -left));
    const dy = Math.max(-rect.height * 0.35, Math.min(rect.height * 0.35, -top));
    if (!dx && !dy) return true;

    // Prefer blank drawing surface so a card or map marker does not turn the pan
    // into an activation. Fall back to any point inside the selected surface.
    const ratios = [[.18, .18], [.82, .18], [.18, .82], [.82, .82], [.5, .5], [.5, .25], [.5, .75]];
    let fallback = null;
    let start = null;
    for (const [rx, ry] of ratios) {
      const point = { x: rect.left + rect.width * rx, y: rect.top + rect.height * ry };
      const end = { x: point.x + dx, y: point.y + dy };
      if (end.x < rect.left + 4 || end.x > rect.right - 4
        || end.y < rect.top + 4 || end.y > rect.bottom - 4) continue;
      const hit = target.ownerDocument.elementFromPoint(point.x, point.y);
      if (!hit || !target.contains(hit)) continue;
      fallback ||= point;
      if (hit === target) {
        start = point;
        break;
      }
    }
    start ||= fallback || { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    send("native-drag", {
      from: topViewportPoint(start),
      to: topViewportPoint({ x: start.x + dx, y: start.y + dy }),
    });
    return true;
  }

  function scrollSurfaceBy(left, top) {
    if (panSurfaceBy(left, top)) return;
    const target = scrollSurface();
    if (target) target.scrollBy({ left, top, behavior: "instant" });
    else scrollContent({ kind: "by", left, top });
  }

  // A share of a page rather than pixels, because with nothing picked the content that scrolls
  // may be a frame of another height, and only that frame knows its own.
  function scrollSurfacePage(share) {
    if (panSurface() || scrollSurface()) {
      scrollSurfaceBy(0, share * scrollSurfaceHeight());
      return;
    }
    scrollContent({ kind: "by", left: 0, top: 0, share });
  }

  function scrollSurfaceTo(top) {
    if (panSurface()) return;
    const target = scrollSurface();
    if (target) target.scrollTo({ top, behavior: "instant" });
    else scrollContent(top === 0 ? { kind: "top" } : { kind: "end" });
  }

  // The scroll keys with no area picked: the content the user is looking at, wherever it is.
  //
  // That used to be this frame's own window, and on a page whose window does not scroll — an
  // app shell that scrolls an inner pane, or a viewer whose content is an iframe — `j` did
  // nothing at all. claude.ai's artifact viewer is both: the top document and its same-origin
  // inner frame are fixed, the artifact sits in a cross-origin frame
  // (`*.claudeusercontent.com`), and inside that in an `about:srcdoc` frame, which is the only
  // document that scrolls. The wheel worked there (Chrome routes it to the frame under the
  // pointer); `j` and `d` did nothing, measured on both engines.
  //
  // So, like Vimium, a window that cannot scroll hands the keys to the largest thing on screen
  // that can: a same-origin scroller or frame document is scrolled here; a cross-origin frame
  // is asked to do it (`SCROLL_ASK`) and applies the same rule inside. Only something at least
  // a quarter of the viewport counts, so a small sidebar or comment box does not take the keys
  // the page did not offer it; `v` still picks those.
  const SCROLL_ASK = "tweb:scroll";
  const SCROLL_MIN_SHARE = 0.25;

  function scrollContent(op) {
    const page = document.scrollingElement || document.documentElement;
    // Along the axis the key moves: a page that only overflows sideways does not take `j`.
    const sideways = op.kind === "by" && !op.top && !op.share;
    const scrollsThatWay = (element) => (sideways
      ? element.scrollWidth > element.clientWidth + 8
      : element.scrollHeight > element.clientHeight + 8);
    if (page && scrollsThatWay(page)) {
      applyScroll(null, op);
      return;
    }
    const viewportArea = innerWidth * innerHeight;
    let best = null;
    const consider = (candidate, rect) => {
      const area = clippedArea(rect);
      if (area < viewportArea * SCROLL_MIN_SHARE) return;
      if (!best || area > best.area) best = { ...candidate, area };
    };
    for (const item of scrollableTargets()) {
      if (item.page || item.pan || !scrollsThatWay(item.element)) continue;
      consider({ element: item.element }, item.rect);
    }
    // Cross-origin frames only: a same-origin one is a root above, and its document is
    // already a candidate if it scrolls.
    for (const root of collectRoots()) {
      for (const frame of root.querySelectorAll("iframe,frame")) {
        if (sameOriginFrameDocument(frame) || !frame.contentWindow) continue;
        const rect = visibleRect(frame);
        if (rect) consider({ frame }, rect);
      }
    }
    if (!best) {
      applyScroll(null, op);
      return;
    }
    if (best.frame) {
      try { best.frame.contentWindow.postMessage({ __tweb: SCROLL_ASK, op }, "*"); } catch (_) {}
      return;
    }
    applyScroll(best.element, op);
  }

  // `element` null means this window. A frame's scrolling element is scrolled through its own
  // window so the document scrolls the way the wheel would scroll it.
  function applyScroll(element, op) {
    const view = element ? ownerView(element) : window;
    const docScroller = !element || element === view.document.scrollingElement;
    const target = docScroller ? view : element;
    const height = docScroller ? view.innerHeight : element.clientHeight;
    const end = docScroller ? view.document.documentElement.scrollHeight : element.scrollHeight;
    if (op.kind === "by") {
      const top = Number.isFinite(op.share) ? op.share * height : op.top;
      target.scrollBy({ left: op.left || 0, top: top || 0, behavior: "instant" });
    } else {
      target.scrollTo({ top: op.kind === "top" ? 0 : end, behavior: "instant" });
    }
  }

  function clippedArea(rect) {
    const width = Math.min(rect.right, innerWidth) - Math.max(rect.left, 0);
    const height = Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0);
    return width > 0 && height > 0 ? width * height : 0;
  }

  // Taken only from an ancestor: the frame that handed the keys down. Comparing window objects
  // is an identity test that works across origins, so a sibling or an opener cannot drive this
  // frame's scrolling by naming itself.
  function fromAncestor(source) {
    for (let view = window; view !== view.parent; view = view.parent) {
      if (view.parent === source) return true;
    }
    return false;
  }

  addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.__tweb !== SCROLL_ASK || topFrame || !fromAncestor(event.source)) return;
    const op = data.op;
    if (!op || !["by", "top", "end"].includes(op.kind)) return;
    if (op.kind === "by" && ![op.left || 0, op.top || 0].every(Number.isFinite)) return;
    scrollContent(op);
  });

  function scrollSurfaceHeight() {
    return visibleRect(panSurface())?.height || scrollSurface()?.clientHeight || innerHeight;
  }

  function scrollSurfaceEnd() {
    if (panSurface()) return 0;
    return scrollSurface()?.scrollHeight ?? document.documentElement.scrollHeight;
  }

  // One of the browser's own scroll keys, sent to the area picked from `v`. False with no area
  // picked, so the key goes on to the page as before.
  function scrollHeldSurface(key, shift) {
    if (!scrollSurface() && !panSurface()) return false;
    if (key === "ArrowDown") scrollSurfaceBy(0, 40);
    else if (key === "ArrowUp") scrollSurfaceBy(0, -40);
    else if (key === "ArrowLeft") scrollSurfaceBy(-40, 0);
    else if (key === "ArrowRight") scrollSurfaceBy(40, 0);
    else if (key === "PageDown" || key === " " && !shift) scrollSurfacePage(0.9);
    else if (key === "PageUp" || key === " " && shift) scrollSurfacePage(-0.9);
    else if (key === "Home") scrollSurfaceTo(0);
    else if (key === "End") scrollSurfaceTo(scrollSurfaceEnd());
    else return false;
    return true;
  }

  // Point the scroll keys at an inner area picked from `v`.
  function holdScrollArea(item) {
    scrollTarget = item.pan ? null : item.element;
    panTarget = item.pan ? item.element : null;
    // Some panels also gate their wheel handling on hover, so move the pointer.
    send("native-hover", hintClickPoint(item));
    normalMode();
  }

  function isMediaElement(element) {
    return isTag(element, "video", "audio");
  }

  // Hold a video or audio picked from `f` or `v`: until Esc, the media keys act on it. One
  // implementation for both pickers, so the keys are the same whichever way it was picked.
  //
  // The element is driven directly (volume, currentTime, playbackRate) rather than through the
  // site's own shortcuts: those differ per site, and only work while the player has focus.
  function holdMedia(item) {
    releaseMedia(false);
    mediaTarget = item.element;
    mediaHeldPage = heldPage();
    const refresh = () => {
      if (mediaTarget && document.documentElement?.dataset.twebMode === "media") normalMode();
    };
    const events = ["volumechange", "ratechange", "play", "pause", "durationchange"];
    let lastSecond = -1;
    // timeupdate fires several times a second; the clock only shows whole seconds.
    const tick = () => {
      const second = Math.floor(mediaTarget?.currentTime || 0);
      if (second !== lastSecond) {
        lastSecond = second;
        refresh();
      }
    };
    for (const type of events) mediaTarget.addEventListener(type, refresh);
    mediaTarget.addEventListener("timeupdate", tick);
    mediaTargetWatch = { element: mediaTarget, events, refresh, tick };
    // A site's own control bar is hover-gated; showing it lets its slider follow the keys.
    const rect = visibleRect(mediaTarget);
    if (rect) {
      send("native-hover", topViewportPoint({
        x: rect.left + rect.width / 2, y: rect.bottom - Math.min(40, rect.height * 0.1),
      }));
    }
    normalMode();
  }

  function releaseMedia(restoreMode = true) {
    const watch = mediaTargetWatch;
    mediaTargetWatch = null;
    mediaTarget = null;
    mediaHeldPage = null;
    mediaHeldByFullscreen = false;
    if (watch) {
      for (const type of watch.events) watch.element.removeEventListener(type, watch.refresh);
      watch.element.removeEventListener("timeupdate", watch.tick);
    }
    if (restoreMode) normalMode();
  }

  // The page as far as holding media is concerned: the URL without its fragment. A hash change
  // (a chapter link, a tab inside the page) is the same page; a new path or query is another one.
  function heldPage() {
    return String(location.href).split("#")[0];
  }

  // The held element, or null once it is gone from the page or the page itself has changed.
  // YouTube moves from a video to its home page or to the next video with pushState and keeps
  // the same <video> connected (playing in the miniplayer, or hidden), so the indicator and the
  // media keys stayed on a player the person had navigated away from.
  function mediaSurface() {
    if (mediaTarget?.isConnected && heldPage() === mediaHeldPage) return mediaTarget;
    if (mediaTarget) releaseMedia(false);
    return null;
  }

  // The video or audio a fullscreen element shows: the element itself, or the biggest one inside
  // it (a site makes its player container fullscreen, not the <video>).
  function fullscreenMedia(root) {
    if (!root) return null;
    if (isMediaElement(root)) return root;
    const area = (media) => {
      const rect = media.getBoundingClientRect();
      return rect.width * rect.height;
    };
    const found = [...(root.querySelectorAll?.("video, audio") || [])];
    return found.sort((a, b) => area(b) - area(a))[0] || null;
  }

  // Going fullscreen on a player holds it, as picking it with f or v does: the person is there to
  // watch it, and the keys that drive it (volume, seek, pause) are the ones they reach for. Leaving
  // fullscreen lets it go again, unless it was held on purpose before.
  function onFullscreenChange() {
    const media = fullscreenMedia(document.fullscreenElement);
    if (media) {
      if (mediaTarget === media) return;
      holdMedia({ element: media });
      mediaHeldByFullscreen = true;
    } else if (mediaHeldByFullscreen) {
      releaseMedia();
    }
  }

  function mediaClock(seconds) {
    if (!Number.isFinite(seconds)) return "live";
    const whole = Math.max(0, Math.floor(seconds));
    const h = Math.floor(whole / 3600);
    const m = Math.floor(whole / 60) % 60;
    const s = String(whole % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${String(m).padStart(2, "0")}:${s}`;
  }

  // What the indicator shows while media is held: `🔊 60% · 1.25x · 03:12/10:40`.
  function mediaStatus(media) {
    const silent = media.muted || media.volume === 0;
    const state = media.paused ? "⏸ " : "";
    return `${state}${silent ? "🔇" : "🔊"} ${Math.round(media.volume * 100)}% · ${media.playbackRate}x · `
      + `${mediaClock(media.currentTime)}/${mediaClock(media.duration)} · Esc`;
  }

  // The media keys, only while a video or audio is held. False otherwise, so j/k/h/l/space/m go
  // on to scroll the page and to their usual shortcuts. Claimed before the single-key shortcuts.
  function handleMediaKey(event, key) {
    const media = mediaSurface();
    if (!media) return false;
    const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
    if (key === "Escape") {
      releaseMedia();
    } else if (key === "j" || key === "k") {
      const up = key === "k";
      // Raising from silence has to be heard: a muted element at 70% stays silent otherwise.
      if (up && (media.muted || media.volume === 0)) media.muted = false;
      media.volume = clamp(Math.round((media.volume + (up ? 0.1 : -0.1)) * 10) / 10, 0, 1);
    } else if (key === " ") {
      if (media.paused) void media.play()?.catch?.(() => {});
      else media.pause();
    } else if (key === "h" || key === "l" || key === "H" || key === "L") {
      const step = (key === "H" || key === "L" ? 30 : 5) * (key.toLowerCase() === "l" ? 1 : -1);
      const end = Number.isFinite(media.duration) ? media.duration : Infinity;
      media.currentTime = clamp(media.currentTime + step, 0, end);
    } else if (key === "m") {
      media.muted = !media.muted;
    } else if (key === "<" || key === ">") {
      media.playbackRate = clamp(media.playbackRate + (key === ">" ? 0.25 : -0.25), 0.25, 4);
    } else {
      return false;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    // Refreshed here too, not only by the element's events: a step that changes nothing (volume
    // already at 100%) fires none.
    if (mediaTarget) normalMode();
    return true;
  }

  function inspectTargets() {
    const excluded = new Set(["html", "head", "body", "style", "script", "link", "meta"]);
    const elements = collectRoots()
      .flatMap((root) => [...root.querySelectorAll("*")])
      .filter((element) => !excluded.has(element.localName) && !ownId(element).startsWith("__tweb_"));
    return uniqueVisibleTargets(elements).slice(0, 300);
  }

  // The label for one index in a space of `total`. Width is chosen for the whole space, not
  // for this frame's share of it: with "a" and "ab" both live the first keystroke would be
  // ambiguous. Mirrors electron/hint-labels.cjs, which the engine uses to divide the space —
  // a sandboxed preload cannot require a relative path, so the rule is stated in both.
  function hintLabel(index, total) {
    let width = 1;
    while (hintAlphabet.length ** width < Math.max(1, total)) width += 1;
    let value = index;
    let label = "";
    for (let position = 0; position < width; position += 1) {
      label = hintAlphabet[value % hintAlphabet.length] + label;
      value = Math.floor(value / hintAlphabet.length);
    }
    return label.padStart(width, hintAlphabet[0]);
  }

  // `reportLoss`: a shared hint picker going away without a pick or the engine's say-so has to
  // be reported, or the engine keeps the round open and every key is typed into a label that
  // no frame shows any more.
  function cancelPicker(restoreMode = true, reportLoss = true) {
    if (reportLoss && pickerState?.mode === "hint" && pickerState.shared) {
      send("hint-lost", { round: pickerState.round });
    }
    if (pickerState) cancelAnimationFrame(pickerState.trackFrame);
    pickerState?.host.remove();
    pickerState = null;
    stopMediaHover();
    if (restoreMode) normalMode();
  }

  // Where an agent acts: the element's box in the agent's colour, labelled with the verb, for a
  // moment — the same two painted steps as `showHintFeedback`, for the same reason (the pane does
  // not show every frame). Drawn in the frame that owns the element, so it lands on it.
  function showAgentMark(item, verb) {
    const rect = visibleRect(item.element) || item.rect;
    if (!rect) return;
    document.getElementById("__tweb_agent_mark__")?.remove();
    const host = document.createElement("div");
    host.id = "__tweb_agent_mark__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none";
    const shadow = host.attachShadow({ mode: "open" });
    const outline = document.createElement("div");
    outline.style.cssText = [
      "position:fixed", `left:${Math.max(0, rect.left - 3)}px`, `top:${Math.max(0, rect.top - 3)}px`,
      `width:${Math.max(10, rect.width + 6)}px`, `height:${Math.max(10, rect.height + 6)}px`,
      "box-sizing:border-box", "border:2px solid #d97757", "border-radius:4px", "background:#d9775722",
      "box-shadow:0 0 0 1px #0009",
    ].join(";");
    const label = document.createElement("div");
    label.textContent = `AGENT ${verb}`;
    label.style.cssText = [
      "position:fixed", `left:${Math.max(0, rect.left - 3)}px`, `top:${Math.max(0, rect.top - 21)}px`,
      "padding:1px 5px", "border-radius:3px", "background:#d97757", "color:#202124",
      "font:700 11px/14px ui-monospace,SFMono-Regular,Menlo,monospace", "white-space:nowrap",
      "box-shadow:0 1px 4px #0008",
    ].join(";");
    shadow.append(outline, label);
    document.documentElement.append(host);
    paintNow();
    setTimeout(() => {
      host.style.opacity = "0.5";
      paintNow();
    }, 700);
    setTimeout(() => {
      host.remove();
      paintNow();
    }, 1200);
  }

  // A short mark on what a hint picked: the target's box and the point that was clicked.
  //
  // It was a CSS transition — fade, a 4% grow and an 18px glow — over 320ms. A pane does not
  // show every frame the page paints: the frame clock drops to its idle rate, and a glow that
  // large makes each frame's damage rect several times the target's. So the fade arrived as
  // one or two arbitrary frames of it, and the mark seemed to break off mid-animation rather
  // than end. Two fixed steps instead, each painted on purpose: full, then half, then gone.
  // Every frame of it is one the pane actually shows, and all of it stays inside the box.
  function showHintFeedback(item) {
    const point = item.nativePoint || {
      x: item.rect.left + item.rect.width / 2,
      y: item.rect.top + item.rect.height / 2,
    };
    const host = document.createElement("div");
    host.id = "__tweb_hint_feedback__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none";
    const shadow = host.attachShadow({ mode: "open" });
    const outline = document.createElement("div");
    outline.style.cssText = [
      "position:fixed", `left:${Math.max(0, item.rect.left - 2)}px`, `top:${Math.max(0, item.rect.top - 2)}px`,
      `width:${Math.max(8, item.rect.width + 4)}px`, `height:${Math.max(8, item.rect.height + 4)}px`,
      "box-sizing:border-box", "border:2px solid #fdd663", "border-radius:4px", "background:#fdd66326",
      "box-shadow:0 0 0 1px #0009",
    ].join(";");
    const dot = document.createElement("div");
    dot.style.cssText = [
      "position:fixed", `left:${point.x - 4}px`, `top:${point.y - 4}px`, "width:8px", "height:8px",
      "box-sizing:border-box", "border-radius:50%", "background:#fdd663", "box-shadow:0 0 0 1px #000b",
    ].join(";");
    shadow.append(outline, dot);
    document.documentElement.append(host);
    paintNow();
    setTimeout(() => {
      host.style.opacity = "0.45";
      paintNow();
    }, 200);
    setTimeout(() => {
      host.remove();
      paintNow();
    }, 300);
  }

  // A video's control bar is hover-gated, so hints collected on an idle page
  // would miss it entirely. Park the pointer over the largest video: the site
  // then paints its own controls, and the hints land on the very buttons the
  // user sees rather than on a lookalike overlay of ours.
  function mediaHoverPoints() {
    const videos = [...document.querySelectorAll("video")]
      .map((media) => ({ media, rect: visibleRect(media) }))
      .filter((item) => item.rect && item.rect.width >= 160 && item.rect.height >= 70);
    videos.sort((left, right) =>
      right.rect.width * right.rect.height - left.rect.width * left.rect.height);
    return videos.map(({ media, rect }) => ({
      media,
      // Aim low in the frame: that is where control bars live, and it keeps the
      // pointer off click-to-pause surfaces in the middle.
      point: { x: rect.left + rect.width / 2, y: rect.bottom - Math.min(40, rect.height * 0.1) },
    }));
  }

  // Players hide their controls a few seconds after the pointer stops moving,
  // which would leave hint badges floating over an empty frame. Keep nudging
  // until the picker closes.
  function startMediaHoverLoop(points) {
    stopMediaHover();
    if (points.length) mediaHoverTimer = setInterval(() => nudgeMediaPointer(points), 700);
  }

  function nudgeMediaPointer(points) {
    // A pointer that never moves reads as idle, so alternate by a pixel.
    mediaHoverNudge = mediaHoverNudge ? 0 : 1;
    for (const { media, point } of points) {
      const moved = { x: point.x + mediaHoverNudge, y: point.y };
      for (const type of ["mouseover", "mousemove"]) {
        media.dispatchEvent(new MouseEvent(type, {
          bubbles: true, clientX: moved.x, clientY: moved.y,
        }));
      }
    }
    // There is only one cursor: it goes to the largest video.
    const [primary] = points;
    if (primary) {
      send("native-hover", topViewportPoint({
        x: primary.point.x + mediaHoverNudge,
        y: primary.point.y,
      }));
    }
  }

  function stopMediaHover() {
    if (mediaHoverTimer) clearInterval(mediaHoverTimer);
    mediaHoverTimer = null;
  }

  // "0" alone reads as a malfunction. Say which kind of target came up empty, and
  // stay up long enough to be read.
  const emptyPickerReason = {
    hint: "no clickable target",
    visual: "no text·link·image·scroll area",
    inspect: "no target",
    copy: "nothing to copy",
    command: "no command to run",
  };

  // `space` shares one round of labels out between every frame drawing badges at once:
  // `{ offset, total }`, where this frame's targets number from `offset` in a space of
  // `total`. Absent, this frame is the only one hinting and numbers from zero — which is
  // every picker but `f`.
  // A `v` badge's colour says what picking it will do, before the label is typed: text is
  // selected (yellow), a link is followed or copied (blue), an image is saved or copied (pink),
  // an editable takes the caret (green, the insert-mode colour of the mode label), and an area
  // takes the scroll keys (teal), a video or audio takes the media keys (orange), and anything
  // else `f` would click is pointed at, and clicked on Enter (purple). `f` badges have no kind
  // and stay yellow.
  const BADGE_COLORS = {
    text: { fill: "#ffd75f", border: "#9b6b00" },
    link: { fill: "#8ab4f8", border: "#1a5fb4" },
    image: { fill: "#f6aed1", border: "#a3386c" },
    editable: { fill: "#81c995", border: "#1e7a3a" },
    scroll: { fill: "#64ffda", border: "#00796b" },
    media: { fill: "#fcad70", border: "#b45309" },
    control: { fill: "#c58af9", border: "#7b1fa2" },
  };
  function badgeColors(target) {
    return BADGE_COLORS[target.kind] || BADGE_COLORS.text;
  }

  // The colours meant nothing to anyone who had not read the `?` panel, and that panel is
  // closed while the badges are up. So a `v` round carries its own key, in the corner across
  // from the mode label, for as long as the badges are on screen.
  const BADGE_LEGEND = [["text", "text"], ["link", "link"], ["image", "image"],
    ["editable", "edit"], ["scroll", "scroll area"], ["media", "media"], ["control", "control"]];
  function badgeLegend() {
    const legend = document.createElement("div");
    legend.style.cssText = [
      "position:fixed", "left:5px", "bottom:5px", "display:flex", "gap:6px", "padding:2px 6px",
      "border:1px solid #fdd66366", "border-radius:4px", "background:#111d", "color:#e8eaed",
      "box-shadow:0 1px 4px #0007", "font:11px/16px ui-monospace,SFMono-Regular,Menlo,monospace",
    ].join(";");
    for (const [kind, name] of BADGE_LEGEND) {
      const entry = document.createElement("span");
      const swatch = document.createElement("span");
      swatch.style.cssText = `display:inline-block;width:9px;height:9px;margin-right:3px;border-radius:2px;background:${BADGE_COLORS[kind].fill}`;
      entry.append(swatch, name);
      legend.append(entry);
    }
    return legend;
  }

  // `shown` is the mode the indicator names; a shared `v` round runs as a "hint" picker (that is
  // what routes typed labels to every frame) but should read V, not H.
  function startPicker(targets, mode, onPick, space = null, shown = mode) {
    cancelTransient(false);
    if (targets.length === 0) {
      // A frame with nothing to hint must not report "0 hints" over a round where another
      // frame does have some: the mode line belongs to the round, not to this frame.
      if (!space) {
        setMode(mode, emptyPickerReason[mode] || "0");
        setTimeout(normalMode, 1100);
      }
      return;
    }
    // Never more badges than the block this frame was given, whatever the caller passed.
    if (space && Number.isFinite(space.count)) targets = targets.slice(0, space.count);
    const offset = space ? space.offset : 0;
    const total = space ? space.total : targets.length;
    const labels = Array.from({ length: targets.length }, (_, i) => hintLabel(offset + i, total));
    const host = document.createElement("div");
    host.id = "__tweb_picker__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483646;pointer-events:none";
    const shadow = host.attachShadow({ mode: "open" });
    const items = targets.map((target, index) => {
      const badge = document.createElement("span");
      // A scroll area is a big panel whose top-left corner is where its first paragraph's badge
      // sits, so its own badge goes to the top-right, and in teal: the colour says "this picks
      // an area to scroll", not "this picks content".
      const area = target.kind === "scroll";
      const badgeLeft = target.mediaControl ? target.nativePoint.x - 10
        : area ? target.rect.left + target.rect.width - 8 * labels[index].length - 14 : target.rect.left;
      const badgeTop = target.mediaControl ? target.nativePoint.y - 39 : target.rect.top;
      badge.textContent = labels[index];
      badge.style.cssText = [
        "position:fixed", `left:${Math.max(0, badgeLeft)}px`, `top:${Math.max(0, badgeTop)}px`,
        "padding:1px 4px", `border:1px solid ${badgeColors(target).border}`, "border-radius:3px",
        `background:${badgeColors(target).fill}`,
        "color:#161616", "box-shadow:0 1px 4px #0008", "font:700 12px/1.25 ui-monospace,SFMono-Regular,Menlo,monospace",
      ].join(";");
      // A grid cell's badge alone does not say how far its cell reaches; a faint edge does.
      let edge = null;
      if (target.gridCell) {
        edge = document.createElement("div");
        edge.style.cssText = [
          "position:fixed", `left:${target.rect.left}px`, `top:${target.rect.top}px`,
          `width:${target.rect.width}px`, `height:${target.rect.height}px`,
          "box-sizing:border-box", "border:1px dashed #fdd66366",
        ].join(";");
        shadow.append(edge);
      }
      shadow.append(badge);
      const anchor = target.element.getBoundingClientRect();
      return {
        ...target, label: labels[index], badge, edge,
        track: { left: anchor.left, top: anchor.top, badgeLeft, badgeTop, dx: 0, dy: 0, hidden: false },
      };
    });
    // Only the top frame draws it: in a shared round every frame has a picker of its own.
    if (shown === "visual" && topFrame) shadow.append(badgeLegend());
    document.documentElement.append(host);
    paintNow();
    pickerState = { host, items, typed: "", mode, onPick, shared: Boolean(space), round: space?.round };
    pickerState.trackFrame = requestAnimationFrame(trackBadges);
    setMode(shown, `${space ? space.total : targets.length}`);
  }

  // Badges follow their targets while the round is open.
  //
  // A badge is drawn where its target was when the round began, but a pick clicks where the target
  // is NOW — `hintClickPoint` measures it again. A page that moves in between left the two apart:
  // the user read a label off one card and the click landed on whichever element had been there
  // first. Measured on YouTube: after Back the grid settles 56px up 0.7-0.9s later, exactly when a
  // user presses `f` on the page they came back to. Moving the badge with its element keeps what
  // the user reads and what the pick clicks the same thing.
  //
  // One getBoundingClientRect per target per frame, and only while a round is open.
  function trackBadges() {
    const state = pickerState;
    if (!state) return;
    for (const item of state.items) {
      const { track, badge } = item;
      const now = item.element.isConnected ? item.element.getBoundingClientRect() : null;
      // Gone, or collapsed to nothing: there is no longer anything under the label to pick.
      const visible = Boolean(now && (now.width || now.height));
      // Written only on a change: a style write every frame would keep the page repainting, and
      // every repaint is a frame sent to the terminal.
      if (visible === track.hidden) {
        track.hidden = !visible;
        badge.style.visibility = visible ? "" : "hidden";
      }
      if (!visible) continue;
      const dx = Math.round(now.left - track.left);
      const dy = Math.round(now.top - track.top);
      if (dx === track.dx && dy === track.dy) continue;
      track.dx = dx;
      track.dy = dy;
      badge.style.left = `${Math.max(0, track.badgeLeft + dx)}px`;
      badge.style.top = `${Math.max(0, track.badgeTop + dy)}px`;
    }
    state.trackFrame = requestAnimationFrame(trackBadges);
  }

  function updatePicker() {
    if (!pickerState) return;
    const matches = pickerState.items.filter((item) => item.label.startsWith(pickerState.typed));
    for (const item of pickerState.items) {
      item.badge.style.display = matches.includes(item) ? "block" : "none";
      if (item.edge) item.edge.style.display = matches.includes(item) ? "block" : "none";
      item.badge.style.opacity = item.label === pickerState.typed ? "1" : ".9";
    }
    const exact = matches.find((item) => item.label === pickerState.typed);
    // A unique prefix is a pick only when this frame holds every label. In a shared round it
    // is unique HERE, not in the round: an ad frame holding the single label `aa` saw `a` match
    // once and clicked, ending the round before the page's own `aj` could be typed — every
    // label sharing a first letter with an ad's was unreachable.
    const uniquePrefix = !pickerState.shared && matches.length === 1 && pickerState.typed.length > 0;
    if (exact || uniquePrefix) {
      const selected = exact || matches[0];
      const onPick = pickerState.onPick;
      showHintFeedback(selected);
      // The pick itself ends the round (`hint-done`), so this is not a loss.
      cancelPicker(false, false);
      onPick(selected);
    } else if (matches.length === 0) {
      // In a shared round, "no match here" is the ordinary case: the label being typed
      // belongs to another frame's block, and this frame simply has nothing lit. Cancelling
      // on it would tear this frame's badges down mid-round — the engine ends the round for
      // everyone when NO frame matches, which is the only party that can know that.
      if (pickerState.shared) {
        // Says WHICH prefix missed: misses for an earlier keystroke can arrive after the next
        // one was typed, and counting those against it would end a round that still has a match.
        send("hint-miss", { typed: pickerState.typed });
        return;
      }
      cancelPicker();
    }
  }

  function handlePickerKey(event, key) {
    if (!pickerState) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (key === "Escape") {
      cancelPicker();
      return true;
    }
    if (key === "Backspace") {
      pickerState.typed = pickerState.typed.slice(0, -1);
      updatePicker();
      return true;
    }
    const lower = key.toLowerCase();
    if (lower.length === 1 && hintAlphabet.includes(lower)) {
      pickerState.typed += lower;
      updatePicker();
    }
    return true;
  }

  function performMediaControl(item) {
    const media = item.element;
    if (!(isTag(media, "video", "audio"))) return false;
    if (item.mediaControl === "play") {
      if (media.paused) void media.play().catch(() => {});
      else media.pause();
      return true;
    }
    if (item.mediaControl === "mute") {
      media.muted = !media.muted;
      return true;
    }
    if (item.mediaControl === "fullscreen") {
      if (document.fullscreenElement) void document.exitFullscreen?.();
      else void media.requestFullscreen?.();
      return true;
    }
    return false;
  }

  function topViewportPoint(point) {
    let x = point.x;
    let y = point.y;
    let frameWindow = window;
    try {
      while (frameWindow !== frameWindow.top) {
        const frame = frameWindow.frameElement;
        if (!(isElement(frame))) break;
        const rect = frame.getBoundingClientRect();
        x += rect.left;
        y += rect.top;
        frameWindow = frameWindow.parent;
      }
      if (frameWindow === frameWindow.top) return { x, y };
    } catch (_) {}
    // The walk hit a cross-origin boundary, where `frameElement` throws — and a sum that
    // stopped part way up is worse than no sum at all, because it looks like an answer.
    // `resolvedFrameOffset` is this frame's absolute position as the parent reported it,
    // so it replaces the walk rather than continuing it.
    return resolvedFrameOffset
      ? { x: point.x + resolvedFrameOffset.x, y: point.y + resolvedFrameOffset.y }
      : { x: point.x, y: point.y };
  }

  function hintClickPoint(item) {
    if ((item.mediaControl || item.declared) && item.nativePoint) return topViewportPoint(item.nativePoint);
    const rect = visibleRect(item.element) || item.rect;
    return topViewportPoint(reachablePoint(item.element, rect, item.rect));
  }

  // A point inside `rect` where a click reaches `element`: its centre, unless something else now
  // sits on top of the centre.
  //
  // `reachableAt` drops a covered target when the round is collected, but the page keeps going
  // while the user types the label. A hover preview that grows over its neighbours, a toast or a
  // sticky bar sliding in covers the centre after the badge was drawn, and the native click went
  // to whatever was on top. A target that is still reachable somewhere inside its box is clicked
  // there instead; one that is covered everywhere keeps the centre, which is what it did before.
  const REACH_RATIOS = [[.5, .5], [.25, .5], [.75, .5], [.5, .25], [.5, .75],
    [.15, .15], [.85, .15], [.15, .85], [.85, .85]];
  //
  // `strip` is the part of the box the hint round placed a partly covered target on
  // (`clickableRect`); it is searched too when none of the box's own probe points reach.
  function reachablePoint(element, rect, strip) {
    const centre = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    const document_ = element.ownerDocument;
    if (typeof document_?.elementFromPoint !== "function") return centre;
    const offset = frameOffset(element);
    for (const box of strip && strip !== rect ? [rect, strip] : [rect]) {
      for (const [rx, ry] of REACH_RATIOS) {
        const x = Math.max(0, Math.min(innerWidth - 1, box.left + box.width * rx));
        const y = Math.max(0, Math.min(innerHeight - 1, box.top + box.height * ry));
        const hit = document_.elementFromPoint(x - offset.x, y - offset.y);
        if (hit && (composedSelfOrAncestor(hit, element) || element.contains(hit))) return { x, y };
      }
    }
    return centre;
  }

  // --- caret reporting ---
  //
  // Korean (and any IME) composition happens in the terminal emulator, which
  // paints the in-progress syllable at the *terminal* cursor. That cursor sits
  // at the pane origin, so the composition appears in the wrong place — and
  // under the browser image. Report where the web caret is and let the main
  // process park the terminal cursor there.
  //
  // PTY에는 조합 중인 글자나 조합 시작 신호가 오지 않는다. 페이지에 레이어를
  // 그리면 평소에도 글자가 흐려질 수 있으므로 터미널 커서 위치만 보고한다.
  let lastCaretReport = "";
  let cellMetrics = null;

  // Where composition should appear, in cell-grid coordinates: the page image fills
  // the pane's cell box exactly, so CSS (0,0) is the grid origin.
  function imeSlotPosition(caret) {
    const cell = cellMetrics;
    if (!cell || !(cell.width > 0) || !(cell.height > 0) || !topFrame) return null;
    const columns = Math.max(1, cell.columns || 3);
    const width = Math.min(columns * cell.width, innerWidth);
    // Past the caret, never on it: the character before the caret keeps its pixels.
    let left = Math.ceil(caret.x / cell.width) * cell.width;
    // The cell whose middle is nearest the caret's — page line boxes are routinely
    // taller than a cell, and picking by top edge drifts a row on those.
    const middle = caret.y + (caret.height || cell.height) / 2;
    const lastRow = Math.max(0, Math.floor((innerHeight - cell.height) / cell.height) * cell.height);
    let top = Math.min(lastRow,
      Math.max(0, Math.round((middle - cell.height / 2) / cell.height) * cell.height));
    if (left + width > innerWidth) {
      // Never move the slot backward over text on the caret's line. Prefer the next
      // terminal row; at the bottom edge use the previous one instead.
      top = top + cell.height <= lastRow ? top + cell.height : Math.max(0, top - cell.height);
      left = 0;
    }
    return { x: left, y: top, height: cell.height };
  }

  // The box of the character a collapsed range sits in front of.
  function firstCharacterRect(range) {
    const owner = range.startContainer?.ownerDocument || document;
    let node = range.startContainer;
    let offset = range.startOffset;
    // Walk down to a text node. An element container's offset indexes its children, so
    // it points at the child the caret precedes.
    while (node && node.nodeType !== Node.TEXT_NODE && node.childNodes?.length) {
      node = node.childNodes[Math.min(offset, node.childNodes.length - 1)];
      offset = 0;
    }
    if (!node || node.nodeType !== Node.TEXT_NODE || !node.nodeValue?.length) return null;
    const start = Math.min(offset, node.nodeValue.length - 1);
    try {
      const probe = owner.createRange();
      probe.setStart(node, start);
      probe.setEnd(node, start + 1);
      const box = probe.getBoundingClientRect();
      return box.width || box.height ? box : null;
    } catch (_) {
      return null;
    }
  }

  /// The advance width of `text` under `computed`, as the browser itself lays it out.
  ///
  /// A detached span reused across calls: this runs on every caret report, and creating and
  /// dropping an element per keystroke is measurable where a style write is not. It is inserted
  /// into `documentElement` rather than the focused field's parent so no page layout depends on
  /// it, and `visibility:hidden` keeps it off screen while still being measured — `display:none`
  /// would give a zero-width box.
  ///
  /// Deliberately NOT in the document's flow or find surface: it is a bare span with no text
  /// nodes the user can reach, removed on the first report that does not need it.
  let caretMirror = null;

  function measuredTextWidth(text, computed) {
    if (!text) return 0;
    if (!caretMirror?.isConnected) {
      caretMirror = document.createElement("span");
      document.documentElement.append(caretMirror);
    }
    caretMirror.style.cssText = "position:fixed;top:0;left:0;visibility:hidden;"
      + "white-space:pre;pointer-events:none;z-index:-1";
    // Every property that changes an advance width. The font shorthand covers family, size,
    // weight, style and variant; the rest are the ones it cannot express.
    for (const property of ["font", "letterSpacing", "wordSpacing", "textTransform",
      "fontKerning", "fontFeatureSettings", "fontVariantLigatures", "textRendering"]) {
      const value = computed[property];
      if (value) caretMirror.style[property] = value;
    }
    caretMirror.textContent = text;
    const width = caretMirror.getBoundingClientRect().width;
    // Emptied after measuring. `visibility:hidden` already keeps the mirror out of Chromium's
    // find — measured on a page with one "zebra": the mirror holding "zebra" hidden still
    // reported 1 match, and the same mirror without the hiding reported 2. So this is not what
    // stops the text being findable; the hiding is.
    //
    // It is cleared anyway because the mirror holds a copy of whatever is in a focused field,
    // passwords included, and leaving that in the DOM between keystrokes is a copy of it
    // sitting where any page script can read it. `getBoundingClientRect` has already forced
    // the layout the measurement needs, so clearing afterwards costs nothing.
    caretMirror.textContent = "";
    return width;
  }

  function caretPoint() {
    // The visual caret has a terminal cursor of its own no longer. It used to be parked
    // there, but the terminal can only put it on a cell edge while the page's yellow bar
    // sits on the exact character — so the two stood a few pixels apart and read as two
    // cursors that disagree. Nothing is ever composed at a visual caret, so the terminal
    // cursor has no job there; the bar is the caret.
    if (visualState?.caret) return null;
    const element = activeElement();
    if (!isEditable(element) || isTag(element, "select")) return null;
    const box = element.getBoundingClientRect();
    // Offscreen in EITHER axis, not just vertically. A hidden field parked at
    // `left:-9999px` is one of the commonest ways a page holds focus for a search overlay
    // or a paste target, and reporting its caret put the terminal cursor at the pane's
    // edge — sitting in the middle of a heading, where nothing can be typed.
    if (!box.width || !box.height) return null;
    if (box.bottom <= 0 || box.top >= innerHeight) return null;
    if (box.right <= 0 || box.left >= innerWidth) return null;
    // A field can also be present and laid out while being invisible — `opacity:0` over a
    // real position, `visibility:hidden` on an ancestor. `checkVisibility` answers both,
    // and is guarded because it is newer than the oldest engine this preload runs in.
    if (typeof element.checkVisibility === "function"
      && !element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
      return null;
    }
    // A 1x1 field is a focus trap, not somewhere a person types.
    if (box.width < 2 || box.height < 2) return null;

    const computed = getComputedStyle(element);
    let x = box.left + (parseFloat(computed.paddingLeft) || 0) + 1;
    let y = box.top + (parseFloat(computed.paddingTop) || 0) + 1;
    let height = Math.max(12, parseFloat(computed.lineHeight)
      || (parseFloat(computed.fontSize) || 13) * 1.25);

    try {
      if (isTag(element, "input")) {
        const before = element.value.slice(0, element.selectionStart ?? element.value.length);
        // Measured with a DOM mirror rather than canvas `measureText`, and the difference is
        // not a rounding one. `measureText` applies the FONT and nothing else: it ignores
        // `letter-spacing` and `text-transform` outright. Measured on Electron 43.2.0 against
        // the browser's own advance width for "asfasdf":
        //
        //   plain                    canvas 42.98   dom 42.98   drift  0.01
        //   letter-spacing: 1px      canvas 42.98   dom 49.98   drift  7.01
        //   letter-spacing: 0.08em   canvas 42.98   dom 50.45   drift  7.48
        //   text-transform: upper    canvas 42.98   dom 60.75   drift 17.77
        //   20px + letter-spacing 2  canvas 64.48   dom 78.48   drift 14.00
        //
        // font-weight, font-stretch, font-variant and word-spacing all agree, so the
        // shorthand was doing its job — these two are simply outside what a canvas font can
        // express. Reported as the terminal cursor landing five characters short of the real
        // caret in a search box: seven characters at 1px of tracking is seven pixels, which is
        // half a glyph each.
        //
        // The mirror is the same technique the textarea branch below already uses, and it is
        // the browser's own layout rather than a model of it — so a property nobody thought of
        // cannot drift it either.
        x += measuredTextWidth(before, computed) - element.scrollLeft;
        y = box.top + Math.max(1, (box.height - height) / 2);
      } else if (isTag(element, "textarea")) {
        // Measure with a mirror: a textarea gives no caret rect of its own.
        const mirror = document.createElement("div");
        mirror.style.cssText = "position:fixed;visibility:hidden;white-space:pre-wrap;"
          + `overflow-wrap:break-word;top:${box.top}px;left:${box.left}px`;
        for (const property of ["font", "letterSpacing", "lineHeight", "padding", "border", "boxSizing", "width"]) {
          mirror.style[property] = computed[property];
        }
        mirror.textContent = element.value.slice(0, element.selectionStart ?? 0);
        const marker = document.createElement("span");
        marker.textContent = "​";
        mirror.append(marker);
        document.documentElement.append(mirror);
        const markerBox = marker.getBoundingClientRect();
        x = markerBox.left - element.scrollLeft;
        y = markerBox.top - element.scrollTop;
        mirror.remove();
      } else if (element.isContentEditable) {
        const box = contentEditableCaretBox();
        if (box) {
          // A long editor keeps focus while its caret scrolls out of view (PageDown, the wheel):
          // the cursor is then nowhere on screen, and clamping it below put it on the pane's top
          // or bottom edge, over text the caret is not in.
          if (box.top + (box.height || 0) <= 0 || box.top >= innerHeight) return null;
          x = box.left;
          y = box.top;
          height = box.height || height;
        }
      }
    } catch (_) {
      // Fall back to the element's own origin.
    }
    return {
      x: Math.max(0, Math.min(innerWidth - 1, x)),
      y: Math.max(0, Math.min(innerHeight - 1, y)),
      height,
    };
  }

  // Where the caret of a contenteditable is, in this frame's viewport, or null.
  //
  // A collapsed range has no box of its own in the places a caret most often sits: on an empty
  // line (`<div><br></div>`, the line Enter just made) and between two elements, Chrome answers
  // all zeros. Treating that as "no caret" sent the terminal cursor to the editor's top-left
  // corner after every Enter — measured: the true caret at (36,54), the cursor at (20,20). So the
  // box is asked of what sits at the caret instead: the character after it, else the one before
  // it (its right edge), else the element there — the `<br>` that holds an empty line open.
  function contentEditableCaretBox() {
    const selection = getSelection();
    if (!selection?.rangeCount) return null;
    const range = selection.getRangeAt(0).cloneRange();
    range.collapse(true);
    const usable = (rect) => rect && (rect.width || rect.height) ? rect : null;
    const direct = usable(range.getClientRects()[0]) || usable(range.getBoundingClientRect());
    if (direct) return { left: direct.left, top: direct.top, height: direct.height };
    const node = range.startContainer;
    const offset = range.startOffset;
    if (node.nodeType === Node.TEXT_NODE) {
      const probe = document.createRange();
      if (offset < node.length) {
        probe.setStart(node, offset);
        probe.setEnd(node, offset + 1);
        const after = usable(probe.getClientRects()[0]);
        if (after) return { left: after.left, top: after.top, height: after.height };
      }
      if (offset > 0) {
        probe.setStart(node, offset - 1);
        probe.setEnd(node, offset);
        const before = usable(probe.getClientRects()[0]);
        if (before) return { left: before.right, top: before.top, height: before.height };
      }
      return null;
    }
    // At the end of an element whose last child is text — where `selectNodeContents` and a
    // click past the last line leave the caret — the box is that text's last character's right
    // edge, not the element's: the element's box put the cursor at its top-left corner.
    const before = node.childNodes[offset - 1];
    if (!node.childNodes[offset] && before?.nodeType === Node.TEXT_NODE && before.length) {
      const probe = document.createRange();
      probe.setStart(before, before.length - 1);
      probe.setEnd(before, before.length);
      const last = usable(probe.getClientRects()[0]);
      if (last) return { left: last.right, top: last.top, height: last.height };
    }
    const child = node.childNodes[offset] || before || node;
    const target = child.nodeType === Node.ELEMENT_NODE ? child : child.parentElement;
    const rect = usable(target?.getClientRects()[0]) || usable(target?.getBoundingClientRect());
    if (!rect) return null;
    // A `<br>` or an empty block: its left edge is where the next character goes.
    const lineHeight = parseFloat(getComputedStyle(target).lineHeight);
    return { left: rect.left, top: rect.top, height: Number.isFinite(lineHeight) ? lineHeight : rect.height };
  }

  // 끝에서 입력할 때만 조합 위치를 빈 셀로 옮긴다. 본문 중간이나 선택 영역에서
  // 편집할 때는 웹 커서가 가리키는 위치를 따른다.
  function caretAtContentEnd() {
    const element = activeElement();
    if (!isElement(element)) return false;
    if (isTag(element, "input", "textarea")) {
      const value = element.value ?? "";
      const start = element.selectionStart ?? value.length;
      // Shift+Home 뒤에도 selectionEnd는 값의 끝에 있으므로 선택 범위를 먼저 확인한다.
      if ((element.selectionEnd ?? start) !== start) return false;
      if (!value) return false;
      return !value.slice(start).trim();
    }
    if (!element.isContentEditable) return false;
    // 입력할 때마다 실행되므로 레이아웃을 강제하는 innerText 호출을 피한다.
    if (!element.textContent?.trim()) return false;
    const selection = getSelection();
    if (!selection?.rangeCount) return true;
    if (!selection.isCollapsed) return false;
    try {
      const after = selection.getRangeAt(0).cloneRange();
      after.collapse(false);
      after.setEndAfter(element);
      return !after.toString().trim();
    } catch (_) {
      // Range를 만들 수 없는 편집기의 기존 조합 위치를 유지한다.
      return true;
    }
  }

  function reportCaret() {
    if (!topFrame && !document.hasFocus()) return;
    const caret = caretPoint();
    let point = caret ? { ...topViewportPoint(caret), height: caret.height } : null;
    if (point && caretAtContentEnd()) point = imeSlotPosition(point) ?? point;
    // The page keeps its own caret. The terminal cursor parked here is hidden
    // (terminal-caret.cjs), so there is one caret — the field's, at the exact pixel and in its
    // own colour — and the terminal draws only a composition in progress.
    const report = point ? `${Math.round(point.x)},${Math.round(point.y)},${Math.round(point.height)}` : "";
    if (report === lastCaretReport) return;
    lastCaretReport = report;
    send("caret", point);
  }

  // Suggestion panels and popovers close on Escape, but in shortcuts mode every
  // key reaches the page as a synthetic event, and sites like Google ignore
  // untrusted input. Ask the main process for a real Escape instead. Clicking an
  // inert spot was the other option, but pages built on delegated handlers
  // (jsaction and friends) have no inert spot to click.
  // Focus must still be on the field when the page sees Escape — that is the
  // state a suggestion panel closes from — so the blur happens afterwards.
  function dismissPageOverlay() {
    passThroughEscape = true;
    clearTimeout(passThroughEscapeTimer);
    // If the engine never delivers the key — an engine without a native-escape
    // handler, or a dropped event — still release focus so Escape is not a no-op.
    passThroughEscapeTimer = setTimeout(() => {
      if (!passThroughEscape) return;
      passThroughEscape = false;
      activeElement()?.blur?.();
      normalMode();
    }, 500);
    send("native-escape");
    return true;
  }

  // `f` hints every frame at once, so the round is opened by the engine rather than here.
  //
  // A frame can only collect its OWN targets — a cross-origin frame's contents are
  // unreachable from the parent by construction, which is why an embedded app used to be
  // hinted as one badge over the whole panel and took a second `f` to get inside. Every
  // frame draws its own badges instead, and the only thing that has to be agreed between
  // them is the labels: the engine asks each frame how many targets it has, adds them up,
  // and hands each one the offset to number from.
  //
  // `newTab` is remembered here because the engine's reply carries only the label space.
  let pendingHintNewTab = false;
  // The targets this frame reported to the engine. The round's labels are shared out by those
  // counts, so the badges have to be drawn over exactly this list: collecting again when the
  // reply arrives can find more — a hover reveals a video's control bar, a late script adds a
  // button — and the extra badges run on into the NEXT frame's block. Two frames then wear the
  // same label and whichever answers first takes the click. Measured on dogdrip.net: the page
  // reported 40 and drew 41, an ad frame drew the 41st label too, and typing it clicked the
  // ad's position instead of the link.
  let pendingHintTargets = null;
  // What the shared round is picking: links and controls (`f`), or content and areas (`v`).
  let pendingRoundKind = "hints";
  // The kind a copy round picks (`startCopyRound`): image, image-src, code or link.
  let pendingCopyTarget = null;

  function startHints(newTab) {
    // Refresh where we are before any of these badges can be picked. The badges
    // themselves are drawn in this frame's own coordinates and need no answer; only the
    // click point does, and that is a keystroke away — long enough for the reply.
    requestFrameOffset();
    pendingHintNewTab = newTab;
    pendingRoundKind = "hints";
    pendingHintTargets = hintTargets();
    send("hint-round", { count: pendingHintTargets.length });
  }

  // `v` as a round shared by every frame, like `f`. Each frame can only collect its own
  // targets — a cross-origin frame's contents are unreachable from its parent — so a `v` run in
  // the top frame alone offered nothing inside an embedded document: on a claude.ai artifact the
  // whole text body sits in a cross-origin frame and `v` showed only the toolbar.
  function startVisualRound() {
    // In visual mode with a caret, `v` starts a selection there — it is not a new pick. The
    // round still gets this frame's answer, an empty one, so it does not wait on it.
    if (visualState?.caret) {
      selectFromCaret();
      send("hint-round", { count: 0 });
      return;
    }
    requestFrameOffset();
    pendingRoundKind = "visual";
    pendingHintTargets = visualTargets();
    send("hint-round", { count: pendingHintTargets.length });
  }

  // A `v` pick. An editable is what a person picks in order to type into it, so it is clicked —
  // a real click focuses it in whichever frame it lives and puts the caret where it was aimed,
  // which is the one thing that makes the following keys reach it. Everything else enters visual
  // mode as before.
  function pickVisualTarget(item) {
    send("hint-done");
    if (item.kind === "editable") {
      send("native-click", editableClickPoint(item));
      return;
    }
    enterVisual(item);
  }

  // Where to click to start typing in a picked editable. A block inside an editor is clicked
  // just inside its first character, so the caret lands at the start of that paragraph — the
  // block's centre put it somewhere in the middle of a sentence. A field or an editor host keeps
  // the centre, which is where its own caret logic expects a click.
  function editableClickPoint(item) {
    const element = item.element;
    if (element.matches(EDITOR_BLOCKS) && element.isContentEditable) {
      // The first line box of the first visible text, not of the range over the whole block: that
      // range's rects include the border box of an element inside it — the `<p>` in a list item —
      // which spans every line, so its middle was the second line, and the caret landed there.
      const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.data.trim()) continue;
        const range = element.ownerDocument.createRange();
        range.selectNodeContents(node);
        const first = [...range.getClientRects()].find((rect) => rect.width > 0 && rect.height > 0);
        if (first) return topViewportPoint({ x: first.left + 1, y: first.top + first.height / 2 });
      }
    }
    return hintClickPoint(item);
  }

  // The engine's reply: this frame's share of the round. Every frame that answered gets one,
  // including the ones with nothing to hint — they draw nothing and simply hold no labels.
  function drawHints(space) {
    const newTab = pendingHintNewTab;
    const counted = space ? pendingHintTargets : null;
    pendingHintTargets = null;
    if (pendingRoundKind === "copy") {
      pendingRoundKind = "hints";
      drawCopyHints(space, counted);
      return;
    }
    if (pendingRoundKind === "visual") {
      pendingRoundKind = "hints";
      // "hint" is the shared picker's mode either way: it is what routes typed labels through
      // the engine to every frame. Only the targets and what a pick does differ.
      const targets = counted ? counted.filter((target) => target.element.isConnected) : visualTargets();
      // Show the players' own control bars while the labels are up, as `f` does. Never
      // re-collected: the targets are the ones this frame reported for the shared round.
      const players = mediaHoverPoints();
      if (players.length) nudgeMediaPointer(players);
      startPicker(targets, "hint", pickVisualTarget, space, "visual");
      startMediaHoverLoop(players);
      return;
    }
    const points = mediaHoverPoints();
    const onPick = (item) => {
      const link = item.element.closest("a[href]");
      // A grid cell is a region, not a target: the round ends here and the cell is narrowed.
      if (item.gridCell) {
        send("hint-done");
        startGridRefine(item);
        return;
      }
      if (newTab && link?.href) send("new-tab", link.href);
      else if (performMediaControl(item)) {}
      // The element itself, not one of its buttons: hold it for the media keys, as `v` does.
      else if (!item.mediaControl && isMediaElement(item.element)) {
        send("hint-done");
        holdMedia(item);
        return;
      }
      else send("native-click", item.doubleClick ? { ...hintClickPoint(item), count: 2 } : hintClickPoint(item));
      send("hint-done");
      normalMode();
    };
    const collect = () => {
      const targets = counted ? counted.filter((target) => target.element.isConnected) : hintTargets();
      startPicker(targets, "hint", onPick, space);
      // Start the loop only now: startPicker cancels transient state first, and
      // that cancellation is what stops a previously running hover loop.
      startMediaHoverLoop(points);
    };

    if (points.length) nudgeMediaPointer(points);
    // Draw hints immediately — waiting on the control bar to animate in makes `f`
    // feel unresponsive and invites a second press. A revealed bar adds targets a
    // moment later, so re-collect once, and only while nothing has been typed.
    //
    // Not re-collected during a shared round: a frame that found more targets would need a
    // wider block, and widening one frame's block renumbers every frame after it.
    collect();
    if (space || points.length === 0) return;
    setTimeout(() => {
      if (!pickerState || pickerState.mode !== "hint" || pickerState.typed) return;
      if (hintTargets().length === pickerState.items.length) return;
      collect();
    }, 220);
  }

  // --- agent bridge ---
  //
  // Agents drive the very page the user is watching, so refs reuse the labels
  // the `f` hint overlay paints. `@a` for the agent is the badge the human sees
  // as "a", which makes hand-off in either direction free of translation.
  let agentTargets = new Map();

  const agentInputRoles = {
    checkbox: "checkbox", radio: "radio", button: "button", submit: "button",
    reset: "button", image: "button", range: "slider", file: "file",
    search: "searchbox", email: "textbox", password: "textbox", url: "textbox",
  };

  function agentRole(element, item) {
    if (item?.mediaControl) return `media-${item.mediaControl}`;
    // A target a surface declared (`declaredTargets`) is something to press, not the surface.
    if (item?.declared) return "button";
    const explicit = element.getAttribute?.("role");
    if (explicit) return explicit;
    switch (element.localName) {
      case "a": return element.hasAttribute("href") ? "link" : "generic";
      case "button": case "summary": return "button";
      case "select": return "combobox";
      case "textarea": return "textbox";
      case "video": case "audio": case "canvas": return element.localName;
      case "input":
        return agentInputRoles[(element.getAttribute("type") || "text").toLowerCase()] || "textbox";
      default:
        return element.isContentEditable ? "textbox" : "generic";
    }
  }

  function agentName(element, item) {
    if (item?.mediaControl) return mediaControlPresentation[item.mediaControl]?.label || item.mediaControl;
    if (item?.declared && item.label) return item.label;
    const labelledBy = (element.getAttribute?.("aria-labelledby") || "")
      .split(/\s+/).filter(Boolean)
      .map((id) => document.getElementById(id)?.innerText || "")
      .join(" ").trim();
    const forLabel = ownId(element)
      ? document.querySelector(`label[for="${CSS.escape(ownId(element))}"]`)?.innerText
      : element.closest?.("label")?.innerText;
    const candidates = [
      element.getAttribute?.("aria-label"),
      labelledBy,
      element.getAttribute?.("alt"),
      element.getAttribute?.("placeholder"),
      forLabel,
      element.localName === "input" && /^(button|submit|reset)$/i.test(element.type) ? element.value : "",
      element.innerText,
      element.getAttribute?.("title"),
      element.getAttribute?.("name"),
    ];
    const name = candidates.find((value) => typeof value === "string" && value.trim());
    return (name || "").replace(/\s+/g, " ").trim().slice(0, 120);
  }

  function agentValue(element) {
    if (isTag(element, "select")) return element.value;
    if (isTag(element, "input") || isTag(element, "textarea")) {
      return element.type === "password" ? "" : element.value;
    }
    return element.isContentEditable ? (element.innerText || "").slice(0, 200) : undefined;
  }

  function agentState(element) {
    const state = {};
    if (element.disabled) state.disabled = true;
    if (isTag(element, "input") && /^(checkbox|radio)$/.test(element.type)) {
      state.checked = element.checked;
    }
    for (const attribute of ["aria-expanded", "aria-selected", "aria-checked", "aria-current"]) {
      const value = element.getAttribute?.(attribute);
      if (value) state[attribute.replace("aria-", "")] = value;
    }
    if (element === activeElement()) state.focused = true;
    return state;
  }

  function agentNode(item, ref) {
    const element = item.element;
    const state = agentState(element);
    return {
      ref,
      role: agentRole(element, item),
      name: agentName(element, item),
      tag: element.localName,
      value: agentValue(element),
      href: element.getAttribute?.("href") || undefined,
      selector: cssSelector(element),
      rect: {
        x: Math.round(item.rect.left), y: Math.round(item.rect.top),
        width: Math.round(item.rect.width), height: Math.round(item.rect.height),
      },
      state: Object.keys(state).length ? state : undefined,
    };
  }

  function agentSnapshot(params = {}) {
    const targets = params.mode === "text" ? visualTargets() : interactiveTargets();
    // The agent snapshot is answered by the main frame alone, so it numbers from zero over
    // its own targets — it is not part of a shared round.
    const labels = targets.map((_, index) => hintLabel(index, targets.length));
    agentTargets = new Map(targets.map((target, index) => [labels[index], target]));
    const nodes = targets.map((target, index) => {
      const node = agentNode(target, labels[index]);
      if (params.mode === "text") node.text = (target.element.innerText || "").replace(/\s+/g, " ").trim().slice(0, 400);
      return node;
    });
    return {
      url: location.href,
      title: document.title,
      viewport: { width: innerWidth, height: innerHeight, scrollX: Math.round(scrollX), scrollY: Math.round(scrollY) },
      nodes,
    };
  }

  function agentResolve(ref) {
    const item = agentTargets.get(ref);
    if (!item) throw new Error(`unknown ref @${ref} — run snapshot first`);
    if (!item.element.isConnected) throw new Error(`ref @${ref} is stale — re-run snapshot`);
    return item;
  }

  // React and other frameworks track the value through the prototype setter, so
  // assigning `element.value` directly leaves their state machine behind.
  function agentSetValue(element, value) {
    const prototype = Object.getPrototypeOf(element);
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    if (setter) setter.call(element, value);
    else element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // The actions that change the page, which get a mark on their target (`showAgentMark`). Reads
  // (text, html, attr, describe) do not: they leave the page as it was.
  const MARKED_AGENT_ACTIONS = new Set(["click", "hover", "fill", "focus", "select", "check", "uncheck", "scrollto"]);

  function agentAct(params) {
    const { ref, action, value } = params;
    const item = agentResolve(ref);
    const element = item.element;
    if (MARKED_AGENT_ACTIONS.has(action)) {
      // After a scroll that brings it into view, so the mark is where the element is.
      if (action !== "scrollto") element.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      try { showAgentMark(item, action); } catch (_) { /* a mark is not worth failing the action */ }
    }
    switch (action) {
      case "click":
      case "hover":
        element.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        // Trusted input must come from the main process; hand back the point.
        return { [action]: hintClickPoint(item) };
      case "fill":
        element.focus({ preventScroll: true });
        if (element.isContentEditable) {
          element.textContent = value ?? "";
          element.dispatchEvent(new InputEvent("input", { bubbles: true }));
        } else {
          agentSetValue(element, value ?? "");
        }
        return { value: agentValue(element) };
      case "focus":
        element.focus({ preventScroll: true });
        return { focused: true };
      case "select": {
        if (!(isTag(element, "select"))) throw new Error(`@${ref} is not a <select>`);
        const option = [...element.options].find((candidate) =>
          candidate.value === value || candidate.label === value || candidate.text === value);
        if (!option) throw new Error(`option ${JSON.stringify(value)} not found in @${ref}`);
        element.value = option.value;
        element.dispatchEvent(new Event("change", { bubbles: true }));
        return { value: element.value };
      }
      case "check":
      case "uncheck": {
        if (!(isTag(element, "input"))) throw new Error(`@${ref} is not checkable`);
        const want = action === "check";
        if (element.checked === want) return { checked: want };
        return { click: hintClickPoint(item) };
      }
      case "scrollto":
        element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        return { scrolled: true };
      case "text":
        // A ref to a target a canvas declared reads the text the page gave for it, not the
        // canvas's (empty) DOM text.
        if (item?.declared) return { text: item.text || item.label || "" };
        return { text: (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim() };
      case "html":
        return { html: element.outerHTML };
      case "attr":
        return { [value]: element.getAttribute(value) };
      case "describe":
        return { node: agentNode(item, ref) };
      default:
        throw new Error(`unknown action ${JSON.stringify(action)}`);
    }
  }

  // A box the page actually lays out and shows, wherever it is — `visibleRect` additionally needs
  // it inside the viewport, which is right for a click and wrong for "has it rendered yet".
  function renderedRect(element) {
    if (!isElement(element)) return null;
    const style = ownerView(element).getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return null;
    return [...layoutRects(element, style)].find((rect) => rect.width >= 3 && rect.height >= 3) || null;
  }

  function agentQuery(params) {
    // `rendered` (from `tweb wait --selector`) accepts any match that is laid out and shown, not
    // only the first one and not only inside the viewport: measured on SAP Concur in a narrow
    // pane, the rows rendered below the fold and the wait timed out on "is not visible".
    const element = params.rendered
      ? [...document.querySelectorAll(params.selector)].find((candidate) => renderedRect(candidate))
        || document.querySelector(params.selector)
      : document.querySelector(params.selector);
    if (!element) throw new Error(`no element matches ${JSON.stringify(params.selector)}`);
    const rect = visibleRect(element) || (params.rendered ? renderedRect(element) : null);
    if (!rect) throw new Error(`${JSON.stringify(params.selector)} is not visible`);
    const item = { element, rect };
    const ref = `q${agentTargets.size}`;
    agentTargets.set(ref, item);
    return { node: agentNode(item, ref) };
  }

  function agentDispatch(request) {
    switch (request.method) {
      case "snapshot": return agentSnapshot(request.params || {});
      case "act": return agentAct(request.params || {});
      case "query": return agentQuery(request.params || {});
      case "info": return {
        url: location.href,
        title: document.title,
        readyState: document.readyState,
        viewport: { width: innerWidth, height: innerHeight, scrollX: Math.round(scrollX), scrollY: Math.round(scrollY) },
      };
      // The shortcut runtime lives in an isolated world, so none of this is
      // reachable through `eval` — which left the mode an agent could not see and
      // a hint count it could only infer from the overlay.
      case "page-diag": {
        const surface = scrollSurface();
        const active = activeElement();
        return {
          mode: document.documentElement?.dataset.twebMode || null,
          detail: document.documentElement?.dataset.twebModeDetail || "",
          vimiumEnabled,
          bypassEnabled,
          insertMode,
          picker: pickerState ? {
            mode: pickerState.mode, items: pickerState.items.length, typed: pickerState.typed,
            // Whether this frame is part of a shared round, and the labels it was given —
            // a collision between two frames is invisible from either one alone.
            shared: Boolean(pickerState.shared),
            labels: pickerState.items.map((item) => item.label).join(","),
          } : null,
          visual: visualState ? { kind: visualState.kind, caret: Boolean(visualState.caret) } : null,
          scrollSurface: surface
            ? { tag: surface.localName, id: ownId(surface) || null, inFrame: surface.ownerDocument !== document,
                scrollTop: Math.round(surface.scrollTop) }
            : null,
          activeElement: active ? { tag: active.localName, id: ownId(active) || null, editable: isEditable(active) } : null,
          // What `f`, `s` and `v` would find right now, frames included.
          targets: {
            roots: collectRoots().length,
            frames: collectRoots().filter((root) => root.nodeType === Node.DOCUMENT_NODE).length - 1,
            scrollable: scrollableTargets().length,
            visual: visualTargets().length,
          },
        };
      }
      case "inspect-element": {
        // An agent asked for the element the user picked in inspect mode. The payload
        // is built in the key handler rather than here because the element is gone by
        // the time this runs — inspect mode may have closed and the reference is to a
        // live DOM node.
        if (!lastInspectPayload) return null;
        // Where the element is now: the page may have scrolled since the pick, and
        // `--send` screenshots this box.
        const now = lastInspectElement?.isConnected ? visibleRect(lastInspectElement) : null;
        if (!now) return lastInspectPayload;
        const origin = topViewportPoint({ x: now.left, y: now.top });
        return { ...lastInspectPayload, rect: { width: Math.round(now.width), height: Math.round(now.height),
                                                left: Math.round(origin.x), top: Math.round(origin.y) } };
      }
      default: throw new Error(`unknown agent method ${JSON.stringify(request.method)}`);
    }
  }

  // Every normal-mode shortcut and its line in `?`, in one place. A row is `[keys, description]`
  // or `[keys, description, { key: action }]`; the third part is what the key handler runs, so
  // a single-key binding cannot exist without the help text that names it. `w`/`W` (the float
  // window), `:` and `y` were all bound for a while with no line here, and the float mode read
  // as removed. Rows without bindings are keys handled elsewhere — chords after `g`/`z`, the
  // pickers' own keys, and the ones the engine intercepts before the page sees them.
  // The normal-mode keys and their help, one table. The rule is Vimium's: a key Vimium binds does
  // what Vimium does with it (or tweb's nearest equivalent), and a tweb-only action lives only on a
  // key Vimium leaves free — so years of Vimium muscle memory are never surprised here.
  // `VIMIUM_NORMAL_KEYS` in vimium-keys.test.cjs is the list this is held to.
  const shortcutHelpSections = [
    ["Motion", [
      ["h · j · k · l", "scroll left · down · up · right", {
        h: () => scrollSurfaceBy(-90, 0),
        j: () => scrollSurfaceBy(0, 90),
        k: () => scrollSurfaceBy(0, -90),
        l: () => scrollSurfaceBy(90, 0),
      }],
      ["d · u", "half page down · up", {
        d: () => scrollSurfacePage(0.5),
        u: () => scrollSurfacePage(-0.5),
      }],
      ["gg · G", "top · bottom of page", {
        g: () => { pendingG = true; pendingGTimer = setTimeout(resetPendingG, 800); setMode("normal", "g"); },
        G: () => scrollSurfaceTo(scrollSurfaceEnd()),
      }],
      ["H · L", "history back · forward", {
        H: () => send("history-back"),
        L: () => send("history-forward"),
      }],
      ["Alt-← · Alt-→ · Backspace", "history back · forward — the Chrome keys"],
      ["gu · gU", "up one level of the URL · to its root"],
      ["gi", "focus the first input"],
    ]],
    ["Tabs", [
      ["J · K · gT · gt", "previous · next tab", { J: () => send("previous-tab"), K: () => send("next-tab") }],
      ["g0 · g$", "first · last tab"],
      ["^", "the tab you were on before", { "^": () => send("previous-visited-tab") }],
      ["T", "search open tabs — j/k, Enter, x closes, 1-9 jumps", { T: () => showTabList() }],
      ["b · B", "search bookmarks (tweb's and Chrome's) · open the pick in a new tab — :bookmark adds this page", { b: () => showBookmarks(false), B: () => showBookmarks(true) }],
      ["t", "new tab (with the omnibox)", { t: () => showPrompt(true) }],
      ["x · X", "close tab · restore recent tab", { x: () => send("close-tab"), X: () => send("restore-tab") }],
      ["r · R", "reload · reload bypassing the cache", { r: () => send("reload"), R: () => send("reload-hard") }],
      ["Ctrl-Tab / PgUp / PgDn · Ctrl-W", "switch browser tab · close it — the Chrome keys"],
    ]],
    ["Opening", [
      ["f · F", "open via hint · open in new tab — a hint on a video/audio itself holds it for the media keys", { f: () => startHints(false), F: () => startHints(true) }],
      ["o · O", "omnibox in current tab · new tab", {
        o: () => showPrompt(false),
        O: () => showPrompt(true),
      }],
      ["ge · gE", "edit the current URL here · in a new tab"],
      ["gx · gX", "open a link via hint in the default browser · this page there (right-click a link for the same)"],
      ["p · P", "with a field focused, paste into it · open the clipboard URL here · in a new tab", {
        p: () => pasteOrOpen(false),
        P: () => pasteOrOpen(true),
      }],
      ["/ · n · N", "search · next · previous match", {
        "/": () => showSearch(),
        n: () => { if (!lastSearch) return false; stepSearch(true); },
        N: () => { if (!lastSearch) return false; stepSearch(false); },
      }],
    ]],
    // `y` is a menu, not a copy: the second key names what to copy, and the menu shows what
    // each would copy right now. The combo rows bind nothing here — the menu
    // (`handleCopyMenuKey`) owns the second key — so only `y` is bound. `yy`, `yt` and `yf`
    // are Vimium's; the rest sit on second keys Vimium leaves free.
    ["Copy and paste", [
      ["y", "copy menu — each row shows what it would copy right now; Esc closes it", { y: () => startCopyMenu() }],
      ["yy", "the page URL · on a v pick the image, link URL or text"],
      ["yt", "duplicate this tab"],
      ["yf", "link URL · labels to pick one"],
      ["yw", "text: the selection · the picked block (never a password field)"],
      ["yu", "URL: the page · the picked link or image"],
      ["yl", "markdown link: [title](url) of the page · the picked link"],
      ["yi", "image itself (the original file, else the pixels shown) · labels to pick one"],
      ["ys", "image URL · labels to pick one"],
      ["yc", "code block · labels to pick one"],
    ]],
    ["Visual", [
      ["v · V", "visual picker — label colour is the kind, keyed in the bottom-left corner while the labels are up: yellow text · blue link · pink image · green editable (puts the caret there) · teal area for j/k, the arrows and PageUp/PageDown to scroll (Esc returns to the page) · orange video/audio, held for the media keys · Enter clicks the pick · select whole page", { v: () => startVisualRound(), V: () => selectPageText() }],
      ["h/l · b/w/e · j/k · 0/$ · {/}", "adjust visual selection (beyond the block too)"],
      ["o", "swap the ends of the selection"],
      ["c · v", "drop to caret to move the anchor · select from there"],
      ["y · Y", "copy the selected text (on a pick with no text selected, the copy menu) · the text"],
      ["u · D", "image/link URL copy · image download"],
      ["t · T · Enter", "open the picked link or image here · in a new tab · click it"],
      ["I", "inspect the pick"],
    ]],
    // Its own section rather than one dense row under selection: the keys are the page's
    // ordinary ones (j/k scroll) until a video is held, and a reader scanning for "volume" did
    // not find them packed into a single line.
    ["Media (a video or audio held with f or v)", [
      ["f · v", "pick a video or audio to hold it — v labels it orange; the status shows volume · speed · time"],
      ["j · k", "volume −10% · +10% (raising from muted unmutes)"],
      ["␣", "play · pause"],
      ["h · l", "seek −5s · +5s"],
      ["H · L", "seek −30s · +30s"],
      ["m", "mute · unmute"],
      ["< · >", "speed −0.25 · +0.25 (0.25x–4x)"],
      ["Esc", "let it go — j/k scroll again"],
    ]],
    ["tweb", [
      ["gh · gd", "history page · downloads — search, copy the path, open"],
      ["gr · gR", "record for the agent · record a flow for it to learn (again to stop and send)"],
      ["ga", "take audio back — only one pane plays at a time"],
      ["I", "inspect picker — then y/h/t copy, a sends it to the agent pane", { I: () => startInspect() }],
      ["zi · zo · zz", "zoom in · out · reset", {
        z: () => { pendingZ = true; pendingZTimer = setTimeout(resetPendingZ, 800); setMode("normal", "z"); },
      }],
      ["Ctrl + / - / 0", "browser zoom"],
      ["Ctrl-P", "save the page as a PDF in ~/Downloads (a terminal cannot draw a print dialog)"],
      ["gp", "save the PDF, then send it to the printer with lpr"],
      ["Ctrl-D", "cancel the running download"],
      // `W` is Vimium's "move tab to new window", and floating is tweb's version of that: the page
      // leaves the pane for a desktop window. `w` (free in Vimium) does the same, because `w` is
      // also the key the floating window itself takes to come back; `:window` raises the float.
      ["W · w", "float the page into a desktop window (again to return) — :window raises it", {
        W: () => send("toggle-float"),
        w: () => send("toggle-float"),
      }],
      ["c", "command palette", { c: () => startCommandPalette() }],
      // The command line. Normal mode only — DESIGN.md 16.3 keeps a colon a character the page
      // is entitled to receive in insert mode, and this table only runs in normal mode.
      [":", "command line — every command is listed under Commands below", { ":": () => startCommandLine() }],
      ["i", "insert mode — page's own shortcuts, Esc returns", { i: () => enterInsertMode() }],
      ["?", "this help", { "?": () => showHelp() }],
      ["Ctrl-;", "Edit mode: every key to the page while this pane has focus"],
      ["Ctrl-C", "quit TWeb from Shortcuts mode"],
      ["Esc", "clear current mode · fullscreen · input focus"],
    ]],
  ];

  // `?` lists the commands `:` and the palette (`c`) run, built from the tables they run from
  // (`commandsByName`, `commandPaletteEntries`), so a command added there shows up here and one
  // cannot be reachable but missing from the help.
  function commandHelpSection() {
    const palette = new Set(commandPaletteEntries.map((entry) => entry));
    const rows = [...commandsByName.values()].map((entry) => [
      `:${entry.name}${entry.argument ? ` <${entry.argument}>` : entry.argumentOptional ? ` [${entry.argumentOptional}]` : ""}`,
      `${entry.label || entry.help || ""}${palette.has(entry) ? " · also in c" : ""}`,
    ]);
    rows.push([`:${SCRIPT_PREFIXES[0]} <expression> · :!<expression>`, "run JavaScript in the page and show the result"]);
    return ["Commands (: and the c palette)", rows];
  }

  // `keys.map` from config.toml, parsed by the engine (keymap.cjs) and sent over `tweb-keymap`:
  // key -> the key whose action it runs, or null for a key left to the page.
  let keymap = new Map();

  // The action a normal-mode key runs, after the person's own keymap.
  function normalKeyAction(key) {
    if (keymap.has(key)) {
      const target = keymap.get(key);
      return target === null ? null : normalKeyActions.get(target) || null;
    }
    return normalKeyActions.get(key) || null;
  }

  // The person's remaps, so `?` shows the keys that actually work here.
  function keymapHelpSection() {
    const describe = new Map(shortcutHelpSections.flatMap(([, entries]) =>
      entries.flatMap(([, description, bindings]) => Object.keys(bindings || {}).map((key) => [key, description]))));
    const rows = [...keymap].map(([key, target]) => target === null
      ? [key, "left to the page (keys.map)"]
      : [key, `same as ${target}: ${describe.get(target) || "no single-key action"} (keys.map)`]);
    return rows.length ? [["Your keys (keys.map in config.toml)", rows]] : [];
  }

  function helpSections() {
    return [...keymapHelpSection(), ...shortcutHelpSections, commandHelpSection()];
  }

  const normalKeyActions = new Map(shortcutHelpSections.flatMap(([, entries]) =>
    entries.flatMap(([, , bindings]) => Object.entries(bindings || {}))));

  function cancelHelp(restoreMode = true) {
    helpHost?.remove();
    helpHost = null;
    helpScroller = null;
    helpRuntimeInfo = null;
    helpSearch = null;
    if (restoreMode) normalMode();
  }

  function showHelp() {
    cancelTransient(false);
    const host = document.createElement("div");
    host.id = "__tweb_help__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:auto";
    const shadow = host.attachShadow({ mode: "open" });
    const backdrop = document.createElement("div");
    backdrop.style.cssText = "box-sizing:border-box;display:flex;align-items:flex-start;justify-content:center;width:100%;height:100%;padding:clamp(16px,5vh,48px) 16px;background:#000a;overflow:auto";
    const panel = document.createElement("section");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "TWeb shortcuts");
    panel.style.cssText = "box-sizing:border-box;width:min(920px,100%);padding:18px;border:1px solid #5f6368;border-radius:10px;background:#202124;color:#e8eaed;box-shadow:0 16px 48px #000c;font:13px/1.45 system-ui,-apple-system,sans-serif";
    const header = document.createElement("header");
    header.style.cssText = "display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:14px";
    const heading = document.createElement("div");
    // Built node by node, never from an HTML string. A page that enforces Trusted Types —
    // Google Meet sends `require-trusted-types-for 'script'` — makes assigning a plain string to
    // `innerHTML` throw, and this used to do exactly that: `showHelp` died here, before the
    // overlay was attached, so `?` did nothing at all on those pages and worked everywhere else.
    const headingTitle = document.createElement("strong");
    headingTitle.textContent = "TWeb shortcuts";
    headingTitle.style.cssText = "display:block;font-size:19px;color:#fff";
    const headingHint = document.createElement("span");
    headingHint.style.color = "#9aa0a6";
    const helpKey = document.createElement("kbd");
    helpKey.textContent = "?";
    const escKey = document.createElement("kbd");
    escKey.textContent = "Esc";
    const searchKey = document.createElement("kbd");
    searchKey.textContent = "/";
    headingHint.append("Shortcuts mode · ", searchKey, " search · close with ", helpKey, " or ", escKey);
    heading.append(headingTitle, headingHint);
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "close  Esc";
    close.style.cssText = "padding:5px 9px;border:1px solid #5f6368;border-radius:5px;background:#303134;color:#e8eaed;font:12px ui-monospace,SFMono-Regular,Menlo,monospace;cursor:pointer";
    close.onclick = () => cancelHelp();
    header.append(heading, close);
    const grid = document.createElement("div");
    grid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));gap:10px";
    // `/` filters the rows by key or description, so a key is found by what it does.
    const searchLine = document.createElement("div");
    searchLine.style.cssText = "display:none;margin:0 0 12px;padding:7px 11px;border:1px solid #f6a723;border-radius:7px;background:#ffffff08;font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:#e8eaed";
    const noMatch = document.createElement("div");
    noMatch.style.cssText = "display:none;padding:11px;color:#9aa0a6";
    const rows = [];
    const groups = [];
    for (const [title, entries] of helpSections()) {
      const group = document.createElement("section");
      group.style.cssText = "padding:11px;border:1px solid #ffffff18;border-radius:7px;background:#ffffff08";
      const name = document.createElement("strong");
      name.textContent = title;
      name.style.cssText = "display:block;margin-bottom:7px;color:#8ab4f8;font-size:13px";
      const list = document.createElement("dl");
      list.style.cssText = "display:grid;grid-template-columns:minmax(108px,auto) 1fr;gap:5px 12px;margin:0";
      for (const [keys, description] of entries) {
        const key = document.createElement("dt");
        key.textContent = keys;
        key.style.cssText = "margin:0;color:#fdd663;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap";
        const detail = document.createElement("dd");
        detail.textContent = description;
        detail.style.cssText = "margin:0;color:#bdc1c6";
        list.append(key, detail);
        rows.push({ group, key, detail, text: `${keys} ${description} ${title}`.toLowerCase() });
      }
      group.append(name, list);
      grid.append(group);
      groups.push(group);
    }
    helpSearch = { query: "", typing: false, line: searchLine, rows, groups, noMatch };
    // Filled when main answers `runtime-info`; empty until then, so the help never waits on it.
    const runtimeInfo = document.createElement("dl");
    runtimeInfo.style.cssText = "display:grid;grid-template-columns:auto 1fr;gap:2px 12px;margin:0 0 12px;padding:8px 11px;border:1px solid #ffffff18;border-radius:7px;background:#ffffff08;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;color:#bdc1c6";
    runtimeInfo.hidden = true;
    panel.append(header, runtimeInfo, searchLine, grid, noMatch);
    backdrop.append(panel);
    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop) cancelHelp();
    });
    shadow.append(backdrop);
    document.documentElement.append(host);
    paintNow();
    helpHost = host;
    helpScroller = backdrop;
    helpRuntimeInfo = runtimeInfo;
    send("runtime-info");
    setMode("help", "?·Esc close");
    requestAnimationFrame(() => close.focus({ preventScroll: true }));
  }

  function handleHelpKey(event, key) {
    if (!helpHost) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    const search = helpSearch;
    if (search?.typing) {
      // Typed as text, not as command letters: `j` here is a letter of the query.
      const typed = typeof event.key === "string" ? event.key : key;
      if (key === "Escape") {
        if (search.query) search.query = "";
        else search.typing = false;
      } else if (key === "Enter") {
        search.typing = false;
      } else if (key === "Backspace") {
        search.query = search.query.slice(0, -1);
      } else if (typed.length === 1 && !event.ctrlKey && !event.metaKey) {
        search.query += typed;
      }
      filterHelp();
      return true;
    }
    if (key === "/") {
      if (search) {
        search.typing = true;
        filterHelp();
      }
      return true;
    }
    // Esc drops a filter before it closes the panel, as it leaves any other mode one step at a time.
    if (key === "Escape" && search?.query) {
      search.query = "";
      filterHelp();
      return true;
    }
    if (key === "?" || key === "Escape") cancelHelp();
    else scrollHelp(key, event);
    return true;
  }

  // Every word of the query must appear in the row's keys, description or section.
  function filterHelp() {
    const search = helpSearch;
    if (!search) return;
    const words = search.query.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = new Set();
    for (const row of search.rows) {
      const match = words.every((word) => row.text.includes(word));
      row.key.style.display = match ? "" : "none";
      row.detail.style.display = match ? "" : "none";
      if (match) shown.add(row.group);
    }
    for (const group of search.groups) group.style.display = shown.has(group) ? "" : "none";
    search.line.style.display = search.typing || search.query ? "block" : "none";
    search.line.textContent = `/${search.query}${search.typing ? "▏" : ""}`;
    // The runtime block above is not a shortcut, and while filtering it only pushes the matches down.
    if (helpRuntimeInfo) helpRuntimeInfo.style.display = words.length ? "none" : "";
    search.noMatch.style.display = shown.size ? "none" : "block";
    search.noMatch.textContent = `no shortcut matches “${search.query}”`;
    if (helpScroller) helpScroller.scrollTop = 0;
    setMode("help", search.typing ? "type to filter · Enter keep · Esc clear" : search.query ? `/${search.query} · Esc clear` : "?·Esc close");
    paintNow();
  }

  // The help panel is taller than a small pane, and every key is swallowed while it is open
  // (so a stray letter cannot reach the page underneath), so the overlay has to scroll itself
  // with the same keys the page uses.
  function scrollHelp(key, event) {
    const scroller = helpScroller;
    if (!scroller) return;
    const page = Math.max(60, scroller.clientHeight - 60);
    const line = 60;
    let top = null;
    if (key === "j" || key === "ArrowDown") top = scroller.scrollTop + line;
    else if (key === "k" || key === "ArrowUp") top = scroller.scrollTop - line;
    else if (key === "d" || key === "PageDown" || (key === " " && !event.shiftKey)) top = scroller.scrollTop + (key === "d" ? page / 2 : page);
    else if (key === "u" || key === "PageUp" || key === " ") top = scroller.scrollTop - (key === "u" ? page / 2 : page);
    else if (key === "g" || key === "Home") top = 0;
    else if (key === "G" || key === "End") top = scroller.scrollHeight;
    if (top === null) return;
    scroller.scrollTop = Math.max(0, Math.min(top, scroller.scrollHeight - scroller.clientHeight));
    paintNow();
  }

  function cancelPrompt(restoreMode = true) {
    promptCleanup?.();
    promptCleanup = null;
    promptHost?.remove();
    promptHost = null;
    if (restoreMode) normalMode();
  }

  function fuzzyScore(query, candidate) {
    const needle = query.trim().toLowerCase();
    if (!needle) return 0;
    const haystack = candidate.toLowerCase();
    const direct = haystack.indexOf(needle);
    if (direct >= 0) return 1000 - direct * 3 - (haystack.length - needle.length) * 0.02;
    let score = 0;
    let cursor = 0;
    let previous = -2;
    for (const character of needle) {
      const found = haystack.indexOf(character, cursor);
      if (found < 0) return -Infinity;
      score += found === previous + 1 ? 12 : 4;
      score -= Math.max(0, found - cursor) * 0.15;
      previous = found;
      cursor = found + 1;
    }
    return score - haystack.length * 0.01;
  }

  // `editUrl` is Vimium's `ge` / `gE`: the address already in the box with the caret at its end,
  // to be edited rather than replaced.
  function showPrompt(newTab, editUrl = false) {
    cancelTransient(false);
    const host = document.createElement("div");
    host.id = "__tweb_omnibox__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483646;pointer-events:none";
    const shadow = host.attachShadow({ mode: "open" });
    const box = document.createElement("div");
    box.style.cssText = "box-sizing:border-box;width:min(760px,calc(100vw - 32px));margin:14px auto;border:2px solid #f6a723;border-radius:8px;background:#202124;box-shadow:0 8px 28px #000a;overflow:hidden;pointer-events:auto";
    const input = document.createElement("input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = newTab ? "Open URL or search in a new tab" : "Open URL or search";
    input.style.cssText = "display:block;box-sizing:border-box;width:100%;padding:10px 13px;border:0;border-bottom:1px solid #5f6368;outline:0;background:#202124;color:#f8f9fa;font:16px/1.3 system-ui,-apple-system,sans-serif";
    const list = document.createElement("div");
    list.setAttribute("role", "listbox");
    list.style.cssText = "display:none;max-height:min(420px,60vh);overflow:auto;padding:4px";
    let model = { current: location.href, entries: [] };
    let matches = [];
    let selected = 0;
    let keywordPicked = false;
    // Search suggestions for the current input, when `search.suggest` is on. Main fetches them (see
    // `omniboxSuggestions`); `seq` drops a reply to a query the user has already typed past.
    let suggestions = [];
    let suggestSeq = 0;
    let suggestTimer = null;
    const SUGGEST_ROWS = 4;
    const requestSuggestions = () => {
      clearTimeout(suggestTimer);
      const query = input.value.trim();
      const seq = ++suggestSeq;
      if (!query) {
        suggestions = [];
        return;
      }
      // Debounced so a word typed quickly is one request, not one per letter.
      suggestTimer = setTimeout(() => send("omnibox-suggest", { query, seq }), 120);
    };
    const onSuggestions = (_event, reply) => {
      if (promptHost !== host || reply?.seq !== suggestSeq) return;
      suggestions = Array.isArray(reply.suggestions) ? reply.suggestions : [];
      render();
    };
    ipcRenderer.on("tweb-omnibox-suggest", onSuggestions);
    promptCleanup = () => {
      clearTimeout(suggestTimer);
      ipcRenderer.removeListener("tweb-omnibox-suggest", onSuggestions);
    };

    // `gh tweb`: the keyword search Enter will run, as the first row and selected, so the target is
    // on screen before the key. Built from the same table main resolves with (`keywordTable`).
    const keywordRow = (query) => {
      const match = /^(\S+)\s+(\S[\s\S]*)$/.exec(query);
      if (!match) return null;
      const entry = (model.keywords || []).find((candidate) => candidate?.keyword === match[1].toLowerCase());
      if (!entry || typeof entry.template !== "string") return null;
      const text = match[2].trim();
      return { kind: "keyword", title: `${entry.label}: ${text}`, url: entry.template.replace("%s", encodeURIComponent(text)) };
    };
    const render = () => {
      const query = input.value.trim();
      const keyword = keywordRow(query);
      const deduped = new Map();
      for (const entry of model.entries || []) {
        if (!entry?.url || deduped.has(entry.url)) continue;
        const score = fuzzyScore(query, `${entry.title || ""} ${entry.url}`);
        if (!query || Number.isFinite(score)) deduped.set(entry.url, { ...entry, score });
      }
      // History and tabs first, then up to SUGGEST_ROWS suggestions under them: what was visited
      // is the likelier destination, and a suggestion row must never push it out of view.
      const offered = query ? suggestions.filter((entry) => entry?.url && !deduped.has(entry.url)).slice(0, SUGGEST_ROWS) : [];
      matches = [...deduped.values()]
        .sort((left, right) => query ? right.score - left.score : (right.recency || 0) - (left.recency || 0))
        .slice(0, 10 - offered.length - (keyword ? 1 : 0))
        .concat(offered);
      // Selected for the user only while the row is there: once the keyword is edited away, Enter
      // goes back to opening what is typed rather than whichever history row now sits first.
      if (keyword) {
        matches.unshift(keyword);
        if (selected < 0) {
          selected = 0;
          keywordPicked = true;
        }
      } else if (keywordPicked) {
        selected = -1;
        keywordPicked = false;
      }
      if (selected >= 0) selected = Math.min(selected, Math.max(0, matches.length - 1));
      list.replaceChildren();
      list.style.display = matches.length ? "block" : "none";
      matches.forEach((entry, index) => {
        const row = document.createElement("div");
        row.setAttribute("role", "option");
        row.style.cssText = `padding:7px 9px;border-radius:5px;background:${index === selected ? "#3c4043" : "transparent"};color:#e8eaed;cursor:pointer`;
        const title = document.createElement("div");
        title.textContent = entry.title || entry.url;
        title.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:13px/1.35 system-ui,-apple-system,sans-serif";
        const detail = document.createElement("div");
        const tag = { tab: "TAB  ", bookmark: "BOOKMARK  ", search: "SEARCH  ", keyword: "KEYWORD  ", port: "LISTENING  " }[entry.kind] || "";
        detail.textContent = `${tag}${entry.url}`;
        detail.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#9aa0a6;font:11px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace";
        row.append(title, detail);
        row.onmousedown = (event) => {
          event.preventDefault();
          selected = index;
          input.value = entry.url;
          submit();
        };
        list.append(row);
      });
      setMode("omnibox", matches.length ? `${selected >= 0 ? selected + 1 : "-"}/${matches.length}` : "");
    };
    const submit = () => {
      const entry = matches[selected];
      const value = entry?.url || input.value.trim();
      if (!value) return;
      cancelPrompt();
      if (!newTab && entry?.kind === "tab" && Number.isInteger(entry.index)) send("activate-tab", entry.index);
      else send(newTab ? "new-tab" : "navigate", value);
    };
    input.addEventListener("input", () => {
      if (!keywordPicked) selected = -1;
      requestSuggestions();
      render();
    });
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.code === "Escape") {
        event.preventDefault();
        cancelPrompt();
      } else if (["ArrowDown", "Tab"].includes(event.code) && !event.shiftKey || event.ctrlKey && event.key.toLowerCase() === "j") {
        event.preventDefault();
        if (matches.length) selected = selected < 0 ? 0 : (selected + 1) % matches.length;
        keywordPicked = false;
        render();
      } else if (event.code === "ArrowUp" || event.code === "Tab" && event.shiftKey || event.ctrlKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (matches.length) selected = selected < 0 ? matches.length - 1 : (selected - 1 + matches.length) % matches.length;
        keywordPicked = false;
        render();
      } else if (event.code === "Enter") {
        event.preventDefault();
        submit();
      }
    });
    box.append(input, list);
    shadow.append(box);
    document.documentElement.append(host);
    paintNow();
    promptHost = host;
    setMode("omnibox");
    ipcRenderer.once("tweb-omnibox", (_event, nextModel) => {
      if (promptHost !== host) return;
      model = nextModel || model;
      input.value = newTab && !editUrl ? "" : model.current || "";
      if (editUrl) input.setSelectionRange(input.value.length, input.value.length);
      else if (!newTab) input.select();
      render();
    });
    send("omnibox-model");
    requestAnimationFrame(() => input.focus());
  }

  // The `:` command line. DESIGN.md 16.
  //
  // Built like the omnibox — a fixed-position shadow-DOM overlay with one input — because it is
  // the same kind of surface: typed input, `Enter` to submit, `Escape` to cancel. What differs is
  // what a submission means, and that lives in command-line.cjs rather than here.
  function startCommandLine() {
    cancelTransient(false);
    const host = document.createElement("div");
    host.id = "__tweb_command_line__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483646;pointer-events:none";
    const shadow = host.attachShadow({ mode: "open" });
    const box = document.createElement("div");
    // Bottom-anchored, unlike the omnibox: a command line belongs where a command line belongs,
    // and the top of the page is where the omnibox already is. Above the mode indicator's row.
    box.style.cssText = [
      "position:fixed", "left:8px", "right:8px", "bottom:24px", "box-sizing:border-box",
      "border:2px solid #7aa2f7", "border-radius:6px", "background:#161b22", "overflow:hidden",
      "box-shadow:0 6px 22px #000a", "pointer-events:auto",
    ].join(";");
    const row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:center;gap:0;padding:0 9px";
    const sigil = document.createElement("span");
    sigil.textContent = ":";
    sigil.style.cssText = "color:#7aa2f7;font:14px/1 ui-monospace,SFMono-Regular,Menlo,monospace;user-select:none";
    const input = document.createElement("input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = "command (Tab completes), or js <expression>";
    input.style.cssText = "flex:1;display:block;box-sizing:border-box;padding:8px 4px;border:0;outline:0;background:transparent;color:#e8eaed;font:14px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace";
    // The result of the last evaluation, kept until dismissed — DESIGN.md 16.4. Hidden until
    // there is something to say, so the line is one row tall in the ordinary case.
    const output = document.createElement("div");
    output.style.cssText = "display:none;max-height:28vh;overflow:auto;padding:6px 10px;border-top:1px solid #30363d;color:#9aa0a6;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;word-break:break-word";
    row.append(sigil, input);
    box.append(row, output);
    shadow.append(box);
    document.documentElement.append(host);
    paintNow();

    // -1 means "typing a draft"; see historyStep for why stepping off the top returns here.
    commandLineState = { host, input, output, historyIndex: -1 };
    setMode("command-line");

    const report = (text, isError) => {
      output.textContent = text;
      output.style.display = text ? "block" : "none";
      // An error is shown AS an error rather than as a value: DESIGN.md 16.4 makes that
      // distinction the whole diagnostic, and a red string that reads like a return value is
      // exactly the confusion it is there to prevent.
      output.style.color = isError ? "#f7768e" : "#9aa0a6";
      paintNow();
    };

    const submit = () => {
      const parsed = parseCommandLine(input.value);
      if (parsed.kind === "empty") { cancelCommandLine(); return; }
      commandLineHistory = pushHistory(commandLineHistory, input.value);
      commandLineState.historyIndex = -1;
      if (parsed.kind === "script") {
        if (!parsed.source) { report("nothing to evaluate", true); return; }
        // Evaluated here in the page, not sent to the main process: `:js` is scoped to the
        // document the user is looking at, and routing it through the engine would give it the
        // main process's reach instead — a different and much larger capability than the one
        // DESIGN.md 16.3 weighed.
        let value;
        try {
          // eslint-disable-next-line no-eval
          value = window.eval(parsed.source);
        } catch (error) {
          report(`${error?.name || "Error"}: ${error?.message || String(error)}`, true);
          return;
        }
        // A promise is awaited rather than printed as [Promise]: async is how half the page APIs
        // answer, and showing the wrapper would make those calls look like they returned nothing.
        if (value && typeof value.then === "function") {
          report("…", false);
          Promise.resolve(value).then(
            (settled) => { if (commandLineState?.host === host) report(formatResult(settled), false); },
            (error) => { if (commandLineState?.host === host) report(`${error?.name || "Error"}: ${error?.message || String(error)}`, true); },
          );
          input.select();
          return;
        }
        report(formatResult(value), false);
        // The line stays open on a script, and closes on a command. A script is the iterative
        // case — read a value, adjust, run again (DESIGN.md 16.5) — and closing after each one
        // would make every step a fresh `:` press.
        input.select();
        return;
      }
      const entry = commandsByName.get(parsed.name);
      if (!entry) { report(`unknown command: ${parsed.name}`, true); return; }
      if (entry.argument && !parsed.argument) {
        report(`${parsed.name} needs a ${entry.argument}`, true);
        return;
      }
      cancelCommandLine();
      entry.action(parsed.argument);
    };

    input.addEventListener("keydown", (event) => {
      // Every key here belongs to the line, so none of them reach the page's own handlers —
      // the same stopPropagation the omnibox does for the same reason.
      event.stopPropagation();
      if (event.code === "Escape") {
        event.preventDefault();
        cancelCommandLine();
      } else if (event.code === "Enter") {
        event.preventDefault();
        submit();
      } else if (event.code === "Tab") {
        event.preventDefault();
        // Prefix completion over the same table `:` executes from, so what completes and what
        // runs cannot disagree. Nothing is chosen for the user: Tab inserts the longest prefix
        // every match shares and stops there, which for `t` against `tab`/`tabs` is `tab`.
        const completion = completeCommand(input.value, [...commandsByName.keys()]);
        if (completion.names.length === 0) {
          // A Tab that completes nothing still consumed a keystroke, and on a script line it
          // never will — say which, rather than looking ignored.
          report(parseCommandLine(input.value).kind === "script"
            ? "no completion for script" : "no matching command", true);
          return;
        }
        const colon = input.value.trimStart().startsWith(":") ? ":" : "";
        input.value = colon + completion.common;
        // The remaining candidates, so a stopped completion says WHY it stopped.
        report(completion.names.length > 1 ? completion.names.join("  ") : "", false);
      } else if (event.code === "ArrowUp" || event.ctrlKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        const step = historyStep(commandLineHistory, commandLineState.historyIndex, "older");
        if (step.line !== null) { commandLineState.historyIndex = step.index; input.value = step.line; }
      } else if (event.code === "ArrowDown" || event.ctrlKey && event.key.toLowerCase() === "n") {
        event.preventDefault();
        const step = historyStep(commandLineHistory, commandLineState.historyIndex, "newer");
        if (step.line !== null) { commandLineState.historyIndex = step.index; input.value = step.line; }
      }
    });
    requestAnimationFrame(() => input.focus());
  }

  function cancelCommandLine(restoreMode = true) {
    commandLineState?.host?.remove();
    commandLineState = null;
    if (restoreMode) normalMode();
  }

  // The bar no longer hides itself while a request is out — it is drawn on a canvas, which
  // find cannot see, so there is nothing to hide. The pending count and its backstop stay:
  // Enter closes the bar only once the match it asked for has landed, and a request that
  // never answers (the document navigated out from under it) must not leave it open.
  function sendFind(query, forward) {
    searchPending += 1;
    clearTimeout(searchRestoreTimer);
    searchRestoreTimer = setTimeout(() => {
      searchPending = 0;
      if (searchState?.closeOnResult) cancelSearch(false);
    }, 700);
    send("find", { query, forward });
  }

  // Closing the bar without clearing (Enter) leaves the find session running, so its highlights
  // stay: every match yellow, the current one orange, the way Chrome's find bar leaves them while
  // it is open. Ending the session with `keepSelection` here, as this used to, wiped all of them
  // and left only a selection, and a selection in a frame without focus is painted in the
  // inactive colour — measured on a dark page, a faint grey-blue box that was the only sign of
  // where `n` had gone. Escape in normal mode ends the session (`clearFindHighlights`).
  function cancelSearch(clearSelection = true, restoreMode = true) {
    if (!searchState) return;
    clearTimeout(searchRestoreTimer);
    searchPending = 0;
    searchState.host.remove();
    searchState = null;
    if (clearSelection) send("stop-find", "clearSelection");
    send("search-bar", false);
    if (restoreMode) normalMode();
  }

  // A key that reached this frame while the bar is open in another one. The bar's frame does the
  // editing; this one only hands the key over.
  function forwardSearchKey(event, key) {
    if (searchState || !findState.bar) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    send("search-key", {
      key,
      shiftKey: Boolean(event.shiftKey),
      ctrlKey: Boolean(event.ctrlKey),
      metaKey: Boolean(event.metaKey),
      altKey: Boolean(event.altKey),
    });
    return true;
  }

  // Escape in normal mode ends a session the bar left running, keeping the current match
  // selected. The highlights are the tab's, so whichever frame has focus can do it.
  function clearFindHighlights(event, key) {
    if (key !== "Escape" || !findState.lit || searchState) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    findState = { ...findState, lit: false };
    send("stop-find", "keepSelection");
    return true;
  }

  // Chromium's find moves focus to the match it activates, so after the first keystroke
  // the find bar's input is no longer focused and its own keydown listener stops firing.
  // Measured: bar opened → shadow activeElement INPUT; one findInPage later → null, with
  // document.activeElement back on BODY. Refocusing the input after each result was tried
  // and is worse than the disease — it re-anchors Chromium's session, so every follow-up
  // came back at ordinal 1 and the search stopped advancing (measured: y 0, 0, 0 with
  // refocus against 0, 787, 1582 without).
  //
  // So the bar is driven from the document-level handler instead, like the other overlays,
  // and never depends on holding focus. The editing it needs is only what a one-line query
  // field needs; anything richer would mean reimplementing a text field.
  function handleSearchKey(event, key) {
    if (!searchState) return false;
    const { input } = searchState;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (key === "Escape") {
      cancelSearch(true);
      return true;
    }
    if (key === "Enter") {
      if (input.value) {
        lastSearch = input.value;
        // Same query, live session: this advances to the next match rather than restarting
        // at the first, which is what Enter does in Chrome's find bar.
        sendFind(lastSearch, !event.shiftKey);
        // Closing has to wait for the result. `stopFindInPage` issued in the same tick as
        // a request that opens a new session cancels it outright — measured, a fresh
        // request followed immediately by stop left scrollY 0 and no selection, while the
        // same pair with the result awaited in between landed the match and kept it.
        searchState.closeOnResult = true;
      }
      return true;
    }
    if (key === "Backspace") {
      input.value = input.value.slice(0, -1);
    } else if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      input.value += key;
    } else {
      return true;
    }
    lastSearch = input.value;
    searchState.count = "";
    searchState.paintBar();
    paintNow();
    if (lastSearch) sendFind(lastSearch, true);
    else send("stop-find", "clearSelection");
    return true;
  }

  // `n`/`N` step the running session, so the highlights stay as they are after Enter. With no
  // session (Escape ended it) the engine opens a new one from the selected match.
  function stepSearch(forward) {
    send("find", { query: lastSearch, forward });
  }

  function showSearch() {
    cancelTransient(false);
    // Opening the bar clears whatever the last search left behind. Without this, a second
    // search whose first request opens a new session while a kept selection from the
    // previous one is still live loses that selection when the bar closes: measured over
    // three open/search/close cycles, the first kept "ZEBRA" and every later one came back
    // empty, and the same three cycles with this stop all kept it.
    send("stop-find", "clearSelection");
    // Clearing the preload-side query too: if a prior session ended, `lastSearch` still
    // holds its text, and reopening the bar with `/` then pressing Enter without retyping
    // would send it as a continuation of a session that no longer exists. The bar
    // should open into a fresh state, same as the first ever open — no query, no match.
    if (!searchState || !searchState.count) lastSearch = "";
    const host = document.createElement("div");
    host.id = "__tweb_search__";
    host.style.cssText = "position:fixed;right:8px;top:8px;z-index:2147483646;pointer-events:none";
    const shadow = host.attachShadow({ mode: "open" });
    const box = document.createElement("div");
    box.style.cssText = "display:flex;align-items:center;gap:6px;padding:5px 7px;border:1px solid #5f6368;border-radius:6px;background:#202124;color:#fff;box-shadow:0 4px 16px #0008;pointer-events:auto";
    // The bar is DRAWN, not typed into. Chromium's find walks the document, and the bar is
    // in the document, so a text field here is text find counts: searching "ZEBRA" on a page
    // with three of them reported 4/4 and stepping stopped on the bar itself.
    //
    // The old fix masked the field with `-webkit-text-security` for the length of each
    // request. That worked and was unreadable: a request goes out on EVERY keystroke, so
    // measured over a realistic 90ms/key, the query sat masked 31% of the time — it reads as
    // a password field rather than as a flicker.
    //
    // A canvas has no text nodes, so find cannot see it at all. Measured: 3 matches with the
    // bar on screen (against 4 for a real field) and 9000 lit pixels, i.e. invisible to find
    // and visible to the reader. Nothing needs hiding, so nothing needs restoring.
    //
    // Everything else was measured and rejected: `visibility:hidden` and
    // `content-visibility:hidden` do exclude the bar from find, and both draw zero pixels —
    // the computed style says "shown" for the second one, which is why it had to be checked
    // against the frame rather than the style. `opacity:0`, an off-screen host and
    // `aria-hidden` are all still counted by find.
    //
    // `input` stays as the query's storage, out of the document. The bar never had focus
    // anyway — keys arrive through the document-level handler — so a detached field is the
    // same field it always was, minus the part find could see.
    const input = document.createElement("input");
    input.type = "text";
    input.value = lastSearch;
    const canvas = document.createElement("canvas");
    const BAR_WIDTH = 320;
    const BAR_HEIGHT = 22;
    const ratio = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    canvas.width = Math.round(BAR_WIDTH * ratio);
    canvas.height = Math.round(BAR_HEIGHT * ratio);
    canvas.style.cssText = `display:block;width:${BAR_WIDTH}px;height:${BAR_HEIGHT}px`;
    const paintBar = () => {
      const context = canvas.getContext("2d");
      if (!context) return;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, BAR_WIDTH, BAR_HEIGHT);
      context.fillStyle = "#303134";
      context.fillRect(0, 0, BAR_WIDTH, BAR_HEIGHT);
      const query = searchState?.input.value ?? input.value;
      const count = searchState?.count || "";
      // The count is right-aligned in its own gutter, the way the old <span> was.
      context.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      context.textBaseline = "middle";
      context.fillStyle = "#bdc1c6";
      const countWidth = count ? context.measureText(count).width : 0;
      if (count) context.fillText(count, BAR_WIDTH - countWidth - 6, BAR_HEIGHT / 2);
      context.font = "13px system-ui, -apple-system, sans-serif";
      context.fillStyle = query ? "#fff" : "#9aa0a6";
      const text = query || FIND_PLACEHOLDER;
      // Clipped to the space the count is not using, so a long query cannot run under it.
      context.save();
      context.beginPath();
      context.rect(6, 0, BAR_WIDTH - countWidth - 18, BAR_HEIGHT);
      context.clip();
      context.fillText(text, 6, BAR_HEIGHT / 2);
      context.restore();
      // The caret, so the bar reads as a field being typed into rather than a label.
      if (query) {
        const caretX = Math.min(6 + context.measureText(query).width + 1, BAR_WIDTH - countWidth - 12);
        context.fillStyle = "#8ab4f8";
        context.fillRect(caretX, 4, 1, BAR_HEIGHT - 8);
      }
    };
    // Typing and Enter/Escape are handled document-level in handleSearchKey, because the
    // input does not keep focus once a search runs. The input stays focusable so the caret
    // sits where the user expects, but nothing depends on it receiving keys.
    box.append(canvas);
    shadow.append(box);
    document.documentElement.append(host);
    searchState = { host, input, canvas, paintBar, count: "", closeOnResult: false };
    // Every other frame forwards its keys here until the bar closes (`forwardSearchKey`).
    send("search-bar", true);
    paintBar();
    paintNow();
    setMode("search");
  }

  function cancelTabList(restoreMode = true) {
    tabListState?.host.remove();
    tabListState = null;
    if (restoreMode) normalMode();
  }

  function selectTabListIndex(index) {
    if (!tabListState || tabListState.items.length === 0) return;
    const count = tabListState.items.length;
    tabListState.selected = ((index % count) + count) % count;
    for (const [itemIndex, item] of tabListState.items.entries()) {
      const selected = itemIndex === tabListState.selected;
      item.row.style.background = selected ? "#3c4043" : "transparent";
      item.row.style.outline = selected ? "1px solid #8ab4f8" : "none";
    }
    tabListState.items[tabListState.selected].row.scrollIntoView({ block: "nearest" });
    setMode("tabs", `${tabListState.selected + 1}/${count}`);
  }

  function activateSelectedTab() {
    if (!tabListState) return;
    const item = tabListState.items[tabListState.selected];
    if (!item) return;
    cancelTabList(false);
    send("activate-tab", item.tab.index);
  }

  // Close a row without leaving the list; main sends a refreshed model back.
  function closeSelectedTab() {
    const item = tabListState?.items[tabListState.selected];
    if (!item) return;
    tabListRefresh = true;
    send("close-tab", item.tab.index);
  }

  // Vimium's `gu` / `gU`: up one level of the URL, or to its root. The query and fragment belong
  // to the page being left, so they go first; a trailing slash is not a level.
  function upUrl(href, root) {
    let url;
    try { url = new URL(href); } catch (_) { return null; }
    if (!/^https?:$|^file:$/.test(url.protocol)) return null;
    const base = `${url.origin === "null" ? `${url.protocol}//` : url.origin}`;
    if (root) return `${base}/`;
    const parts = url.pathname.replace(/\/+$/, "").split("/");
    if (parts.length <= 1 && !url.search && !url.hash) return null;
    if (url.search || url.hash) return `${base}${url.pathname}`;
    parts.pop();
    return `${base}${parts.join("/") || ""}/`;
  }

  function goUpUrl(root) {
    const target = upUrl(location.href, root);
    if (!target || target === location.href) {
      flash(root ? "already at the root" : "no level above");
      return;
    }
    send("navigate", target);
  }

  function showTabList() {
    cancelTransient(false);
    setMode("tabs", "…");
    send("list-tabs");
  }

  function renderTabList(model) {
    if (!topFrame || !Array.isArray(model?.tabs)) return;
    // Closing a row re-renders the list; keep the cursor where it was so several
    // tabs can be closed in a row.
    const previousSelected = tabListState?.selected ?? 0;
    cancelTabList(false);
    const host = document.createElement("div");
    host.id = "__tweb_tabs__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483646;display:flex;align-items:flex-start;justify-content:center;padding-top:8vh;background:#0007;pointer-events:auto";
    const shadow = host.attachShadow({ mode: "open" });
    const panel = document.createElement("div");
    panel.style.cssText = "box-sizing:border-box;width:min(760px,calc(100vw - 32px));max-height:76vh;overflow:auto;padding:8px;border:1px solid #5f6368;border-radius:8px;background:#202124;color:#e8eaed;box-shadow:0 12px 36px #000b;font:13px/1.4 system-ui,-apple-system,sans-serif";
    const title = document.createElement("div");
    title.textContent = `${model.tabs.length} open tabs · j/k move · Enter open · x close · 1-9 jump · Esc`;
    title.style.cssText = "padding:4px 7px 8px;color:#bdc1c6;font-size:12px";
    panel.append(title);
    const items = model.tabs.map((tab, index) => {
      const row = document.createElement("button");
      row.type = "button";
      row.style.cssText = "display:grid;grid-template-columns:3ch minmax(0,1fr) auto;align-items:center;gap:8px;width:100%;padding:7px;border:0;border-radius:5px;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer";
      const number = document.createElement("span");
      number.textContent = index < 9 ? String(index + 1) : "·";
      number.style.cssText = "color:#8ab4f8;text-align:right";
      const text = document.createElement("span");
      const tabTitle = document.createElement("strong");
      tabTitle.textContent = tab.title || "New tab";
      tabTitle.style.cssText = "display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500";
      const url = document.createElement("small");
      url.textContent = tab.url || "about:blank";
      url.style.cssText = "display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#9aa0a6";
      text.append(tabTitle, url);
      // The engine the tab runs on, in the corner badge's outlined style: a Chrome tab for an
      // Okta site and an Electron one look alike otherwise, and they hold different sign-ins.
      const engine = document.createElement("span");
      engine.textContent = tab.engine || "";
      engine.style.cssText = `padding:1px 6px;border:1px solid ${ENGINE_TONES.plain}66;border-radius:4px;color:${ENGINE_TONES.plain};font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace`;
      if (!tab.engine) engine.style.visibility = "hidden";
      row.append(number, text, engine);
      row.onmouseenter = () => selectTabListIndex(index);
      row.onclick = () => { selectTabListIndex(index); activateSelectedTab(); };
      panel.append(row);
      return { tab, row };
    });
    shadow.append(panel);
    document.documentElement.append(host);
    paintNow();
    tabListState = { host, items, selected: 0 };
    // A re-render after closing keeps the cursor; a fresh list starts on the
    // active tab.
    selectTabListIndex(tabListRefresh
      ? Math.min(previousSelected, items.length - 1)
      : Math.max(0, Number(model.activeIndex) || 0));
    tabListRefresh = false;
  }

  function handleTabListKey(event, key) {
    if (!tabListState) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (key === "Escape") cancelTabList();
    else if (key === "j" || key === "ArrowDown") selectTabListIndex(tabListState.selected + 1);
    else if (key === "k" || key === "ArrowUp") selectTabListIndex(tabListState.selected - 1);
    else if (key === "g" || key === "Home") selectTabListIndex(0);
    else if (key === "G" || key === "End") selectTabListIndex(tabListState.items.length - 1);
    else if (key === "Enter") activateSelectedTab();
    else if (key === "x" || key === "d") closeSelectedTab();
    else if (/^[1-9]$/.test(key) && Number(key) <= tabListState.items.length) {
      selectTabListIndex(Number(key) - 1);
      activateSelectedTab();
    }
    return true;
  }

  // --- history page ---
  //
  // The omnibox is an address bar that happens to read history: ten rows, no times, and
  // you have to know what you are looking for. This is the other view of the same file —
  // every visit, grouped by the day it happened on. Main owns the grouping (history-view.cjs)
  // so day boundaries are decided once, on the side that also does the deleting.

  function cancelHistory(restoreMode = true) {
    historyState?.host.remove();
    historyState = null;
    if (restoreMode) normalMode();
  }

  function historyRows() {
    return historyState?.rows || [];
  }

  function selectHistoryIndex(index) {
    const rows = historyRows();
    if (!historyState || rows.length === 0) {
      setMode("history", historyState ? "0" : "");
      return;
    }
    const count = rows.length;
    historyState.selected = ((index % count) + count) % count;
    for (const [rowIndex, entry] of rows.entries()) {
      const selected = rowIndex === historyState.selected;
      entry.row.style.background = selected ? "#3c4043" : "transparent";
      entry.row.style.outline = selected ? "1px solid #8ab4f8" : "none";
    }
    rows[historyState.selected].row.scrollIntoView({ block: "nearest" });
    setMode("history", `${historyState.selected + 1}/${count}`);
  }

  function openSelectedHistory(newTab) {
    const entry = historyRows()[historyState?.selected];
    if (!entry) return;
    cancelHistory(false);
    send(newTab ? "new-tab" : "navigate", entry.url);
  }

  // Deleting keeps the page open — main sends a fresh model back — so several entries can
  // be cleared in a row without reopening the overlay each time.
  function deleteSelectedHistory() {
    const entry = historyRows()[historyState?.selected];
    if (!entry || !historyState) return;
    historyState.keepSelection = historyState.selected;
    requestHistoryModel([{ url: entry.url, dayStart: entry.dayStart }]);
  }

  // The model is re-requested on every keystroke, so a reply that answers a query the user
  // has already moved on from must not overwrite the current one.
  function requestHistoryModel(rows = null) {
    if (!historyState) return;
    const query = historyState.input.value;
    if (rows) send("history-delete", { rows, query });
    else send("history-model", { query });
  }

  function renderHistoryModel(model) {
    if (!historyState || !model) return;
    if (String(model.query || "") !== historyState.input.value) return;
    const { list } = historyState;
    const rows = [];
    list.replaceChildren();
    for (const day of model.days || []) {
      const heading = document.createElement("div");
      heading.textContent = day.label;
      heading.style.cssText = "position:sticky;top:0;padding:9px 7px 5px;background:#202124;color:#8ab4f8;font-size:12px;font-weight:600";
      list.append(heading);
      for (const entry of day.rows || []) {
        const row = document.createElement("button");
        row.type = "button";
        row.style.cssText = "display:grid;grid-template-columns:5ch minmax(0,1fr);gap:8px;width:100%;padding:6px 7px;border:0;border-radius:5px;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer";
        const time = document.createElement("span");
        time.textContent = entry.time;
        time.style.cssText = "color:#9aa0a6;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace";
        const text = document.createElement("span");
        const title = document.createElement("strong");
        title.textContent = entry.title || entry.url;
        title.style.cssText = "display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500";
        const url = document.createElement("small");
        url.textContent = entry.url;
        url.style.cssText = "display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#9aa0a6";
        text.append(title, url);
        row.append(time, text);
        const index = rows.length;
        row.onmouseenter = () => selectHistoryIndex(index);
        row.onclick = () => { selectHistoryIndex(index); openSelectedHistory(false); };
        list.append(row);
        rows.push({ url: entry.url, dayStart: entry.dayStart, row });
      }
    }
    if (rows.length === 0) {
      const empty = document.createElement("div");
      empty.textContent = model.query ? `No history matches ${model.query}` : "No history yet";
      empty.style.cssText = "padding:14px 7px;color:#9aa0a6";
      list.append(empty);
    }
    historyState.rows = rows;
    // A cap that looks like the whole history is what made the omnibox misleading, so say
    // when there is more behind the one being shown.
    historyState.count.textContent = model.truncated
      ? `${model.shown} of ${model.total}`
      : `${model.total} ${model.total === 1 ? "visit" : "visits"}`;
    // After a delete the row under the cursor is gone; staying at the same offset lands on
    // what took its place, which is what makes repeated deletes usable.
    const resume = historyState.keepSelection;
    historyState.keepSelection = null;
    selectHistoryIndex(resume === null || resume === undefined ? 0 : Math.min(resume, rows.length - 1));
  }

  function showHistory() {
    cancelTransient(false);
    const host = document.createElement("div");
    host.id = "__tweb_history__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483646;display:flex;align-items:flex-start;justify-content:center;padding-top:6vh;background:#0007;pointer-events:auto";
    const shadow = host.attachShadow({ mode: "open" });
    const panel = document.createElement("div");
    panel.style.cssText = "box-sizing:border-box;display:flex;flex-direction:column;width:min(860px,calc(100vw - 32px));max-height:82vh;padding:8px;border:1px solid #5f6368;border-radius:8px;background:#202124;color:#e8eaed;box-shadow:0 12px 36px #000b;font:13px/1.4 system-ui,-apple-system,sans-serif";
    const header = document.createElement("div");
    header.style.cssText = "display:flex;align-items:center;gap:8px;padding:2px 4px 8px";
    const input = document.createElement("input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = "Search all history";
    input.style.cssText = "flex:1;box-sizing:border-box;min-width:0;padding:7px 9px;border:1px solid #5f6368;border-radius:6px;outline:0;background:#303134;color:#f8f9fa;font:14px/1.3 system-ui,-apple-system,sans-serif";
    const count = document.createElement("span");
    count.style.cssText = "color:#bdc1c6;font:11px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap";
    header.append(input, count);
    const hint = document.createElement("div");
    hint.textContent = "↑/↓ move · Enter open · Shift-Enter new tab · Ctrl-D delete · Esc close";
    hint.style.cssText = "padding:0 5px 7px;color:#9aa0a6;font-size:11px";
    const list = document.createElement("div");
    list.setAttribute("role", "listbox");
    list.style.cssText = "flex:1;min-height:0;overflow:auto;padding:0 2px 4px";
    input.addEventListener("input", () => requestHistoryModel());
    input.addEventListener("keydown", (event) => {
      // The overlay owns its keys; letting them reach the page would scroll it behind the
      // panel and typing would fire normal-mode shortcuts.
      event.stopPropagation();
      const rows = historyRows();
      if (event.code === "Escape") {
        event.preventDefault();
        cancelHistory();
      } else if (event.code === "ArrowDown" || event.ctrlKey && event.key.toLowerCase() === "j") {
        event.preventDefault();
        if (rows.length) selectHistoryIndex(historyState.selected + 1);
      } else if (event.code === "ArrowUp" || event.ctrlKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (rows.length) selectHistoryIndex(historyState.selected - 1);
      } else if (event.code === "Enter") {
        event.preventDefault();
        openSelectedHistory(event.shiftKey);
      } else if (event.ctrlKey && event.key.toLowerCase() === "d") {
        event.preventDefault();
        deleteSelectedHistory();
      }
    });
    panel.append(header, hint, list);
    shadow.append(panel);
    document.documentElement.append(host);
    paintNow();
    historyState = { host, input, list, count, rows: [], selected: 0, keepSelection: null };
    setMode("history", "…");
    requestHistoryModel();
    requestAnimationFrame(() => input.focus());
  }

  // --- bookmarks (`b` / `B`) ---
  //
  // Vimium's "search bookmarks": the same filter-as-you-type list as history, over tweb's own
  // bookmarks (`:bookmark` adds) and the user's Chrome bookmarks, read only. Main owns both sources
  // (bookmarks.cjs); this is the view. `B` opens the pick in a new tab, as Vimium's does.
  //
  // The list's own keys are the history page's: the input holds the focus so letters filter, which
  // is why moving is ↑/↓ or Ctrl-J/K and deleting is Ctrl-D rather than bare j/k/x.

  function cancelBookmarks(restoreMode = true) {
    bookmarksState?.host.remove();
    bookmarksState = null;
    if (restoreMode) normalMode();
  }

  function selectBookmarkIndex(index) {
    const rows = bookmarksState?.rows || [];
    if (!bookmarksState || rows.length === 0) {
      setMode("bookmarks", bookmarksState ? "0" : "");
      return;
    }
    const count = rows.length;
    bookmarksState.selected = ((index % count) + count) % count;
    for (const [rowIndex, entry] of rows.entries()) {
      const selected = rowIndex === bookmarksState.selected;
      entry.row.style.background = selected ? "#3c4043" : "transparent";
      entry.row.style.outline = selected ? "1px solid #8ab4f8" : "none";
    }
    rows[bookmarksState.selected].row.scrollIntoView?.({ block: "nearest" });
    setMode("bookmarks", `${bookmarksState.selected + 1}/${count}`);
  }

  function openSelectedBookmark(newTab) {
    const entry = bookmarksState?.rows[bookmarksState.selected];
    if (!entry) return;
    const inNewTab = newTab || bookmarksState.newTab;
    cancelBookmarks(false);
    send(inNewTab ? "new-tab" : "navigate", entry.url);
  }

  function deleteSelectedBookmark() {
    const entry = bookmarksState?.rows[bookmarksState.selected];
    if (!entry) return;
    // A Chrome row is read only: tweb never writes Chrome's file.
    if (entry.source !== "tweb") {
      flash("Chrome bookmark · read only");
      return;
    }
    bookmarksState.keepSelection = bookmarksState.selected;
    send("bookmark-delete", { url: entry.url, query: bookmarksState.input.value });
  }

  function renderBookmarksModel(model) {
    if (!bookmarksState || !model) return;
    // The list re-asks on every keystroke; a reply to a query already moved past is dropped.
    if (String(model.query || "") !== bookmarksState.input.value) return;
    const { list } = bookmarksState;
    const rows = [];
    list.replaceChildren();
    for (const entry of model.rows || []) {
      const row = document.createElement("button");
      row.type = "button";
      row.style.cssText = "display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:8px;width:100%;padding:6px 7px;border:0;border-radius:5px;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer";
      const text = document.createElement("span");
      const title = document.createElement("strong");
      title.textContent = entry.name || entry.url;
      title.style.cssText = "display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500";
      const url = document.createElement("small");
      url.textContent = entry.folder ? `${entry.folder} · ${entry.url}` : entry.url;
      url.style.cssText = "display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#9aa0a6";
      text.append(title, url);
      // Which source the row came from: only `tweb` rows delete.
      const source = document.createElement("span");
      source.textContent = entry.source === "chrome" ? "Chrome" : "tweb";
      source.style.cssText = `padding:1px 6px;border:1px solid #9aa0a666;border-radius:4px;color:${entry.source === "chrome" ? "#9aa0a6" : "#8ab4f8"};font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace`;
      row.append(text, source);
      const index = rows.length;
      row.onmouseenter = () => selectBookmarkIndex(index);
      row.onclick = () => { selectBookmarkIndex(index); openSelectedBookmark(false); };
      list.append(row);
      rows.push({ url: entry.url, source: entry.source, row });
    }
    if (rows.length === 0) {
      const empty = document.createElement("div");
      empty.textContent = model.query ? `No bookmarks match ${model.query}` : "No bookmarks yet · :bookmark adds this page";
      empty.style.cssText = "padding:14px 7px;color:#9aa0a6";
      list.append(empty);
    }
    bookmarksState.rows = rows;
    bookmarksState.count.textContent = `${model.tweb || 0} tweb · ${model.chrome || 0} Chrome`;
    // Why Chrome's half is missing, when it is: an empty half must not read as "no bookmarks".
    bookmarksState.footer.textContent = model.note || "";
    bookmarksState.footer.style.display = model.note ? "block" : "none";
    const resume = bookmarksState.keepSelection;
    bookmarksState.keepSelection = null;
    selectBookmarkIndex(resume === null || resume === undefined ? 0 : Math.min(resume, rows.length - 1));
  }

  function showBookmarks(newTab = false) {
    cancelTransient(false);
    const host = document.createElement("div");
    host.id = "__tweb_bookmarks__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483646;display:flex;align-items:flex-start;justify-content:center;padding-top:6vh;background:#0007;pointer-events:auto";
    const shadow = host.attachShadow({ mode: "open" });
    const panel = document.createElement("div");
    panel.style.cssText = "box-sizing:border-box;display:flex;flex-direction:column;width:min(860px,calc(100vw - 32px));max-height:82vh;padding:8px;border:1px solid #5f6368;border-radius:8px;background:#202124;color:#e8eaed;box-shadow:0 12px 36px #000b;font:13px/1.4 system-ui,-apple-system,sans-serif";
    const header = document.createElement("div");
    header.style.cssText = "display:flex;align-items:center;gap:8px;padding:2px 4px 8px";
    const input = document.createElement("input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = newTab ? "Search bookmarks · opens in a new tab" : "Search bookmarks";
    input.style.cssText = "flex:1;box-sizing:border-box;min-width:0;padding:7px 9px;border:1px solid #5f6368;border-radius:6px;outline:0;background:#303134;color:#f8f9fa;font:14px/1.3 system-ui,-apple-system,sans-serif";
    const count = document.createElement("span");
    count.style.cssText = "color:#bdc1c6;font:11px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap";
    header.append(input, count);
    const hint = document.createElement("div");
    hint.textContent = "↑/↓ or Ctrl-J/K move · Enter open · Shift-Enter new tab · Ctrl-D delete (tweb only) · Esc close";
    hint.style.cssText = "padding:0 5px 7px;color:#9aa0a6;font-size:11px";
    const list = document.createElement("div");
    list.setAttribute("role", "listbox");
    list.style.cssText = "flex:1;min-height:0;overflow:auto;padding:0 2px 4px";
    const footer = document.createElement("div");
    footer.style.cssText = "display:none;padding:6px 5px 0;color:#fdd663;font-size:11px";
    input.addEventListener("input", () => send("bookmarks-model", { query: input.value }));
    input.addEventListener("keydown", (event) => handleBookmarksKey(event));
    panel.append(header, hint, list, footer);
    shadow.append(panel);
    document.documentElement.append(host);
    paintNow();
    bookmarksState = { host, input, list, count, footer, rows: [], selected: 0, keepSelection: null, newTab };
    setMode("bookmarks", "…");
    send("bookmarks-model", { query: "" });
    requestAnimationFrame(() => input.focus());
  }

  // The list owns every key while it is open; none reaches the page or the normal-mode table.
  function handleBookmarksKey(event) {
    if (!bookmarksState) return false;
    event.stopPropagation();
    const key = String(event.key || "");
    const rows = bookmarksState.rows;
    if (event.code === "Escape" || key === "Escape") {
      event.preventDefault();
      cancelBookmarks();
    } else if (event.code === "ArrowDown" || (event.ctrlKey && key.toLowerCase() === "j")) {
      event.preventDefault();
      if (rows.length) selectBookmarkIndex(bookmarksState.selected + 1);
    } else if (event.code === "ArrowUp" || (event.ctrlKey && key.toLowerCase() === "k")) {
      event.preventDefault();
      if (rows.length) selectBookmarkIndex(bookmarksState.selected - 1);
    } else if (event.code === "Enter" || key === "Enter") {
      event.preventDefault();
      openSelectedBookmark(event.shiftKey);
    } else if (event.ctrlKey && key.toLowerCase() === "d") {
      event.preventDefault();
      deleteSelectedBookmark();
    }
    return true;
  }

  // --- downloads page ---
  //
  // Chrome's answer to "where did my file go" is a shelf plus chrome://downloads. The
  // badge is the shelf; this is the list. It reads downloads.jsonl, which main appends to
  // when a transfer settles, so a file downloaded an hour ago is still findable after the
  // badge is long gone.
  //
  // The row's headline is the ABSOLUTE PATH, not the filename. In a GUI "Show in folder"
  // is the useful action; in a terminal the path itself is the useful thing, because the
  // user can act on it with the tools they already have.

  function cancelDownloads(restoreMode = true) {
    downloadsState?.host.remove();
    downloadsState = null;
    if (restoreMode) normalMode();
  }

  function downloadRowsList() {
    return downloadsState?.rows || [];
  }

  function selectDownloadIndex(index) {
    const rows = downloadRowsList();
    if (!downloadsState || rows.length === 0) {
      setMode("downloads", downloadsState ? "0" : "");
      return;
    }
    const count = rows.length;
    downloadsState.selected = ((index % count) + count) % count;
    for (const [rowIndex, entry] of rows.entries()) {
      const selected = rowIndex === downloadsState.selected;
      entry.row.style.background = selected ? "#3c4043" : "transparent";
      entry.row.style.outline = selected ? "1px solid #8ab4f8" : "none";
    }
    rows[downloadsState.selected].row.scrollIntoView({ block: "nearest" });
    setMode("downloads", `${downloadsState.selected + 1}/${count}`);
  }

  // Copying the path is the terminal's "Show in folder": it puts the one thing the user
  // needs onto the clipboard, ready to paste into the shell they are already in.
  function copySelectedDownloadPath() {
    const entry = downloadRowsList()[downloadsState?.selected];
    if (!entry?.path) return;
    send("copy-text", entry.path);
    downloadsState.hint.textContent = `Copied ${entry.path}`;
    paintNow();
  }

  function openSelectedDownload(newTab) {
    const entry = downloadRowsList()[downloadsState?.selected];
    if (!entry?.path) return;
    cancelDownloads(false);
    send(newTab ? "new-tab" : "navigate", `file://${entry.path}`);
  }

  function requestDownloadsModel() {
    if (!downloadsState) return;
    send("downloads-model", { query: downloadsState.input.value });
  }

  function renderDownloadsModel(model) {
    if (!downloadsState || !model) return;
    if (String(model.query || "") !== downloadsState.input.value) return;
    const { list } = downloadsState;
    const rows = [];
    list.replaceChildren();
    for (const entry of model.rows || []) {
      const row = document.createElement("button");
      row.type = "button";
      row.style.cssText = "display:grid;grid-template-columns:8ch minmax(0,1fr);gap:8px;width:100%;padding:6px 7px;border:0;border-radius:5px;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer";
      const state = document.createElement("span");
      // A cancelled row is not a failure and must not read as one — the user did that on
      // purpose, and the row exists to explain why there is no file.
      state.textContent = entry.state === "completed" ? (entry.origin === "print" ? "print" : "done")
        : entry.state === "cancelled" ? "cancel"
        : "failed";
      state.style.cssText = `color:${entry.state === "completed" ? "#81c995" : entry.state === "cancelled" ? "#9aa0a6" : "#f28b82"};font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace`;
      const text = document.createElement("span");
      const title = document.createElement("strong");
      title.textContent = entry.path || entry.filename;
      title.style.cssText = "display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500";
      const meta = document.createElement("small");
      meta.textContent = entry.url;
      meta.style.cssText = "display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#9aa0a6";
      text.append(title, meta);
      row.append(state, text);
      const index = rows.length;
      row.onmouseenter = () => selectDownloadIndex(index);
      row.onclick = () => { selectDownloadIndex(index); copySelectedDownloadPath(); };
      list.append(row);
      rows.push({ path: entry.path, filename: entry.filename, row });
    }
    if (rows.length === 0) {
      const empty = document.createElement("div");
      empty.textContent = model.query ? `No downloads match ${model.query}` : "No downloads yet";
      empty.style.cssText = "padding:14px 7px;color:#9aa0a6";
      list.append(empty);
    }
    downloadsState.rows = rows;
    downloadsState.count.textContent = model.truncated
      ? `${model.shown} of ${model.total}`
      : `${model.total} ${model.total === 1 ? "file" : "files"}`;
    selectDownloadIndex(0);
  }

  function showDownloads() {
    cancelTransient(false);
    const host = document.createElement("div");
    host.id = "__tweb_downloads__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483646;display:flex;align-items:flex-start;justify-content:center;padding-top:6vh;background:#0007;pointer-events:auto";
    const shadow = host.attachShadow({ mode: "open" });
    const panel = document.createElement("div");
    panel.style.cssText = "box-sizing:border-box;display:flex;flex-direction:column;width:min(860px,calc(100vw - 32px));max-height:82vh;padding:8px;border:1px solid #5f6368;border-radius:8px;background:#202124;color:#e8eaed;box-shadow:0 12px 36px #000b;font:13px/1.4 system-ui,-apple-system,sans-serif";
    const header = document.createElement("div");
    header.style.cssText = "display:flex;align-items:center;gap:8px;padding:2px 4px 8px";
    const input = document.createElement("input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = "Search downloads";
    input.style.cssText = "flex:1;box-sizing:border-box;min-width:0;padding:7px 9px;border:1px solid #5f6368;border-radius:6px;outline:0;background:#303134;color:#f8f9fa;font:14px/1.3 system-ui,-apple-system,sans-serif";
    const count = document.createElement("span");
    count.style.cssText = "color:#bdc1c6;font:11px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap";
    header.append(input, count);
    const hint = document.createElement("div");
    hint.textContent = "↑/↓ move · Enter copy path · Shift-Enter open the file · Esc close";
    hint.style.cssText = "padding:0 5px 7px;color:#9aa0a6;font-size:11px";
    const list = document.createElement("div");
    list.setAttribute("role", "listbox");
    list.style.cssText = "flex:1;min-height:0;overflow:auto;padding:0 2px 4px";
    input.addEventListener("input", () => requestDownloadsModel());
    input.addEventListener("keydown", (event) => {
      // The overlay owns its keys, exactly as the history page does: letting them through
      // would scroll the page behind the panel and fire normal-mode shortcuts.
      event.stopPropagation();
      const rows = downloadRowsList();
      if (event.code === "Escape") {
        event.preventDefault();
        cancelDownloads();
      } else if (event.code === "ArrowDown" || event.ctrlKey && event.key.toLowerCase() === "j") {
        event.preventDefault();
        if (rows.length) selectDownloadIndex(downloadsState.selected + 1);
      } else if (event.code === "ArrowUp" || event.ctrlKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (rows.length) selectDownloadIndex(downloadsState.selected - 1);
      } else if (event.code === "Enter") {
        event.preventDefault();
        if (event.shiftKey) openSelectedDownload(false);
        else copySelectedDownloadPath();
      }
    });
    panel.append(header, hint, list);
    shadow.append(panel);
    document.documentElement.append(host);
    paintNow();
    downloadsState = { host, input, list, count, hint, rows: [], selected: 0 };
    setMode("downloads", "…");
    requestDownloadsModel();
    requestAnimationFrame(() => input.focus());
  }

  // --- file chooser ---
  //
  // Chrome opens a native picker. A tmux pane cannot draw one, and Chromium's own attempt
  // from an offscreen window produces nothing at all — the button looks alive and does
  // nothing. This is what replaces it: a path prompt with Tab completion.
  //
  // It is not a consolation prize. The terminal user already knows the path — they got
  // there with ls, fd or fzf — so typing it with completion beats clicking through Finder.
  // What genuinely has no terminal equivalent is dragging a file in from Finder, and
  // nothing here pretends otherwise.

  function cancelFileChooser(deliver = true) {
    if (!fileChooserState) return;
    const host = fileChooserState.host;
    fileChooserState = null;
    host.remove();
    // Chromium is waiting for an answer either way. An unanswered chooser leaves the page
    // believing a dialog is still open, which is the state this path exists to avoid.
    if (deliver) send("file-chooser-resolve", { paths: [] });
    normalMode();
  }

  function submitFileChooser() {
    if (!fileChooserState) return;
    // Several paths separated by whitespace is how a shell user says "these files"; a
    // filename containing a space is spelled with a comma instead, which the split honours.
    const raw = fileChooserState.input.value.trim();
    const paths = raw.includes(",")
      ? raw.split(",").map((entry) => entry.trim()).filter(Boolean)
      : raw.split(/\s+/).filter(Boolean);
    if (paths.length === 0) {
      cancelFileChooser();
      return;
    }
    const host = fileChooserState.host;
    fileChooserState = null;
    host.remove();
    send("file-chooser-resolve", { paths });
    normalMode();
  }

  function requestFileChooserCompletion() {
    if (!fileChooserState) return;
    send("file-chooser-completion", {
      value: fileChooserState.input.value,
      accept: fileChooserState.accept,
    });
  }

  function renderFileChooserCompletion(model) {
    if (!fileChooserState || !model) return;
    if (String(model.value || "") !== fileChooserState.input.value) return;
    fileChooserState.completed = String(model.completed || "");
    const { list } = fileChooserState;
    list.replaceChildren();
    for (const item of model.entries || []) {
      const row = document.createElement("div");
      row.textContent = item.directory ? `${item.name}/` : item.name;
      row.style.cssText = `padding:3px 9px;color:${item.directory ? "#8ab4f8" : "#e8eaed"};font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap`;
      list.append(row);
    }
    if (model.truncated) {
      const more = document.createElement("div");
      more.textContent = `… ${model.truncated} more`;
      more.style.cssText = "padding:3px 9px;color:#9aa0a6;font:11px ui-monospace,SFMono-Regular,Menlo,monospace";
      list.append(more);
    }
    list.style.display = (model.entries || []).length ? "block" : "none";
    setMode("chooser", (model.entries || []).length ? String(model.total) : "");
    paintNow();
  }

  function showFileChooser(request) {
    // A reopen after a bad path must replace the panel, not stack a second one over it.
    fileChooserState?.host.remove();
    fileChooserState = null;
    cancelTransient(false);
    const host = document.createElement("div");
    host.id = "__tweb_file_chooser__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483646;display:flex;align-items:flex-start;justify-content:center;padding-top:6vh;background:#0007;pointer-events:auto";
    const shadow = host.attachShadow({ mode: "open" });
    const panel = document.createElement("div");
    panel.style.cssText = "box-sizing:border-box;display:flex;flex-direction:column;width:min(760px,calc(100vw - 32px));max-height:72vh;padding:8px;border:2px solid #f6a723;border-radius:8px;background:#202124;color:#e8eaed;box-shadow:0 12px 36px #000b;font:13px/1.4 system-ui,-apple-system,sans-serif";
    const heading = document.createElement("div");
    // Naming the accept filter matters: a user offered fewer files than they expected
    // should be able to see that the PAGE asked for that, rather than suspect the chooser.
    heading.textContent = request.multiple
      ? `Choose files to upload${request.accept ? ` (${request.accept})` : ""}`
      : `Choose a file to upload${request.accept ? ` (${request.accept})` : ""}`;
    heading.style.cssText = "padding:2px 5px 7px;color:#f6a723;font-size:12px;font-weight:600";
    const input = document.createElement("input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = String(request.start || "");
    input.placeholder = "~/Downloads/photo.png";
    input.style.cssText = "box-sizing:border-box;width:100%;padding:8px 10px;border:1px solid #5f6368;border-radius:6px;outline:0;background:#303134;color:#f8f9fa;font:13px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace";
    const hint = document.createElement("div");
    // A mistyped path is the failure mode a path prompt has and a GUI picker cannot. It
    // must say so rather than close silently, which would be the "looked like it worked"
    // shape this whole prompt exists to avoid.
    hint.textContent = request.error || (request.multiple
      ? "Tab complete · space or comma separates several files · Enter upload · Esc cancel"
      : "Tab complete · Enter upload · Esc cancel");
    hint.style.cssText = `padding:6px 5px 5px;color:${request.error ? "#f28b82" : "#9aa0a6"};font-size:11px`;
    const list = document.createElement("div");
    list.style.cssText = "display:none;flex:1;min-height:0;overflow:auto;padding:2px 0 3px";
    input.addEventListener("input", () => requestFileChooserCompletion());
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.code === "Escape") {
        event.preventDefault();
        cancelFileChooser();
      } else if (event.code === "Tab") {
        event.preventDefault();
        if (fileChooserState?.completed && fileChooserState.completed !== input.value) {
          input.value = fileChooserState.completed;
        }
        requestFileChooserCompletion();
      } else if (event.code === "Enter") {
        event.preventDefault();
        submitFileChooser();
      }
    });
    panel.append(heading, input, hint, list);
    shadow.append(panel);
    document.documentElement.append(host);
    paintNow();
    fileChooserState = { host, input, list, accept: String(request.accept || ""), completed: "" };
    setMode("chooser", "…");
    requestFileChooserCompletion();
    requestAnimationFrame(() => {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
  }

  function targetPoint(item) {
    return {
      x: Math.max(0, Math.floor(item.rect.left + item.rect.width / 2)),
      y: Math.max(0, Math.floor(item.rect.top + item.rect.height / 2)),
    };
  }

  function makeOutline(rect, color) {
    const outline = document.createElement("div");
    outline.style.cssText = [
      "position:fixed", `left:${rect.left}px`, `top:${rect.top}px`, `width:${rect.width}px`, `height:${rect.height}px`,
      `outline:2px solid ${color}`, "outline-offset:1px", "background:transparent", "z-index:2147483645", "pointer-events:none",
    ].join(";");
    document.documentElement.append(outline);
    return outline;
  }

  function flash(message, ms = 650) {
    setMode("normal", message);
    setTimeout(normalMode, ms);
  }

  function updateOutline(outline, rect) {
    outline.style.left = `${rect.left}px`;
    outline.style.top = `${rect.top}px`;
    outline.style.width = `${rect.width}px`;
    outline.style.height = `${rect.height}px`;
  }

  // The end that just moved, as a rect. Following the whole selection instead
  // would drag the page to the far end of it — a page-wide selection would snap
  // straight to the top the moment `V` made it.
  function focusRect(selection) {
    if (!selection.focusNode) return null;
    const probe = document.createRange();
    try {
      probe.setStart(selection.focusNode, selection.focusOffset);
      probe.setEnd(selection.focusNode, selection.focusOffset);
    } catch (error) {
      return null;
    }
    const rect = probe.getBoundingClientRect();
    return rect.height || rect.width ? rect : null;
  }

  // Selection is per document, so a target inside a frame has to be selected
  // through that frame's own selection — the parent's would silently stay empty.
  function visualDocument() {
    return visualState?.element?.ownerDocument || document;
  }

  function visualSelection() {
    return (visualDocument().defaultView || window).getSelection();
  }

  // Motions can now leave the block they started in, so a selection that runs off
  // the viewport has to be followed.
  function scrollSelectionIntoView(selection) {
    // `V` selects the page; there is no "the selection" to bring into view, and
    // the caret is the only thing worth following once it exists.
    if (visualState?.pageSelection && !visualState.caret) return;
    const rect = focusRect(selection);
    if (!rect) return;
    const margin = 40;
    let top = 0;
    if (rect.top < margin) top = rect.top - margin;
    else if (rect.bottom > innerHeight - margin) top = rect.bottom - (innerHeight - margin);
    if (top) scrollBy({ top, behavior: "instant" });
  }

  // A collapsed range has no width, so the caret needs its own filled bar; the
  // block outline stays put, otherwise `c` reads as "the selection vanished".
  function updateCaretBar(rect) {
    if (!visualState.caretBar) {
      const bar = document.createElement("div");
      bar.style.cssText = ["position:fixed", "width:2px", "background:#fdd663",
        "box-shadow:0 0 0 1px rgba(0,0,0,.55)", "z-index:2147483646", "pointer-events:none"].join(";");
      document.documentElement.append(bar);
      visualState.caretBar = bar;
    }
    const bar = visualState.caretBar;
    bar.style.left = `${rect.left}px`;
    bar.style.top = `${rect.top}px`;
    bar.style.height = `${rect.height || 16}px`;
  }

  function removeCaretBar() {
    visualState?.caretBar?.remove();
    if (visualState) visualState.caretBar = null;
  }

  // Where a link or image pick is now. The picker measured it once, and the page can
  // scroll under it afterwards, so carry that rect along by however far its element moved.
  function pickedRect() {
    const then = visualState.elementRectAtPick;
    const now = then && visualState.element?.getBoundingClientRect?.();
    if (!now) return visualState.rect;
    const { left, top, width, height } = visualState.rect;
    return { left: left + now.left - then.left, top: top + now.top - then.top, width, height };
  }

  // The selection, painted by the engine into the text it covers (the CSS Custom Highlight
  // API), with the page's own selection colour turned off while visual mode is up.
  //
  // It used to be the page's native selection plus one yellow outline around the range's
  // bounding box. A selection that ends mid-line has a bounding box wider than the text, so
  // the yellow box took in lines and words that were not selected, and the native colour —
  // whatever the site's `::selection` says, light blue by default — broke off between
  // blocks and line boxes inside it. Two colours that disagree on what is selected. A
  // highlight paints exactly the glyphs the range covers, line by line, and moves with them
  // when the page scrolls, so nothing has to be redrawn to keep up.
  //
  // In caret mode the block the hint picked stays faintly tinted, as context for the caret.
  // A range in a shadow tree falls back to the outline: a `::highlight` rule applies only in
  // the tree scope of the stylesheet that holds it, and ours is in the document.
  const VISUAL_HIGHLIGHT = "tweb-visual";
  const VISUAL_BLOCK_HIGHLIGHT = "tweb-visual-block";
  const VISUAL_HIGHLIGHT_STYLE = [
    `::highlight(${VISUAL_HIGHLIGHT}){background-color:rgba(253,214,99,.55)}`,
    `::highlight(${VISUAL_BLOCK_HIGHLIGHT}){background-color:rgba(253,214,99,.16)}`,
    "::selection{background-color:transparent !important}",
    "*::selection{background-color:transparent !important}",
  ].join("\n");

  function highlightRegistry() {
    const view = visualDocument().defaultView || window;
    return view.CSS?.highlights && typeof view.Highlight === "function"
      ? { registry: view.CSS.highlights, Highlight: view.Highlight } : null;
  }

  function inDocumentTree(range) {
    return range && !(range.commonAncestorContainer?.getRootNode?.() instanceof ShadowRoot);
  }

  function paintVisualHighlight() {
    if (!visualState) return;
    const api = highlightRegistry();
    const selection = visualSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    if (!api || !visualState.selectionMade || !inDocumentTree(range)) {
      clearVisualHighlight();
      return;
    }
    const doc = visualDocument();
    if (!visualState.highlightStyle?.isConnected) {
      const style = doc.createElement("style");
      style.id = "__tweb_visual_highlight__";
      style.textContent = VISUAL_HIGHLIGHT_STYLE;
      (doc.head || doc.documentElement).append(style);
      visualState.highlightStyle = style;
    }
    // Copies: the selection's own range is replaced by every `modify`, and a highlight
    // holding it would keep painting where the selection used to be.
    if (visualState.caret || range.collapsed) api.registry.delete(VISUAL_HIGHLIGHT);
    else api.registry.set(VISUAL_HIGHLIGHT, new api.Highlight(range.cloneRange()));
    const block = visualState.caret && inDocumentTree(visualState.blockRange) ? visualState.blockRange : null;
    if (block) api.registry.set(VISUAL_BLOCK_HIGHLIGHT, new api.Highlight(block));
    else api.registry.delete(VISUAL_BLOCK_HIGHLIGHT);
    // A caret on a link or image pick has no block range, so its outline stays the context.
    visualState.highlighted = !visualState.caret || Boolean(block);
    paintNow();
  }

  function clearVisualHighlight() {
    if (!visualState) return;
    const api = highlightRegistry();
    api?.registry.delete(VISUAL_HIGHLIGHT);
    api?.registry.delete(VISUAL_BLOCK_HIGHLIGHT);
    visualState.highlightStyle?.remove();
    visualState.highlightStyle = null;
    visualState.highlighted = false;
  }

  // Places the outline and the caret bar, and nothing else. It is apart from
  // updateVisualSelection because the page keeps moving after a key is handled: Chromium
  // scrolls the moved caret into view, a page with `scroll-behavior: smooth` animates that
  // over the next frames, and an inner scroller moves its text without the window
  // scrolling at all. Drawn only on keys, the box stayed where the text used to be and
  // the selection showed up somewhere else — so scroll and resize redraw it too.
  function drawVisualSelection() {
    if (!visualState) return;
    placeVisualKeys();
    if (!visualState.selectionMade) {
      updateOutline(visualState.outline, pickedRect());
      return;
    }
    const selection = visualSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    // The highlight is the selection's picture; a box around it would only add the
    // bounding-box shape back.
    visualState.outline.style.display = visualState.highlighted ? "none" : "";
    if (visualState.caret) {
      // A collapsed range measures 0x0 when its container is an element rather than a text
      // node, which is the usual case after collapsing to a selection start — so the bar
      // was drawn at the viewport's top-left corner instead of on the caret. Measure the
      // character the caret sits in front of, the same way the terminal cursor does.
      updateCaretBar(rect.width || rect.height ? rect : firstCharacterRect(range) || rect);
      if (visualState.pageSelection) return;
      // The block keeps its outline as context for the caret. It is held as a range, not a
      // rect, so it moves with the text it outlines.
      const block = visualState.blockRange?.getBoundingClientRect() || pickedRect();
      if (block.width || block.height) updateOutline(visualState.outline, block);
      return;
    }
    removeCaretBar();
    if (visualState.pageSelection) {
      updateOutline(visualState.outline, { left: 1, top: 1, width: innerWidth - 2, height: innerHeight - 2 });
    } else if (rect.width || rect.height) {
      updateOutline(visualState.outline, rect);
    }
  }

  function updateVisualSelection() {
    if (!visualState?.selectionMade) return;
    const selection = visualSelection();
    if (!selection?.rangeCount) return;
    showVisualKeys(selection.toString().length);
    scrollSelectionIntoView(selection);
    paintVisualHighlight();
    drawVisualSelection();
    // Takes the terminal cursor away while the visual caret is up, and gives it back to a
    // focused field when `v` leaves the caret.
    reportCaret();
  }

  // The caret starts where the selection starts — except when that point is
  // scrolled off, as it is for `V`'s whole-page selection: collapsing there would
  // put the caret out of sight and yank the page to the top. Start at the top of
  // what is actually on screen instead, which is still inside the selection.
  function visibleSelectionStart(range) {
    const fallback = { node: range.startContainer, offset: range.startOffset };
    const owner = range.startContainer?.ownerDocument || document;
    // Both the range and the probe belong to the target's document, and a frame
    // measures points against itself — so shift out of our coordinates first.
    const shift = frameOffset(owner);
    if (range.getBoundingClientRect().top + shift.y >= 0) return fallback;
    if (typeof owner.caretRangeFromPoint !== "function") return fallback;
    for (const y of [8, 40, 80, 140]) {
      const probe = owner.caretRangeFromPoint(8 - shift.x, y - shift.y);
      const node = probe?.startContainer;
      if (node && range.intersectsNode?.(node)) return { node, offset: probe.startOffset };
    }
    return fallback;
  }

  // `c` used to work on text targets only: picking a link or an image left no
  // selection at all, so there was no way to drop into caret mode. Anchor the caret
  // at the nearest text position to that spot instead.
  function firstTextNode(root) {
    if (!root || root.nodeType !== Node.ELEMENT_NODE) return null;
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => (node.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    return walker.nextNode();
  }

  function caretRangeFor(item) {
    const text = firstTextNode(item.element);
    if (text) {
      const range = item.element.ownerDocument.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 0);
      return range;
    }
    // An image carries no text of its own, so probe around it: the nearest caret
    // position is next to it, and the motions can walk from there.
    const rect = item.rect;
    const probes = [
      [rect.left + 1, rect.top + 1],
      [rect.left + rect.width / 2, rect.top + rect.height / 2],
      [rect.left, Math.min(innerHeight - 1, rect.top + rect.height + 4)],
      [rect.left, Math.max(0, rect.top - 4)],
    ];
    const shift = frameOffset(item.element);
    for (const [x, y] of probes) {
      const probe = item.element.ownerDocument.caretRangeFromPoint?.(x - shift.x, y - shift.y);
      if (probe && !ownId(probe.startContainer?.parentElement).startsWith("__tweb_")) return probe;
    }
    return null;
  }

  // Collapsing to the start, not the end: the point of going back to a caret is
  // to pick a new place to start the selection from.
  function enterCaret() {
    const selection = visualSelection();
    if (!visualState || !selection) return;
    if (!visualState.selectionMade) {
      const range = caretRangeFor(visualState);
      if (!range) {
        flash("no caret position");
        return;
      }
      selection.removeAllRanges();
      selection.addRange(range);
      visualState.selectionMade = true;
      visualState.caret = true;
      updateVisualSelection();
      return;
    }
    if (!selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    // Keep the block the hint picked outlined so the caret has visible context.
    visualState.blockRange = range.cloneRange();
    const start = visibleSelectionStart(range);
    selection.collapse(start.node, start.offset);
    visualState.caret = true;
    updateVisualSelection();
  }

  // The caret is already the selection's anchor, so extending from here needs
  // nothing but a mode change.
  function selectFromCaret() {
    if (!visualState?.caret) return;
    visualState.caret = false;
    updateVisualSelection();
  }

  function moveVisualSelection(key) {
    const selection = visualSelection();
    if (!visualState?.selectionMade || !selection?.rangeCount || typeof selection.modify !== "function") return false;
    if (key === "o") {
      const anchorNode = selection.anchorNode;
      const anchorOffset = selection.anchorOffset;
      const focusNode = selection.focusNode;
      const focusOffset = selection.focusOffset;
      selection.collapse(focusNode, focusOffset);
      selection.extend(anchorNode, anchorOffset);
      updateVisualSelection();
      return true;
    }
    const motions = {
      h: ["backward", "character"],
      l: ["forward", "character"],
      b: ["backward", "word"],
      w: ["forward", "word"],
      e: ["forward", "word"],
      k: ["backward", "line"],
      j: ["forward", "line"],
      "0": ["backward", "lineboundary"],
      "$": ["forward", "lineboundary"],
      // The block the hint picked is rarely the whole of what one wants to copy,
      // so motions are free to leave it; these two step whole blocks at a time.
      "{": ["backward", "paragraph"],
      "}": ["forward", "paragraph"],
    };
    const motion = motions[key];
    if (!motion) return false;
    if (visualState.caret) {
      selection.modify("move", motion[0], motion[1]);
      updateVisualSelection();
      return true;
    }
    const anchorNode = selection.anchorNode;
    const anchorOffset = selection.anchorOffset;
    const focusNode = selection.focusNode;
    const focusOffset = selection.focusOffset;
    selection.collapse(focusNode, focusOffset);
    selection.modify("move", motion[0], motion[1]);
    const nextFocusNode = selection.focusNode;
    const nextFocusOffset = selection.focusOffset;
    selection.collapse(anchorNode, anchorOffset);
    try {
      selection.extend(nextFocusNode, nextFocusOffset);
    } catch (error) {
      // Extending across a shadow boundary throws; keep the selection we had.
      selection.extend(focusNode, focusOffset);
    }
    updateVisualSelection();
    return true;
  }

  function cancelVisual(restoreMode = true) {
    if (!visualState) return;
    const hadCaret = Boolean(visualState.caret);
    hideVisualKeys();
    removeCaretBar();
    clearVisualHighlight();
    visualState.outline.remove();
    if (visualState.selectionMade) visualSelection()?.removeAllRanges();
    visualState = null;
    // The terminal cursor was parked on the visual caret, and nothing else reports a
    // caret on an ordinary page — so leaving would strand it on the last position.
    if (hadCaret) reportCaret();
    if (restoreMode) normalMode();
  }

  function enterVisual(item) {
    if (item.kind === "scroll") {
      holdScrollArea(item);
      return;
    }
    if (item.kind === "media") {
      holdMedia(item);
      return;
    }
    const outline = makeOutline(item.rect, "#fdd663");
    let selectionMade = false;
    if (item.kind === "text") {
      const range = item.element.ownerDocument.createRange();
      range.selectNodeContents(item.element);
      const selection = (item.element.ownerDocument.defaultView || window).getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      selectionMade = true;
    }
    const elementRectAtPick = item.element?.getBoundingClientRect?.() || null;
    visualState = { ...item, outline, selectionMade, elementRectAtPick };
    // A control is picked to be pointed at: its hover state (a menu, a tooltip, a canvas node's
    // highlight) shows, and Enter clicks where the pointer already is.
    if (item.kind === "control") send("native-hover", hintClickPoint(item));
    if (selectionMade) updateVisualSelection();
    else showVisualKeys();
  }

  function startVisual() {
    startPicker(visualTargets(), "visual", enterVisual);
  }

  function selectPageText() {
    cancelTransient(false);
    const element = document.body || document.documentElement;
    if (!element) return;
    enterVisual({
      element,
      rect: { left: 0, top: 0, width: innerWidth, height: innerHeight },
      kind: "text",
      link: null,
      image: null,
      imageURL: "",
      pageSelection: true,
    });
  }

  // --- copy menu (`y`) ---
  //
  // `y` used to copy at once, and what it copied depended on where you were: the page URL in
  // normal mode even with text selected, the bitmap, href or text of a `v` pick. Nothing on screen
  // said which. Now `y` opens a menu and the second key names the thing — and every row shows
  // what it would put on the clipboard right now, so the choice is made by reading, not by
  // remembering. A row that cannot apply here stays visible, dimmed, with the reason.
  //
  // `copyMenuRows` is pure (a context in, rows out) so the routing is testable without a page;
  // `copyMenuContext` is the only part that reads the DOM.

  // A field whose value tweb must never preview or copy: a password, or anything the page marks
  // as a credential or card secret.
  const SECRET_AUTOCOMPLETE = /\b(current-password|new-password|one-time-code|cc-number|cc-csc)\b/i;
  function isSecretField(element) {
    if (!element || typeof element.getAttribute !== "function") return false;
    if (element.localName === "input" && String(element.type || "").toLowerCase() === "password") return true;
    return SECRET_AUTOCOMPLETE.test(String(element.getAttribute("autocomplete") || ""));
  }

  function clipText(text, max) {
    const flat = String(text || "").replace(/\s+/g, " ").trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  }

  // Same rule as copy-format.cjs `markdownLink`, which main uses for the page's own link; a
  // sandboxed preload cannot require it, so the rule is stated in both (and a test compares them).
  function markdownLink(text, url) {
    const label = String(text || url || "").replace(/\s+/g, " ").trim().replace(/[[\]\\]/g, (c) => `\\${c}`);
    return `[${label}](${String(url || "").replace(/[()\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`)})`;
  }

  function lineCount(text) {
    const trimmed = String(text || "").replace(/\n+$/, "");
    return trimmed ? trimmed.split("\n").length : 0;
  }

  // The text a `v` pick stands for: the selection made inside it, else the block, a field's value
  // (never a secret one), or an image's alt.
  function pickedText(item) {
    if (isSecretField(item.element)) return "";
    // A target a canvas declared: its pixels hold no text, so it is the text the page gave.
    if (item.declared) return item.text || item.label || "";
    // A caret selects nothing, so its text is the block it sits in — the same thing `v` then
    // `y` has always copied.
    const selectedText = item.selectionMade ? visualSelection()?.toString() || "" : "";
    return selectedText || (typeof item.element.value === "string" ? item.element.value
      : item.element.innerText?.trim() || item.image?.getAttribute?.("alt")
        || item.element.getAttribute?.("alt") || item.element.getAttribute?.("aria-label") || "");
  }

  function imageSize(image, rect) {
    const natural = isTag(image, "img") ? [image.naturalWidth, image.naturalHeight]
      : isTag(image, "video") ? [image.videoWidth, image.videoHeight]
        : isTag(image, "canvas") ? [image.width, image.height] : [0, 0];
    if (natural[0] > 0 && natural[1] > 0) return { width: natural[0], height: natural[1] };
    const box = rect || image?.getBoundingClientRect?.();
    return box ? { width: Math.round(box.width), height: Math.round(box.height) } : null;
  }

  function codeBlockOf(element) {
    return element?.closest?.("pre") || element?.closest?.("code") || null;
  }

  // What the label-picking rows (`yi` `ys` `yc` `yf` with nothing picked) put badges on.
  function copyPickTargets(kind) {
    const roots = collectRoots();
    const all = (selector) => roots.flatMap((root) => [...root.querySelectorAll(selector)]);
    let targets;
    if (kind === "link" || kind === "link-external") {
      // `gx` labels only what the default browser can take (context-menu.cjs `externalOpenable`):
      // a `javascript:` link is a button in disguise and means nothing outside this page.
      const fits = kind === "link" ? (link) => link.href : (link) => /^(https?|mailto):/i.test(link.href || "");
      targets = uniqueVisibleTargets(all("a[href]").filter(fits), () => ({ kind: "link" }));
    } else if (kind === "code") {
      targets = uniqueVisibleTargets(all("pre,code")
        .filter((element) => !(isTag(element, "code") && element.closest("pre")) && element.textContent?.trim()),
      () => ({ kind: "text" }));
    } else {
      // Icons are images too, and a page is full of them; an svg counts only at picture size.
      targets = uniqueVisibleTargets(all("img,picture,canvas,video,svg,[role=img]").filter((element) => {
        if (!isTag(element, "svg")) return true;
        const box = element.getBoundingClientRect();
        return box.width >= 32 && box.height >= 32;
      }), (element) => {
        const image = isTag(element, "picture") || element.getAttribute?.("role") === "img"
          ? element.querySelector?.("img,canvas,svg,video") || element : element;
        return { kind: "image", image, imageURL: imageSource(image) };
      });
      if (kind === "image-src") targets = targets.filter((target) => target.imageURL);
    }
    return targets.sort((left, right) => left.rect.top - right.rect.top || left.rect.left - right.rect.left);
  }

  function copyMenuContext() {
    const page = { url: location.href, title: document.title || "" };
    const targets = {
      image: copyPickTargets("image"),
      link: copyPickTargets("link"),
      code: copyPickTargets("code"),
    };
    targets["image-src"] = targets.image.filter((target) => target.imageURL);
    const counts = Object.fromEntries(Object.entries(targets).map(([kind, list]) => [kind, list.length]));
    const item = visualState;
    if (!item) {
      const selection = window.getSelection?.();
      // A selection inside a password field never reaches toString, but one that merely starts in
      // a field the page marks secret is left out too.
      const secret = isSecretField(activeElement());
      return { picked: null, selection: secret ? "" : selection?.toString() || "", page, counts, targets };
    }
    const image = item.kind === "image" ? item.image || item.element : item.image || null;
    const code = codeBlockOf(item.element);
    return {
      picked: {
        kind: item.kind,
        caret: Boolean(item.caret),
        secret: isSecretField(item.element),
        text: pickedText(item),
        href: item.link?.href || "",
        linkText: item.link?.innerText?.trim() || item.link?.textContent?.trim() || "",
        image: image ? { element: image, url: item.imageURL || imageSource(image), size: imageSize(image) } : null,
        code: code ? code.innerText || code.textContent || "" : "",
      },
      selection: "",
      page,
      counts,
      targets,
    };
  }

  // `yy` (page URL), `yt` (duplicate tab) and `yf` (link URL by hints) are Vimium's and mean what
  // they mean there. Text is `yw`: Vimium leaves it free, and vim's `yw` yanks words.
  const COPY_MENU_KINDS = {
    y: "smart", w: "text", u: "URL", l: "markdown", i: "image", s: "image URL", c: "code", f: "link", t: "tab",
  };

  // Rows in the order the menu shows them. A row with `action` copies; one without carries the
  // `reason` it cannot, shown dimmed.
  function copyMenuRows(ctx) {
    const { picked, page } = ctx;
    const counts = ctx.counts || {};
    const quoted = (text) => `"${clipText(text, 44)}" · ${String(text).length} chars`;
    const labels = (count, noun) => `pick with labels · ${count} ${noun}${count === 1 ? "" : "s"}`;
    const rows = {};

    const text = picked ? (picked.secret ? "" : picked.text) : ctx.selection;
    rows.w = text
      ? { preview: quoted(text), action: { type: "text", text, flash: `text ${text.length} chars` } }
      : { reason: picked?.secret ? "password field" : picked ? "no text here" : "no selection" };

    const url = picked ? picked.href || (picked.kind === "image" ? picked.image?.url : "") || "" : "";
    rows.u = url
      ? { preview: clipText(url, 64), action: { type: "text", text: url, flash: "URL" } }
      : { preview: `${clipText(page.url, 56)} · page`, action: { type: "page-url" } };

    rows.l = picked?.href
      ? (() => {
        const link = markdownLink(picked.linkText || picked.text, picked.href);
        return { preview: clipText(link, 64), action: { type: "text", text: link, flash: "markdown link" } };
      })()
      : { preview: `${clipText(markdownLink(page.title || page.url, page.url), 56)} · page`, action: { type: "page-markdown" } };

    const size = picked?.image?.size;
    const sizeText = size && size.width && size.height ? `${size.width}×${size.height} · ` : "";
    rows.i = picked?.image
      ? { preview: `${sizeText}the picked image`, action: { type: "image" } }
      : counts.image ? { preview: labels(counts.image, "image"), action: { type: "pick", target: "image" } }
        : { reason: "no images" };

    rows.s = picked?.image?.url
      ? { preview: clipText(picked.image.url, 64), action: { type: "text", text: picked.image.url, flash: "image URL" } }
      : picked?.image ? { reason: "the picked image has no URL" }
        : counts["image-src"] ? { preview: labels(counts["image-src"], "image"), action: { type: "pick", target: "image-src" } }
          : { reason: "no image URLs" };

    const code = picked?.code || "";
    rows.c = code
      ? (() => {
        const lines = lineCount(code);
        const flash = `code ${lines} line${lines === 1 ? "" : "s"}`;
        return { preview: `${clipText(code.split("\n")[0], 40)} · ${lines} line${lines === 1 ? "" : "s"}`,
          action: { type: "text", text: code, flash } };
      })()
      : counts.code ? { preview: labels(counts.code, "block"), action: { type: "pick", target: "code" } }
        : { reason: "no code blocks" };

    rows.f = counts.link
      ? { preview: labels(counts.link, "link"), action: { type: "pick", target: "link" } }
      : { reason: "no links" };

    rows.t = { preview: `duplicate this tab · ${clipText(page.url, 48)}`, action: { type: "duplicate-tab" } };

    // `yy` with nothing picked is Vimium's: the page URL, selection or not (`yw` copies the
    // selection). On a `v` pick it is whichever row fits the pick: in a caret the text (a caret is
    // a text cursor), on an image the bitmap, on a link its address, else the text.
    const smart = picked
      ? (picked.caret ? "w" : picked.kind === "image" && picked.image ? "i" : picked.href ? "u" : "w")
      : "u";
    const resolved = rows[smart];
    rows.y = resolved.action
      ? { preview: `= y${smart} · ${resolved.preview}`, action: resolved.action, resolves: smart }
      : { reason: `= y${smart} · ${resolved.reason}`, resolves: smart };

    return ["y", "w", "u", "l", "i", "s", "c", "f", "t"].map((key) => ({
      key, kind: COPY_MENU_KINDS[key], available: Boolean(rows[key].action), ...rows[key],
    }));
  }

  function copyImageRect(element) {
    const box = element?.getBoundingClientRect?.();
    if (!box) return null;
    return {
      x: Math.max(0, Math.floor(box.left)),
      y: Math.max(0, Math.floor(box.top)),
      width: Math.max(1, Math.ceil(box.width)),
      height: Math.max(1, Math.ceil(box.height)),
    };
  }

  // Main fetches the original through the tab's session and falls back to the pixels on screen
  // (a canvas, a video frame, a format the clipboard cannot decode); it says which when done.
  function copyImage(element, src) {
    send("copy-image", { ...(copyImageRect(element) || {}), src: src || "" });
    setMode("normal", "copying image…");
  }

  function runCopyAction(action, ctx) {
    if (action.type === "pick") {
      send("copy-round", { target: action.target });
      return;
    }
    if (visualState) cancelVisual(false);
    if (action.type === "text") {
      send("copy-text", action.text);
      flash(action.flash || "copied");
    } else if (action.type === "page-url") {
      send("copy-url");
      flash("URL");
    } else if (action.type === "duplicate-tab") {
      send("duplicate-tab");
      flash("duplicated");
    } else if (action.type === "page-markdown") {
      send("copy-page-markdown");
      flash("markdown link");
    } else if (action.type === "image") {
      copyImage(ctx.picked.image.element, ctx.picked.image.url);
    }
  }

  // What a label pick from `yi`/`ys`/`yc`/`yf` copies.
  function copyPickedTarget(target, item) {
    if (target === "image") {
      copyImage(item.image || item.element, item.imageURL);
    } else if (target === "image-src") {
      send("copy-text", item.imageURL);
      flash("image URL");
    } else if (target === "code") {
      const code = item.element.innerText || item.element.textContent || "";
      const lines = lineCount(code);
      send("copy-text", code);
      flash(`code ${lines} line${lines === 1 ? "" : "s"}`);
    } else {
      send("copy-text", item.element.href);
      flash("URL");
    }
  }

  // The label rows pick in a round shared by every frame, the one `f` and `v` use: the engine
  // opens it and asks each frame (`tweb-copy-round`) for its targets of that kind, so an image in
  // an embedded document gets a label too, and a label typed while focus is in some other frame
  // still reaches the frame that drew it. A picker local to the frame that opened the menu could
  // do neither.
  function startCopyRound(target) {
    requestFrameOffset();
    pendingRoundKind = "copy";
    pendingCopyTarget = target;
    pendingHintTargets = copyPickTargets(target);
    send("hint-round", { count: pendingHintTargets.length });
  }

  // This frame's share of a copy round (from `drawHints`).
  function drawCopyHints(space, counted) {
    const target = pendingCopyTarget;
    pendingCopyTarget = null;
    const targets = (counted || copyPickTargets(target)).filter((item) => item.element.isConnected);
    startPicker(targets, "hint", (item) => {
      send("hint-done");
      // `gx` rides the copy round for its link labels; the pick goes to the default browser.
      if (target === "link-external") {
        const href = item.element.closest?.("a[href]")?.href || item.element.href;
        if (href) send("open-external", href);
        normalMode();
        return;
      }
      copyPickedTarget(target, item);
    }, space, "copy");
  }

  // `y` is read by whichever frame has focus, and on a page with ads that is often an ad's
  // cross-origin iframe the user never meant to be in. On YouTube the menu said "no images ·
  // 1 link", built from the ad's own DOM, while the page had 91 links and 64 images (observed).
  // So a subframe keeps the menu only when it holds what the user is pointing at — a `v` pick, a
  // caret, or a text selection; otherwise the top frame opens it, for the page the user sees.
  function copyMenuBelongsHere() {
    if (topFrame || visualState) return true;
    const selection = window.getSelection?.()?.toString() || "";
    return Boolean(selection) && !isSecretField(activeElement());
  }

  function startCopyMenu() {
    cancelCopyMenu(false);
    // The copy menu opens in the corner the visual key panel uses.
    hideVisualKeys();
    if (!copyMenuBelongsHere()) {
      send("copy-menu-top");
      return;
    }
    const ctx = copyMenuContext();
    const rows = copyMenuRows(ctx);
    const host = document.createElement("div");
    host.id = "__tweb_copy_menu__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483646;pointer-events:none";
    const shadow = host.attachShadow({ mode: "open" });
    const panel = document.createElement("div");
    // Bottom-right above the mode badge, where the command palette opens: a menu in a corner,
    // not a dialog over the page the previews describe.
    // Opaque, like the tab list: the rows are previews of page text, and a see-through panel laid
    // them over the page's own text so neither could be read (observed on YouTube).
    panel.style.cssText = [
      "position:fixed", "right:8px", "bottom:24px", "box-sizing:border-box",
      "width:min(560px,calc(100vw - 16px))", "padding:4px 0", "border:1px solid #5f6368",
      "border-radius:6px", "background:#202124", "box-shadow:0 4px 16px #000a", "color:#e8eaed",
      "font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace",
    ].join(";");
    const title = document.createElement("div");
    title.textContent = `copy${visualState ? (visualState.caret ? " · caret" : ` · picked ${visualState.kind}`) : ""} — press a key · Esc`;
    title.style.cssText = "padding:2px 10px 4px;color:#9aa0a6;font:11px/1.4 system-ui,sans-serif";
    panel.append(title);
    for (const row of rows) {
      const line = document.createElement("div");
      line.style.cssText = `display:grid;grid-template-columns:3ch 9ch minmax(0,1fr);gap:8px;padding:2px 10px;${row.available ? "" : "opacity:.45"}`;
      const key = document.createElement("span");
      key.textContent = `y${row.key}`;
      key.style.cssText = `color:${row.available ? "#fdd663" : "#9aa0a6"};font-weight:700`;
      const kind = document.createElement("span");
      kind.textContent = row.kind;
      kind.style.cssText = "color:#8ab4f8";
      const preview = document.createElement("span");
      preview.textContent = row.available ? row.preview : row.reason;
      preview.style.cssText = `overflow:hidden;text-overflow:ellipsis;white-space:nowrap;${row.available ? "" : "font-style:italic"}`;
      line.append(key, kind, preview);
      panel.append(line);
    }
    shadow.append(panel);
    document.documentElement.append(host);
    paintNow();
    copyMenuState = { host, rows, ctx, mode: indicatorMode, detail: indicatorDetail };
    noteCopyMenuOwner(true);
    setMode(visualState ? "visual" : "normal", "y…");
  }

  function cancelCopyMenu(restoreMode = true) {
    if (!copyMenuState) return;
    const { host, mode, detail } = copyMenuState;
    copyMenuState = null;
    host.remove();
    noteCopyMenuOwner(false);
    if (restoreMode) setMode(mode || "normal", detail || "");
    if (restoreMode && visualState) showVisualKeys();
  }

  // Runs before every other key handler while the menu is open, so the second key is the menu's
  // even inside a `v` pick. A key the menu does not know closes it and goes on as usual — no
  // timeout, but no trap either.
  function handleCopyMenuKey(event, key) {
    if (!copyMenuState) return false;
    if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(key)) return true;
    const row = copyMenuState.rows.find((candidate) => candidate.key === key);
    if (key !== "Escape" && !row) {
      cancelCopyMenu(true);
      return false;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    const { ctx } = copyMenuState;
    cancelCopyMenu(key === "Escape" || !row.available);
    if (key === "Escape") return true;
    if (!row.available) {
      flash(row.reason, 1200);
      return true;
    }
    runCopyAction(row.action, ctx);
    return true;
  }

  // Visual mode's `Y`: the text, whatever the pick is.
  function copyVisualText() {
    if (!visualState) return;
    const text = pickedText(visualState);
    cancelVisual(false);
    if (text) send("copy-text", text);
    flash(text ? `text ${text.length} chars` : "no text here");
  }

  // Normal mode's `p` / `P`. A focused field takes the paste; otherwise the clipboard is a URL to
  // open (main checks it is one, and says so when it is not).
  function pasteOrOpen(newTab) {
    const field = activeElement();
    if (!newTab && isEditable(field) && !isSecretField(field)) {
      field.focus();
      send("paste");
      flash("pasted");
      return;
    }
    send("open-clipboard-url", { newTab });
  }

  // Enter on a `v` pick clicks it, as picking the same thing with `f` would have. Before, Enter
  // was swallowed here, so a pick followed by Enter did nothing and the pick had to be redone
  // with `f`. Clicked where it is now, not where it was when picked: the page may have moved.
  function clickVisual() {
    const item = visualState;
    cancelVisual();
    if (!item.element?.isConnected) return;
    send("native-click", hintClickPoint(item));
  }

  function handleVisualKey(event, key) {
    if (!visualState) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (key === "Escape") cancelVisual();
    else if (moveVisualSelection(key)) return true;
    else if (key === "c" && !visualState.caret) enterCaret();
    else if (key === "v" && visualState.caret) selectFromCaret();
    else if (key === "Enter" && !visualState.caret && !visualState.pageSelection) clickVisual();
    // Vimium's visual `y`: with text selected, yank it and leave. On a pick with no text selected
    // (an image, a link block) there is nothing to yank, so `y` opens the copy menu instead.
    else if (key === "y" && visualTextSelected()) copyVisualText();
    else if (key === "y") startCopyMenu();
    else if (key === "Y") copyVisualText();
    // Vimium's visual `o`: the other end of the selection becomes the moving one.
    else if (key === "o") reverseVisualSelection();
    else if (key === "u") {
      const url = visualState.kind === "image" ? visualState.imageURL : visualState.link?.href;
      if (url) {
        send("copy-text", url);
        cancelVisual(false);
        flash("url");
      }
    } else if (key === "D" && visualState.kind === "image" && visualState.imageURL) {
      send("download", visualState.imageURL);
      cancelVisual(false);
      flash("download");
    // Open the pick: `t` / `T`, which Vimium's visual mode leaves free (`o` is its swap-ends).
    } else if (key === "t" || key === "T") {
      const url = visualState.kind === "image"
        ? visualState.imageURL || visualState.link?.href
        : visualState.link?.href;
      if (url) {
        cancelVisual();
        send(key === "T" ? "new-tab" : "navigate", url);
      }
    } else if (key === "p" && visualState.kind === "editable") {
      visualState.element.focus();
      send("paste");
      cancelVisual(false);
      flash("pasted");
    // `I`, the same key that starts the inspect picker from normal mode. It was `d`, which is
    // half-a-page-down everywhere else.
    } else if (key === "I") {
      const item = visualState;
      cancelVisual(false);
      enterInspect(item);
    }
    return true;
  }

  // --- visual key panel (`v`) ---
  //
  // Asked 2026-12-09: the badge listed what a `v` pick could do as bare keys
  // (`link ⏎·y…·Y·u·t·p·I`, `text 42 y·c·o·h·j·k·l·w·b·e`). That said nothing to anyone who did
  // not already know the keys, listed keys that do nothing for the pick (`p` on a link, `u` on a
  // block with no link) and left out ones that work (`0`, `$`). Now a panel in the corner the copy
  // menu uses names what each key does, and shows only the keys that act on this pick.
  //
  // `visualKeyRows` is pure, so visual-keys.test.cjs checks the rows against `handleVisualKey`
  // and the motions table: a key added there without a row here fails the test.
  const VISUAL_MOTIONS = [
    ["h l", "char"], ["j k", "line"], ["w b e", "word"], ["0 $", "line ends"], ["{ }", "paragraph"],
  ];

  function visualKeyRows({ kind = "", caret = false, pageSelection = false, textSelected = false, chars = 0, url = "", imageURL = "" } = {}) {
    const actions = [];
    const add = (key, label) => actions.push({ key, label });
    if (caret) add("v", "select from here");
    if (!caret && !pageSelection) add("Enter", "click");
    if (url) {
      add("t", "open");
      add("T", "open in new tab");
    }
    if (textSelected && !caret) add("y", "copy selection");
    else add("y", "copy…");
    if (!textSelected) add("Y", "copy text");
    const copyURL = kind === "image" ? imageURL : url;
    if (copyURL) add("u", "copy URL");
    if (kind === "image" && imageURL) add("D", "download");
    if (kind === "editable") add("p", "paste");
    if (textSelected && !caret) add("o", "swap ends");
    if (!caret) add("c", textSelected ? "caret at start" : "caret here");
    if (!pageSelection) add("I", "inspect");
    add("Escape", "leave");
    const moving = caret || textSelected;
    const title = caret ? "caret"
      : textSelected ? `${chars} char${chars === 1 ? "" : "s"} selected`
        : `picked ${kind}`;
    return {
      title,
      actions,
      motionLabel: moving ? (caret ? "move" : "extend") : "",
      motions: moving ? VISUAL_MOTIONS.map(([key, label]) => ({ key, label })) : [],
    };
  }

  const visualKeyName = (key) => (key === "Enter" ? "⏎" : key === "Escape" ? "Esc" : key);

  function currentVisualKeyRows(chars = 0) {
    const item = visualState;
    const url = item.kind === "image" ? item.imageURL || item.link?.href || "" : item.link?.href || "";
    return visualKeyRows({
      kind: item.kind,
      caret: Boolean(item.caret),
      pageSelection: Boolean(item.pageSelection),
      textSelected: visualTextSelected(),
      chars,
      url,
      imageURL: item.imageURL || "",
    });
  }

  let visualKeysHost = null;
  function showVisualKeys(chars = 0) {
    if (!visualState) return;
    const rows = currentVisualKeyRows(chars);
    // A panel needs room: in a small frame (an ad slot, an embedded widget) it would cover what
    // was picked, so the badge carries the keys instead, still generated from the same rows.
    const roomy = innerWidth >= 360 && innerHeight >= 220;
    setMode("visual", roomy ? rows.title : `${rows.title} ${rows.actions.map((row) => visualKeyName(row.key)).join("·")}`);
    if (!roomy || copyMenuState) {
      hideVisualKeys();
      return;
    }
    if (!visualKeysHost) {
      visualKeysHost = document.createElement("div");
      visualKeysHost.id = "__tweb_visual_keys__";
      visualKeysHost.style.cssText = "position:fixed;inset:0;z-index:2147483645;pointer-events:none";
      visualKeysHost.attachShadow({ mode: "open" });
    }
    const shadow = visualKeysHost.shadowRoot;
    shadow.replaceChildren();
    const panel = document.createElement("div");
    // The copy menu's corner, look and font, so the two read as one family. Opaque for the same
    // reason: page text behind a see-through panel made both unreadable.
    panel.style.cssText = [
      "position:fixed", "right:8px", "bottom:24px", "box-sizing:border-box",
      "max-width:min(440px,calc(100vw - 16px))", "padding:4px 10px 6px", "border:1px solid #5f6368",
      "border-radius:6px", "background:#202124", "box-shadow:0 4px 16px #000a", "color:#e8eaed",
      "font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace",
    ].join(";");
    const title = document.createElement("div");
    title.textContent = `visual · ${rows.title}`;
    title.style.cssText = "padding:0 0 3px;color:#9aa0a6;font:11px/1.4 system-ui,sans-serif";
    panel.append(title);
    const grid = (entries) => {
      const box = document.createElement("div");
      box.style.cssText = "display:grid;grid-template-columns:repeat(2,max-content minmax(0,max-content));column-gap:8px;row-gap:1px";
      // Two columns read top to bottom, so related keys stay together (`t` open above `T` open
      // in new tab). The grid fills by row, so the halves are interleaved.
      const half = Math.ceil(entries.length / 2);
      const ordered = [];
      for (let i = 0; i < half; i += 1) ordered.push(entries[i], ...(entries[half + i] ? [entries[half + i]] : []));
      for (const entry of ordered) {
        const key = document.createElement("span");
        key.textContent = visualKeyName(entry.key);
        key.style.cssText = "color:#fdd663;font-weight:700;text-align:right;white-space:nowrap";
        const label = document.createElement("span");
        label.textContent = entry.label;
        label.style.cssText = "white-space:nowrap;padding-right:10px";
        box.append(key, label);
      }
      return box;
    };
    panel.append(grid(rows.actions));
    if (rows.motions.length) {
      const heading = document.createElement("div");
      heading.textContent = rows.motionLabel;
      heading.style.cssText = "padding:4px 0 1px;color:#9aa0a6;font:11px/1.4 system-ui,sans-serif";
      panel.append(heading, grid(rows.motions));
    }
    shadow.append(panel);
    if (!visualKeysHost.isConnected) document.documentElement.append(visualKeysHost);
    placeVisualKeys();
  }

  // Bottom-right unless what is picked is there; then top-right, so the panel never covers the
  // selection it describes.
  function placeVisualKeys() {
    const panel = visualKeysHost?.isConnected && visualKeysHost.shadowRoot.firstElementChild;
    if (!panel || !visualState) return;
    panel.style.top = "";
    panel.style.bottom = "24px";
    const selection = visualState.selectionMade ? visualSelection() : null;
    const target = selection?.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : pickedRect();
    if (!target || visualState.pageSelection) return;
    const box = panel.getBoundingClientRect();
    const overlaps = target.left < box.right && target.left + target.width > box.left
      && target.top < box.bottom && target.top + target.height > box.top;
    if (overlaps) {
      panel.style.bottom = "";
      panel.style.top = "8px";
    }
  }

  function hideVisualKeys() {
    visualKeysHost?.remove();
  }

  // A real, non-empty text selection — what Vimium's visual keys act on — as opposed to a pick of
  // an image or link block, or a collapsed caret.
  function visualTextSelected() {
    if (!visualState?.selectionMade) return false;
    const selection = visualSelection();
    return Boolean(selection?.rangeCount && !selection.isCollapsed);
  }

  function reverseVisualSelection() {
    if (!visualTextSelected()) return;
    const selection = visualSelection();
    const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
    selection.setBaseAndExtent(focusNode, focusOffset, anchorNode, anchorOffset);
    updateVisualSelection();
  }

  function cssSelector(element) {
    if (ownId(element)) return `#${CSS.escape(ownId(element))}`;
    const parts = [];
    let current = element;
    while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement) {
      let part = current.localName;
      const classes = [...current.classList].filter(Boolean).slice(0, 2);
      if (classes.length) part += classes.map((name) => `.${CSS.escape(name)}`).join("");
      const siblings = current.parentElement ? [...current.parentElement.children].filter((item) => item.localName === current.localName) : [];
      if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
      parts.unshift(part);
      current = current.parentElement;
      if (parts.length >= 6) break;
    }
    return parts.join(" > ");
  }

  function cancelInspect(restoreMode = true) {
    if (!inspectState) return;
    inspectState.outline.remove();
    inspectState.panel.remove();
    inspectState = null;
    if (restoreMode) normalMode();
  }

  function cancelCommandPalette(restoreMode = true) {
    if (!commandPaletteState) return;
    commandPaletteState.host.remove();
    commandPaletteState = null;
    if (restoreMode) normalMode();
  }

  function startCommandPalette() {
    cancelTransient(false);
    const entries = commandPaletteEntries;
    if (entries.length === 0) {
      setMode("command", emptyPickerReason.command);
      setTimeout(normalMode, 1100);
      return;
    }
    const host = document.createElement("div");
    host.id = "__tweb_command_palette__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483646;pointer-events:none";
    const shadow = host.attachShadow({ mode: "open" });
    const list = document.createElement("div");
    // Bottom-right, above the mode indicator (which sits at bottom:0). The palette
    // is a menu popping up in a corner, not a dialog blocking the page.
    list.style.cssText = [
      "position:fixed", "right:8px", "bottom:24px",
      "min-width:200px", "max-width:min(380px,calc(100vw - 24px))", "max-height:30vh", "overflow:auto",
      "padding:2px 0", "border:1px solid #5f6368", "border-radius:6px", "background:#111e",
      "box-shadow:0 4px 16px #000a", "color:#e8eaed", "font:13px/1.4 system-ui,sans-serif",
      "pointer-events:auto",
    ].join(";");
    const items = entries.map((entry) => {
      const row = document.createElement("div");
      row.style.cssText = "padding:5px 10px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
      const labelSpan = document.createElement("span");
      labelSpan.textContent = entry.label;
      row.append(labelSpan);
      // A click is a first-class confirmation, the way a context menu works.
      row.addEventListener("click", () => {
        if (!commandPaletteState) return;
        cancelCommandPalette(false);
        entry.action();
      });
      list.append(row);
      return { row, labelSpan, ...entry };
    });
    // The search field, ABOVE the rows and always present.
    //
    // It started under them and hidden until the first keystroke, which is backwards for a
    // menu that filters as you type: the thing being typed into has to be where typing goes,
    // and a field that appears on the first letter moves every row down by its own height at
    // the moment the user is reading them. Above and always drawn, the list changes underneath
    // a fixed field — which is how every filtering menu the user already knows behaves.
    //
    // Always present also says the palette IS searchable. Nothing else does: there is no
    // placeholder anywhere else in the overlay, and a menu that merely responds to letters
    // teaches that only by accident.
    const query = document.createElement("div");
    query.style.cssText = "padding:5px 10px;border-bottom:1px solid #5f6368;"
      + "color:#e8eaed;font:12px ui-monospace,SFMono-Regular,Menlo,monospace;"
      + "white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
    list.prepend(query);
    shadow.append(list);
    document.documentElement.append(host);
    paintNow();
    commandPaletteState = { host, items, selected: 0, typed: "", query, matches: items };
    // Highlight the first row on open. Enter already ran `matches[0]`, so the selection
    // existed — it simply was not drawn, and a menu with nothing highlighted does not say
    // what Enter will do.
    paintCommandPaletteSelection();
    renderCommandPaletteQuery();
    setMode("command", `${entries.length}`);
  }

  /// Applies the typed filter: hides the rows that do not match, orders the rest by score.
  ///
  /// The palette used to filter with `label.includes(typed)`, which fails on exactly the
  /// abbreviations someone reaches for — measured against the live entries, `ft` for
  /// "Focus terminal", `fw` for "Focus float window" and `ochr` for "Open in Chrome" all
  /// matched nothing, while a subsequence match finds each. `fuzzyScore` was already in this
  /// file for the omnibox; the palette simply was not using it.
  function filterCommandPalette() {
    const state = commandPaletteState;
    if (!state) return;
    const typed = state.typed;
    const scored = state.items
      .map((item) => ({ item, score: typed ? fuzzyScore(typed, item.label) : 0 }))
      .filter((entry) => Number.isFinite(entry.score))
      .sort((left, right) => right.score - left.score);
    state.matches = scored.map((entry) => entry.item);
    // Reordered in the DOM as well as in the array, so the best match is the top ROW rather
    // than a highlighted row somewhere in the middle of an unchanged list. The query field is
    // put back on top afterwards, since appending the rows moves them past it.
    for (const item of state.matches) item.row.parentNode?.append(item.row);
    state.query.parentNode?.prepend(state.query);
    for (const item of state.items) {
      item.row.style.display = state.matches.includes(item) ? "" : "none";
    }
    renderCommandPaletteQuery();
    // The selection moves to the best match rather than staying where it was: after a
    // keystroke the row under it is a different command.
    state.selected = 0;
    paintCommandPaletteSelection();
    setMode("command", typed ? `${state.matches.length}/${state.items.length}` : `${state.items.length}`);
    paintNow();
  }

  /// Draws the search field: what has been typed, a caret, and a placeholder when it is empty.
  ///
  /// A block caret rather than a real text cursor. The palette has no focused input — keys
  /// arrive through the document-level handler, the same as every other overlay here — so
  /// there is nothing for the browser to blink, and a field with no caret at all does not
  /// read as somewhere you can type.
  function renderCommandPaletteQuery() {
    const state = commandPaletteState;
    if (!state) return;
    const typed = state.typed;
    // "no match" belongs beside the query rather than in place of the rows: the rows are gone,
    // and an empty box with a lone query in it does not say whether the palette is broken or
    // the query simply matches nothing.
    const suffix = typed && !state.matches.length ? "   no match" : "";
    state.query.textContent = `${typed}\u2588${suffix}`;
    state.query.style.color = typed && !state.matches.length ? "#f28b82" : "#e8eaed";
    if (!typed) {
      state.query.textContent = "type to filter\u2588";
      state.query.style.color = "#9aa0a6";
    }
  }

  /// Paints the selection highlight. Split from `selectCommandPaletteIndex` because the filter
  /// also has to repaint it, and doing that through the index setter would clamp against a
  /// stale match list.
  function paintCommandPaletteSelection() {
    const state = commandPaletteState;
    if (!state) return;
    for (const item of state.items) item.row.style.background = "";
    const selected = state.matches[state.selected];
    if (!selected) return;
    selected.row.style.background = "#1a3a5e";
    selected.row.scrollIntoView({ block: "nearest" });
  }

  // Moving the selection is a DOM change like any other, and at the idle rate the pane is
  // repainted four times a second — so without a nudge a `j` lands up to 250ms after the key.
  // `startCommandPalette` already paints when the menu goes up; every later change to what the
  // menu LOOKS like has to do the same. `setMode` is not that nudge: it updates the indicator's
  // DOM and returns, so the overlays that only call it are relying on the frame clock.
  function selectCommandPaletteIndex(index) {
    const matches = commandPaletteState.matches;
    if (!matches.length) return;
    // Clamped to the MATCHES rather than to every entry: with a filter applied, moving into a
    // hidden row would highlight nothing and Enter would run a command that is not on screen.
    commandPaletteState.selected = Math.min(matches.length - 1, Math.max(0, index));
    paintCommandPaletteSelection();
    paintNow();
  }

  function handleCommandPaletteKey(event, key) {
    if (!commandPaletteState) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    const state = commandPaletteState;
    if (key === "Escape") {
      cancelCommandPalette(false);
      // The menu coming DOWN is a change to the pane too, and the cancel path has no paint of
      // its own — Escape looked ignored for the same quarter second the moves did.
      paintNow();
    } else if (key === "Enter") {
      const entry = state.matches[state.selected];
      if (!entry) return true;
      cancelCommandPalette(false);
      entry.action();
      paintNow();
    } else if (key === "ArrowDown") {
      selectCommandPaletteIndex(state.selected + 1);
    } else if (key === "ArrowUp") {
      selectCommandPaletteIndex(state.selected - 1);
    } else if (key === "Backspace") {
      // Without this a mistyped letter could only be undone by closing the palette and
      // starting again, since every other key either moves or filters.
      state.typed = state.typed.slice(0, -1);
      filterCommandPalette();
    } else if (key.length === 1 && /[a-z0-9]/i.test(key)) {
      // Every letter filters, including `j` and `k`. They used to move the selection, which
      // made them the two letters a query could not contain — `j` is in nothing today but
      // "float window" has a `k`-less spelling only by luck, and a menu where some letters
      // type and others navigate has no rule the user can hold. Arrows navigate instead.
      state.typed += key.toLowerCase();
      filterCommandPalette();
      // NOTHING runs on a keystroke. A single remaining match used to execute immediately, on
      // the theory that one match is unambiguous and there is nothing left to confirm. That
      // was survivable while the filter was a substring test and is not survivable now:
      // subsequence matching means one letter can narrow four entries to one, and it does.
      // Measured against the live labels, the FIRST key typed:
      //
      //   h -> 1 match, "Open in Chrome"       (the h in "Chrome")
      //   w -> 1 match, "Focus float window"
      //   f -> 3, o -> 3, t -> 2, c -> 4
      //
      // So `h` opened a browser window before the user had finished thinking of a word, which
      // is exactly what was reported. Enter confirms; the palette is a menu and a menu that
      // acts before you choose is a hazard rather than a shortcut.
    }
    return true;
  }

  function enterInspect(item) {
    const element = item.element;
    const selector = cssSelector(element);
    const computed = getComputedStyle(element);
    const outline = makeOutline(item.rect, "#8ab4f8");
    const panel = document.createElement("div");
    const attributes = ["role", "href", "src", "alt", "aria-label"]
      .map((name) => element.getAttribute(name) ? `${name}=${JSON.stringify(element.getAttribute(name))}` : "")
      .filter(Boolean).join(" ");
    const summary = [
      selector,
      `${Math.round(item.rect.width)}×${Math.round(item.rect.height)} @ ${Math.round(item.rect.left)},${Math.round(item.rect.top)}`,
      attributes,
      `display=${computed.display} position=${computed.position} color=${computed.color} font=${computed.fontSize}`,
      "y selector · h HTML · t text · a agent · Esc",
    ].filter(Boolean).join("\n");
    panel.textContent = summary;
    panel.style.cssText = [
      "position:fixed", "left:6px", "bottom:6px", "z-index:2147483646", "box-sizing:border-box",
      "max-width:min(760px,calc(100vw - 50px))", "max-height:34vh", "overflow:auto", "padding:7px 9px",
      "border:1px solid #5f6368", "border-radius:5px", "background:#111e", "color:#e8eaed",
      "white-space:pre-wrap", "font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace", "pointer-events:none",
    ].join(";");
    document.documentElement.append(panel);
    inspectState = { ...item, selector, outline, panel };
    lastInspectPayload = inspectPayload(inspectState);
    lastInspectElement = element;
    setMode("inspect", element.localName);
  }

  // Everything an agent gets about a pick. All of it, whichever key acted on it: which part the
  // agent leans on is its call.
  function inspectPayload(item, rect = item.rect) {
    return {
      selector: item.selector,
      html: item.element.outerHTML,
      text: item.element.innerText || item.element.textContent || "",
      rect: { width: Math.round(rect.width), height: Math.round(rect.height),
              left: Math.round(rect.left), top: Math.round(rect.top) },
      url: location.href,
      tag: item.element.localName,
    };
  }

  function startInspect() {
    startPicker(inspectTargets(), "inspect", enterInspect);
  }

  function handleInspectKey(event, key) {
    if (!inspectState) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    const item = inspectState;
    if (key === "Escape") {
      cancelInspect();
      lastInspectPayload = null;
      lastInspectElement = null;
    } else if (key === "a") {
      // Push the pick to the coding agent in this tmux window (agent-handoff.cjs picks the pane).
      // The outline and panel go first and the send waits two frames, because the engine
      // screenshots the element and should not photograph tweb's own overlay over it.
      const payload = inspectPayload(item, visibleRect(item.element) || item.rect);
      const origin = topViewportPoint({ x: payload.rect.left, y: payload.rect.top });
      payload.rect = { ...payload.rect, left: Math.round(origin.x), top: Math.round(origin.y) };
      lastInspectPayload = payload;
      cancelInspect(false);
      flash("agent…");
      requestAnimationFrame(() => requestAnimationFrame(() => send("inspect-to-agent", payload)));
    } else if (key === "y" || key === "h" || key === "t") {
      // Clipboard stays — a person at the terminal can still paste. The agent gets the
      // same context as an Orca design-mode attachment: the selector, the HTML, the text,
      // and the element's box, all in one message, so it does not have to re-fetch what the
      // user already picked. Which of the three the agent leans on is its call; it gets all
      // three rather than just the one the key selected.
      const payload = inspectPayload(item);
      if (key === "y") send("copy-text", item.selector);
      else if (key === "h") send("copy-text", item.element.outerHTML);
      else if (key === "t") send("copy-text", item.element.innerText || item.element.textContent || "");
      // The agent sees this only if it asked for it — `tweb-agent-inspect` is a preload
      // listener an agent registers by calling the `inspect-element` MCP tool once, so a
      // pane with no agent driving it pays nothing.
      window.dispatchEvent(new CustomEvent("tweb-agent-inspect", { detail: payload }));
      cancelInspect(false);
      flash(key === "y" ? "selector" : key === "h" ? "html" : "text");
    }
    return true;
  }

  function closeBrowserContextMenu(action = null) {
    const host = document.getElementById("__tweb_context_menu__");
    if (!host) return;
    host.remove();
    const returnFocus = contextMenuReturnFocus;
    contextMenuReturnFocus = null;
    returnFocus?.focus?.({ preventScroll: true });
    send(action ? "context-menu-command" : "context-menu-dismiss", action);
    if (isEditable(activeElement())) setMode("insert");
    else normalMode();
  }

  function showBrowserContextMenu(model) {
    if (!topFrame || !model?.items?.length) return;
    // Main has already replaced the one-shot command state with this menu. Remove
    // the old DOM without dismissing that new state, but restore the focus the old
    // menu borrowed before remembering where this one should return it.
    const previousMenu = document.getElementById("__tweb_context_menu__");
    if (previousMenu) {
      previousMenu.remove();
      contextMenuReturnFocus?.focus?.({ preventScroll: true });
      contextMenuReturnFocus = null;
    }
    cancelTransient(false);
    contextMenuReturnFocus = activeElement();
    const host = document.createElement("div");
    host.id = "__tweb_context_menu__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none";
    const shadow = host.attachShadow({ mode: "closed" });
    const backdrop = document.createElement("div");
    backdrop.style.cssText = "position:fixed;inset:0;pointer-events:auto";
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    menu.tabIndex = -1;
    menu.style.cssText = [
      "position:fixed", "box-sizing:border-box", "min-width:240px", "max-width:min(360px,calc(100vw - 8px))",
      "padding:5px", "border:1px solid #5f6368", "border-radius:8px", "outline:0",
      "background:#202124", "color:#f1f3f4", "box-shadow:0 10px 30px #000a",
      "font:13px/1.35 system-ui,-apple-system,sans-serif", "pointer-events:auto",
    ].join(";");
    const buttons = [];
    let selected = -1;
    const select = (index) => {
      if (!buttons.length) return;
      if (selected >= 0) buttons[selected].style.background = "transparent";
      selected = (index + buttons.length) % buttons.length;
      buttons[selected].style.background = "#3c4043";
      buttons[selected].focus({ preventScroll: true });
    };
    for (const item of model.items) {
      if (item.separator) {
        const separator = document.createElement("div");
        separator.setAttribute("role", "separator");
        separator.style.cssText = "height:1px;margin:4px 3px;background:#5f6368";
        menu.append(separator);
        continue;
      }
      const button = document.createElement("button");
      button.type = "button";
      button.setAttribute("role", "menuitem");
      button.textContent = item.label;
      button.disabled = !item.enabled;
      button.style.cssText = "display:block;box-sizing:border-box;width:100%;padding:6px 10px;border:0;border-radius:4px;outline:0;background:transparent;color:inherit;text-align:left;font:inherit;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
      if (button.disabled) button.style.opacity = ".42";
      else {
        const index = buttons.length;
        buttons.push(button);
        button.onmouseenter = () => select(index);
        button.onmouseleave = () => {
          if (selected === index) button.style.background = "transparent";
        };
        button.onclick = () => closeBrowserContextMenu(item.action);
      }
      menu.append(button);
    }
    menu.onkeydown = (event) => {
      if (["ArrowDown", "ArrowUp", "Home", "End", "Enter", " ", "Escape"].includes(event.key)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      if (event.key === "ArrowDown") select(selected + 1);
      else if (event.key === "ArrowUp") select(selected - 1);
      else if (event.key === "Home") select(0);
      else if (event.key === "End") select(buttons.length - 1);
      else if (["Enter", " "].includes(event.key) && selected >= 0) buttons[selected].click();
      else if (event.key === "Escape") closeBrowserContextMenu();
    };
    backdrop.onclick = () => closeBrowserContextMenu();
    backdrop.oncontextmenu = (event) => {
      event.preventDefault();
      closeBrowserContextMenu();
    };
    shadow.append(backdrop, menu);
    document.documentElement.append(host);
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(Number(model.x) || 0, innerWidth - rect.width - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(Number(model.y) || 0, innerHeight - rect.height - 4))}px`;
    paintNow();
    requestAnimationFrame(() => {
      menu.focus({ preventScroll: true });
      select(0);
    });
  }

  // --- <select> list ---
  //
  // A <select> opens its list as a separate native widget: an NSMenu on macOS. The page is painted
  // offscreen and only that paint reaches the terminal, so the list opened somewhere nobody can see
  // and the click looked dead (Platform Portal's cluster picker, 2026-11-04). The Chrome engine is
  // the same: its screencast carries the page, not the popup. So the native list is suppressed and
  // tweb draws its own under the control, as it does the context menu.
  //
  // A preloadless same-origin frame's select is handled from this document: its mousedown is
  // watched by `preloadlessChildDocument`, and the list is drawn here at the frame's offset.

  // The top frame draws the list for every same-origin frame below it, preload or not. Keys go to
  // the frame that has focus, and with the Chrome engine that is always the top frame, so a list a
  // subframe drew there could never be moved through. A subframe the top cannot reach (a
  // cross-origin one) draws its own, and Electron hands it its keys.
  const selectsBelongToTop = !topFrame && (() => {
    try {
      return Boolean(window.top.document);
    } catch (_) {
      return false;
    }
  })();
  const watchedSelectDocuments = new WeakSet();
  function watchSelectDocument(doc) {
    if (!doc || watchedSelectDocuments.has(doc)) return;
    watchedSelectDocuments.add(doc);
    doc.addEventListener("mousedown", handleSelectMouseDown, true);
    // A frame's document is replaced on every load, and that load event reaches its parent
    // document's capture phase. On the document, not the window: an element's load event does
    // not propagate to the window.
    doc.addEventListener("load", (event) => watchSelectFrame(event.target), true);
    const scan = () => {
      for (const frame of doc.querySelectorAll("iframe,frame")) watchSelectFrame(frame);
    };
    if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", scan);
    else scan();
  }
  function watchSelectFrame(element) {
    if (!isTag(element, "iframe", "frame")) return;
    let doc = null;
    try {
      doc = element.contentDocument;
    } catch (_) {
      return;
    }
    watchSelectDocument(doc);
  }

  function selectListOrigin(element) {
    let x = 0;
    let y = 0;
    let win = element.ownerDocument?.defaultView;
    while (win && win !== window) {
      const frame = win.frameElement;
      if (!frame) break;
      const rect = frame.getBoundingClientRect();
      x += rect.left + frame.clientLeft;
      y += rect.top + frame.clientTop;
      win = win.parent;
    }
    return { x, y };
  }

  function cancelSelectList(restoreMode = true) {
    if (!selectListState) return;
    const { host, returnFocus } = selectListState;
    selectListState = null;
    host.remove();
    returnFocus?.focus?.({ preventScroll: true });
    paintNow();
    if (restoreMode) normalMode();
  }

  function chooseSelectOption(index) {
    const state = selectListState;
    const row = state?.rows[index];
    if (!row) return;
    cancelSelectList();
    const { select } = state;
    if (select.selectedIndex === row.option.index) return;
    select.selectedIndex = row.option.index;
    // What a person picking from the native list produces; React and Vue listen for these.
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function moveSelectList(step) {
    const state = selectListState;
    if (!state || !state.rows.length) return;
    const count = state.rows.length;
    paintSelectList(((state.selected + step) % count + count) % count);
  }

  function paintSelectList(index) {
    const state = selectListState;
    if (!state) return;
    state.selected = index;
    for (const [rowIndex, row] of state.rows.entries()) {
      row.button.style.background = rowIndex === index ? "#3c4043" : "transparent";
      row.button.style.outline = rowIndex === index ? "1px solid #8ab4f8" : "none";
    }
    state.rows[index]?.button.scrollIntoView({ block: "nearest" });
    setMode("select", `${index + 1}/${state.rows.length}`);
    paintNow();
  }

  function showSelectList(select) {
    cancelTransient(false);
    const returnFocus = activeElement();
    const rows = [];
    const host = document.createElement("div");
    host.id = "__tweb_select__";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none";
    const shadow = host.attachShadow({ mode: "closed" });
    const backdrop = document.createElement("div");
    backdrop.style.cssText = "position:fixed;inset:0;pointer-events:auto";
    backdrop.onmousedown = (event) => {
      event.preventDefault();
      cancelSelectList();
    };
    const list = document.createElement("div");
    list.setAttribute("role", "listbox");
    // Focused so the keys come to this frame: a frame's keys go to the preload of the frame that
    // has focus, and with the Chrome engine a subframe draws its own list.
    list.tabIndex = -1;
    list.style.cssText = [
      "position:fixed", "box-sizing:border-box", "overflow:auto", "padding:4px", "outline:0",
      "border:1px solid #5f6368", "border-radius:6px", "background:#202124", "color:#f1f3f4",
      "box-shadow:0 10px 30px #000a", "font:13px/1.35 system-ui,-apple-system,sans-serif", "pointer-events:auto",
    ].join(";");
    const hint = document.createElement("div");
    hint.textContent = "j/k move · Enter pick · Esc";
    hint.style.cssText = "padding:2px 8px 4px;color:#9aa0a6;font-size:11px";
    list.append(hint);
    for (const child of select.children) {
      const group = isTag(child, "optgroup") ? child : null;
      if (group) {
        const label = document.createElement("div");
        label.textContent = group.label;
        label.style.cssText = "padding:5px 8px 2px;color:#9aa0a6;font-weight:600";
        list.append(label);
      }
      for (const option of group ? group.children : [child]) {
        if (!isTag(option, "option") || option.hidden) continue;
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "option");
        button.textContent = option.label || option.text || " ";
        button.disabled = option.disabled || Boolean(group?.disabled);
        button.style.cssText = `display:block;box-sizing:border-box;width:100%;padding:5px 8px${group ? " 5px 18px" : ""};border:0;border-radius:4px;background:transparent;color:inherit;text-align:left;font:inherit;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer`;
        if (option.selected) button.style.fontWeight = "600";
        list.append(button);
        if (button.disabled) {
          button.style.opacity = ".42";
          continue;
        }
        const index = rows.length;
        rows.push({ option, button });
        button.onmouseenter = () => paintSelectList(index);
        button.onmousedown = (event) => event.preventDefault();
        button.onclick = () => chooseSelectOption(index);
      }
    }
    if (!rows.length) return;
    shadow.append(backdrop, list);
    document.documentElement.append(host);

    const origin = selectListOrigin(select);
    const box = select.getBoundingClientRect();
    const left = origin.x + box.left;
    const below = innerHeight - (origin.y + box.bottom) - 4;
    const above = origin.y + box.top - 4;
    // Below the control when it fits, as the native list opens; otherwise on the roomier side.
    const downward = below >= Math.min(list.scrollHeight, 240) || below >= above;
    list.style.minWidth = `${Math.max(120, box.width)}px`;
    list.style.maxWidth = `calc(100vw - 8px)`;
    list.style.maxHeight = `${Math.max(80, downward ? below : above)}px`;
    list.style.left = `${Math.max(4, Math.min(left, innerWidth - list.offsetWidth - 4))}px`;
    if (downward) list.style.top = `${origin.y + box.bottom}px`;
    else list.style.bottom = `${innerHeight - (origin.y + box.top)}px`;

    selectListState = { host, select, rows, selected: 0, returnFocus };
    // Before the mode is set: a frame reports its mode to the engine only while it has focus.
    list.focus({ preventScroll: true });
    const current = rows.findIndex((row) => row.option.index === select.selectedIndex);
    paintSelectList(Math.max(0, current));
  }

  function handleSelectMouseDown(event) {
    if (event.button !== 0 || !vimiumEnabled) return;
    const select = event.target?.closest?.("select");
    if (!select || select.disabled || select.multiple || select.size > 1) return;
    // The default action is opening the native list, which never reaches the terminal.
    event.preventDefault();
    event.stopPropagation();
    if (selectListState?.select === select) cancelSelectList();
    else showSelectList(select);
  }

  function handleSelectListKey(event, key) {
    if (!selectListState) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (key === "Escape") cancelSelectList();
    else if (key === "j" || key === "ArrowDown" || (event.ctrlKey && key === "n")) moveSelectList(1);
    else if (key === "k" || key === "ArrowUp" || (event.ctrlKey && key === "p")) moveSelectList(-1);
    else if (key === "g" || key === "Home") paintSelectList(0);
    else if (key === "G" || key === "End") paintSelectList(selectListState.rows.length - 1);
    else if (key === "Enter" || key === " ") chooseSelectOption(selectListState.selected);
    return true;
  }

  function contextTarget(point) {
    if (!topFrame || !Number.isFinite(point?.x) || !Number.isFinite(point?.y)) return null;
    const element = document.elementFromPoint(point.x, point.y);
    const rect = element && visibleRect(element);
    if (!element || !rect) return null;
    const link = element.closest?.("a[href]") || null;
    const image = element.matches?.("img,picture,canvas,svg,video,[role=img]")
      ? element.querySelector?.("img,canvas,svg,video") || element
      : null;
    return { element, rect, link, image, imageURL: imageSource(image) };
  }

  function inspectContextPoint(point) {
    const item = contextTarget(point);
    if (!item) return;
    cancelTransient(false);
    enterInspect(item);
  }

  function copyContextImage(point) {
    const item = contextTarget(point);
    if (!item?.image) return;
    send("copy-image", {
      x: Math.max(0, Math.floor(item.rect.left)),
      y: Math.max(0, Math.floor(item.rect.top)),
      width: Math.max(1, Math.ceil(item.rect.width)),
      height: Math.max(1, Math.ceil(item.rect.height)),
    });
  }

  function resetPendingG() {
    pendingG = false;
    if (pendingGTimer) clearTimeout(pendingGTimer);
    pendingGTimer = null;
  }

  function resetPendingZ() {
    pendingZ = false;
    if (pendingZTimer) clearTimeout(pendingZTimer);
    pendingZTimer = null;
  }

  function cancelTransient(restoreMode = true) {
    cancelCopyMenu(false);
    cancelPicker(false);
    cancelGrid(false);
    cancelCommandPalette(false);
    cancelCommandLine(false);
    cancelPrompt(false);
    cancelSearch(true, false);
    cancelVisual(false);
    cancelInspect(false);
    cancelTabList(false);
    cancelHistory(false);
    cancelBookmarks(false);
    cancelDownloads(false);
    cancelFileChooser();
    cancelHelp(false);
    cancelSelectList(false);
    let restoredContextFocus = false;
    const contextMenu = document.getElementById("__tweb_context_menu__");
    if (contextMenu) {
      contextMenu.remove();
      const returnFocus = contextMenuReturnFocus;
      contextMenuReturnFocus = null;
      returnFocus?.focus?.({ preventScroll: true });
      restoredContextFocus = true;
      send("context-menu-dismiss");
    }
    resetPendingG();
    resetPendingZ();
    if (restoreMode) {
      if (restoredContextFocus && isEditable(activeElement())) setMode("insert");
      else normalMode();
    }
  }

  // `Ctrl-;` flips the whole tmux/browser input plumbing, which is the right tool
  // for a long session inside a web app. Insert mode is the cheap counterpart:
  // a page-local pause of TWeb's own keys so a site's shortcuts (j/k on a feed,
  // f on a player) work, with Escape to come straight back.
  function enterInsertMode() {
    insertMode = true;
    cancelTransient(false);
    // setMode tells the engine to deliver keys natively. A page's own shortcuts
    // (m to mute, j/k on a feed) ignore synthetic events, so routing them
    // through the renderer would make insert mode look like it does nothing.
    setMode("insert", "Esc");
  }

  function leaveInsertMode() {
    if (!insertMode) return;
    insertMode = false;
    // normalMode picks the mode that fits the current focus, and setMode tells
    // the engine whether keys still need to go out natively.
    normalMode();
  }

  function hasTransientMode() {
    return Boolean(copyMenuState || pickerState || gridState || promptHost || searchState || visualState || inspectState || tabListState || historyState || bookmarksState || downloadsState || fileChooserState || helpHost || selectListState || pendingG || pendingZ || document.getElementById("__tweb_context_menu__"));
  }

  // Spends one allowance for this key, if the engine announced it recently.
  //
  // The announcement and the key travel on different channels, so the key can arrive first or the
  // announcement can outlive a key that never comes. The expiry bounds both: late by a second and
  // the key is treated as the person's, which is the behaviour before this existed.
  function takeAgentKey(event, key) {
    if (agentKeys.size === 0) return false;
    if (Date.now() > agentKeysUntil) {
      agentKeys.clear();
      return false;
    }
    for (const name of new Set([event.key, key])) {
      const left = agentKeys.get(name) || 0;
      if (left <= 0) continue;
      if (left === 1) agentKeys.delete(name);
      else agentKeys.set(name, left - 1);
      return true;
    }
    return false;
  }

  function handleNormalKey(event) {
    if (!vimiumEnabled || !shortcutFrame) return;
    const key = physicalKey(event);
    // Spent on a real keydown only. The terminal-text and terminal-key paths call this with a plain
    // object that has no `type`; those are the person's keys and must not eat the agent's allowance.
    const agentKey = event.type === "keydown" ? takeAgentKey(event, key) : false;

    // The Escape we asked the main process to deliver belongs to the page. Let
    // it run, then take focus back so the next key is a TWeb command again.
    if (key === "Escape" && passThroughEscape) {
      passThroughEscape = false;
      clearTimeout(passThroughEscapeTimer);
      setTimeout(() => {
        activeElement()?.blur?.();
        normalMode();
      }, 0);
      return;
    }

    // The search bar's keys, when the bar is in another frame, before anything here can read
    // them as commands.
    if (forwardSearchKey(event, key)) return;

    // The copy menu's second key, before anything else can claim it — including Escape, which
    // closes only the menu and leaves a `v` pick where it was.
    if (handleCopyMenuKey(event, key)) return;

    // Escape is handled before defaultPrevented/isComposing/editable checks so one
    // physical press always cancels the current TWeb mode.
    // Except a help filter, which Esc clears first (`handleHelpKey`).
    if (key === "Escape" && hasTransientMode() && !(helpHost && (helpSearch?.typing || helpSearch?.query))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      cancelTransient();
      return;
    }

    // Before insert mode: the select the list belongs to counts as editable.
    if (handleSelectListKey(event, key)) return;

    // Insert mode hands every key to the page so its own shortcuts work; Escape
    // is the one key TWeb keeps, otherwise there would be no way back.
    if (insertMode) {
      if (key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      leaveInsertMode();
      return;
    }

    // An offscreen window never gets Chromium's own fullscreen Escape handling,
    // so the page would stay fullscreen until a click or a resize broke it.
    if (key === "Escape" && document.fullscreenElement) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void document.exitFullscreen?.();
      return;
    }

    if (handleHelpKey(event, key)) return;
    if (handlePickerKey(event, key)) return;
    if (handleGridKey(event, key)) return;
    if (handleCommandPaletteKey(event, key)) return;
    if (handleVisualKey(event, key)) return;
    if (handleInspectKey(event, key)) return;
    if (handleTabListKey(event, key)) return;
    if (handleSearchKey(event, key)) return;
    if (commandPaletteState) return;
    if (searchState || promptHost || historyState || bookmarksState || downloadsState || fileChooserState) return;

    // A key an agent sent on purpose belongs to the page, whatever it would mean as a TWeb command.
    // Placed after the overlays above so a help, picker or palette that is open still takes its keys.
    if (agentKey) {
      if (eventIsEditable(event)) setMode("insert");
      return;
    }

    if (clearFindHighlights(event, key)) return;

    // The keys a Chrome refugee's hands already know. `H`/`L` do the same thing and are
    // what a vim user reaches for, but nobody arrives with that reflex — they arrive with
    // this one, and finding it dead is a small silent failure on every mistyped step.
    //
    // Alt-arrow rather than Cmd-[: a terminal cannot deliver Cmd combinations to the page
    // without the bypass mode being on, so binding it here would work only sometimes,
    // which is worse than not binding it.
    //
    // BOTH are bound only when nothing editable has focus, and for the same reason: in a
    // text field Chrome gives these keys to the field, not to history — Backspace deletes
    // a character and Alt-arrow moves the caret one word. Measured here without the
    // editable guard on the Alt-arrow branch: with the caret in an input, `M-Left`
    // navigated away from the page and took the typed text with it. Losing a half-filled
    // form to a caret-movement keystroke is exactly the destroy-work case the Backspace
    // guard already existed to prevent; the two keys need the same guard.
    if (event.altKey && !event.ctrlKey && !event.metaKey
      && (key === "ArrowLeft" || key === "ArrowRight")
      && !eventIsEditable(event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      send(key === "ArrowLeft" ? "history-back" : "history-forward");
      return;
    }
    if (key === "Backspace" && !event.ctrlKey && !event.metaKey && !event.altKey
      && !eventIsEditable(event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      send("history-back");
      return;
    }

    if (event.ctrlKey || event.metaKey || event.altKey) return;

    if (eventIsEditable(event)) {
      if (key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        // Hand the page a real Escape first: a suggestion panel closes from the
        // focused field, and blurring first would make the key meaningless.
        dismissPageOverlay();
      } else {
        setMode("insert");
      }
      return;
    }

    if (pendingG) {
      resetPendingG();
      if (key === "g") scrollSurfaceTo(0);
      else if (key === "h") showHistory();
      else if (key === "d") showDownloads();
      // Paper is a chord, not Ctrl-P: Ctrl-P keeps meaning save-as-PDF, which is the case
      // almost every press wants, and silently promoting it to a paper job would surprise
      // someone who wanted the file.
      else if (key === "p") send("print-paper");
      // Record for the agent: start, and again to stop and send the timeline.
      else if (key === "r") send("record-toggle");
      // Record a flow for the agent to learn; the stop asks it to write the site's playbook.
      else if (key === "R") send("learn-toggle");
      else if (key === "i") document.querySelector("input:not([type=hidden]):not(:disabled),textarea:not(:disabled),[contenteditable=true]")?.focus();
      // Vimium's tab and URL keys.
      else if (key === "t") send("next-tab");
      else if (key === "T") send("previous-tab");
      else if (key === "0") send("first-tab");
      else if (key === "$") send("last-tab");
      else if (key === "u" || key === "U") goUpUrl(key === "U");
      else if (key === "e" || key === "E") showPrompt(key === "E", true);
      // Vim's `gx`: the link under a label in the desktop's default browser; `gX` this page.
      else if (key === "x") send("copy-round", { target: "link-external" });
      else if (key === "X") send("open-page-external");
      // tweb's own: `m` is Vimium's set-mark, so taking audio back moved here.
      else if (key === "a") { send("reclaim-audio"); flash("audio"); }
      else return;
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }

    if (pendingZ) {
      resetPendingZ();
      if (key === "i") send("zoom-in");
      else if (key === "o") send("zoom-out");
      else if (key === "z") send("zoom-reset");
      else return;
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }

    // A picked area takes every scroll key, not only `j`/`k`. The arrows and PageUp/PageDown
    // used to go on to the page as a synthetic keydown first and were scrolled only if the page
    // left them alone; an app that binds the arrows itself (a list, a dashboard, a feed) took
    // them and moved its own main view, so in one picked area PageDown scrolled it and ArrowDown
    // scrolled the page around it. Claimed here, before the page sees them.
    // Held media takes its keys first: j/k are volume, not scroll, while it is held.
    if (handleMediaKey(event, key)) return;
    if (scrollHeldSurface(key, event.shiftKey)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }

    // Single-key shortcuts come from `shortcutHelpSections`, the same table `?` renders, so a key cannot
    // be bound without a line in the help. An action returning `false` declines the key.
    let handled = true;
    const action = normalKeyAction(key);
    if (action) {
      handled = action.call(null) !== false;
    } else switch (key) {
      case "Escape":
        // Release a picked scroll or pan surface before bothering the page.
        if (scrollSurface() || panSurface()) {
          scrollTarget = null;
          panTarget = null;
          normalMode();
        } else {
          handled = dismissPageOverlay();
        }
        break;
      default: handled = false;
    }
    if (handled) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }

  // A subframe passed `y` to the top frame (`copyMenuBelongsHere`).
  ipcRenderer.on("tweb-copy-menu", () => {
    if (topFrame) startCopyMenu();
  });

  // The engine opened a copy round; this frame answers with its targets.
  ipcRenderer.on("tweb-copy-round", (_event, target) => {
    if (["image", "image-src", "code", "link", "link-external"].includes(target)) startCopyRound(target);
  });

  // This frame's share of a hint round the engine has just divided up.
  ipcRenderer.on("tweb-hint-space", (_event, space) => {
    drawHints(space && Number.isFinite(space.total) ? space : null);
  });

  // The round ended somewhere — a pick, an Escape, or a key no frame's block matched. Every
  // frame's badges go at once, or the ones that did not own the pick would stay on screen.
  ipcRenderer.on("tweb-hint-end", () => {
    if (pickerState?.mode === "hint") cancelPicker(true, false);
  });

  // A key typed during a shared round. It arrives here rather than through this frame's own
  // key handler because only ONE frame has focus and the badge being typed may be in another.
  ipcRenderer.on("tweb-hint-key", (_event, key, round) => {
    // No badges here while the engine still routes keys to a round: this document lost them
    // without being able to say so — a reload or navigation replaced it. The engine ends the
    // round only if this frame was one that drew.
    if (pickerState?.mode !== "hint") {
      if (Number.isFinite(round)) send("hint-lost", { round });
      return;
    }
    if (key === "Backspace") {
      pickerState.typed = pickerState.typed.slice(0, -1);
    } else {
      pickerState.typed += String(key).toLowerCase();
    }
    updatePicker();
  });

  ipcRenderer.on("tweb-runtime-info", (_event, rows) => {
    const list = helpRuntimeInfo;
    if (!list || !Array.isArray(rows)) return;
    list.replaceChildren();
    for (const [label, value] of rows) {
      const key = document.createElement("dt");
      key.textContent = label;
      key.style.cssText = "margin:0;color:#8ab4f8";
      const detail = document.createElement("dd");
      detail.textContent = value;
      detail.style.cssText = "margin:0;overflow-wrap:anywhere";
      list.append(key, detail);
    }
    list.hidden = false;
    paintNow();
  });

  ipcRenderer.on("tweb-keymap", (_event, pairs) => {
    keymap = new Map(Array.isArray(pairs) ? pairs.filter((pair) => Array.isArray(pair) && typeof pair[0] === "string") : []);
  });
  ipcRenderer.on("tweb-shortcuts-mode", (_event, mode) => {
    const next = mode || {};
    vimiumEnabled = Boolean(next.vimium);
    bypassEnabled = Boolean(next.bypass);
    const root = document.documentElement;
    if (root) {
      root.dataset.twebInputMode = modeIndicator();
      root.dataset.twebBypass = bypassEnabled ? "on" : "off";
    }
    // The global toggle supersedes the page-local one; leaving both on would
    // make Escape mean two different things.
    insertMode = false;
    // The engine clears its own native-key mirror whenever it broadcasts this,
    // so drop the dedupe cache — otherwise a focused input would never re-arm
    // native delivery and its arrow keys would go back to being ignored.
    engineNativeKeys = false;
    if (!vimiumEnabled) cancelTransient(false);
    normalMode();
  });

  // Cell size in CSS pixels. Only main knows it — it owns the pane geometry and the
  // zoom factor — and it changes on every resize and zoom step.
  ipcRenderer.on("tweb-cell-metrics", (_event, metrics) => {
    const next = metrics && metrics.width > 0 && metrics.height > 0 ? metrics : null;
    const same = Boolean(next) === Boolean(cellMetrics) && (!next || (next.width === cellMetrics.width
      && next.height === cellMetrics.height && next.columns === cellMetrics.columns));
    cellMetrics = next;
    if (same) return;
    // 웹 커서가 제자리에 있어도 터미널 셀 위치는 달라질 수 있다.
    lastCaretReport = "";
    reportCaret();
  });

  ipcRenderer.on("tweb-find-state", (_event, state) => {
    if (!state) return;
    findState = { bar: Boolean(state.bar), lit: Boolean(state.lit), query: String(state.query || "") };
    // The bar's own frame keeps the query it is editing; every other frame takes the tab's, so
    // `n` works from whichever frame the match left focus in.
    if (!searchState) lastSearch = findState.query;
  });

  // A key another frame received while this frame's bar is open (`forwardSearchKey`).
  ipcRenderer.on("tweb-search-key", (_event, payload) => {
    if (!searchState || !payload || typeof payload.key !== "string") return;
    handleSearchKey({
      ...payload,
      preventDefault: () => {},
      stopImmediatePropagation: () => {},
    }, payload.key);
  });

  ipcRenderer.on("tweb-find-result", (_event, result) => {
    if (!searchState) return;
    // Only the last outstanding request un-hides the bar: typing faster than the search
    // answers would otherwise put the query back into the document mid-search, and the
    // next result would count the bar again.
    searchPending = Math.max(0, searchPending - 1);
    if (searchPending === 0) {
      clearTimeout(searchRestoreTimer);
      // Enter asked to close once the match it requested had actually landed.
      if (searchState.closeOnResult) {
        cancelSearch(false);
        return;
      }
    }
    searchState.count = result?.matches ? `${result.activeMatchOrdinal}/${result.matches}` : "0/0";
    searchState.paintBar();
    // The bar is a canvas, so a repaint is the only way its new contents reach the pane.
    paintNow();
    setMode("search", searchState.count);
  });

  // --- recording ---
  //
  // Clicks and COMMITTED field changes (the `change` event: a value is reported once, when the
  // field is left or a choice is made, never per keystroke). A sensitive field's value never
  // leaves this page: the rule below is applied here, and the engine applies the same rule again
  // (recorder.cjs `sensitiveField`, kept equal by a test). This preload is sandboxed and cannot
  // require that file.
  const RECORD_SENSITIVE_NAME = /pass|pwd|secret|token|otp|cvc|cvv|card|ssn|security.?code/i;
  const RECORD_SENSITIVE_AUTOCOMPLETE = /current-password|new-password|one-time-code|cc-/i;

  function recordSensitiveField(field) {
    if (String(field.type || "").toLowerCase() === "password") return true;
    if (RECORD_SENSITIVE_AUTOCOMPLETE.test(String(field.autocomplete || ""))) return true;
    return RECORD_SENSITIVE_NAME.test(`${field.name || ""} ${field.id || ""}`);
  }

  // tweb's own overlays (hints, palette, badges) are not the page; clicks on them are not recorded.
  function fromTwebOverlay(event) {
    return event.composedPath().some((node) => typeof node?.id === "string" && node.id.startsWith("__tweb_"));
  }

  function recordClick(event) {
    if (!recordingOn || fromTwebOverlay(event)) return;
    const element = event.composedPath().find(isElement);
    if (!element) return;
    const label = element.innerText || element.getAttribute?.("aria-label") || element.getAttribute?.("title") || "";
    send("record-event", {
      kind: "click", selector: cssSelector(element), text: String(label).slice(0, 120), url: location.href,
    });
  }

  function recordFieldChange(event) {
    if (!recordingOn || fromTwebOverlay(event)) return;
    const element = event.composedPath().find(isElement);
    if (!element || !/^(input|textarea|select)$/.test(element.localName)) return;
    const type = element.localName === "input" ? String(element.type || "text").toLowerCase() : element.localName;
    if (type === "hidden") return;
    const field = { type, name: element.name || "", id: ownId(element) || "", autocomplete: element.autocomplete || "" };
    if (!recordSensitiveField(field)) {
      if (type === "checkbox" || type === "radio") field.checked = Boolean(element.checked);
      else if (type !== "file") field.value = String(element.value ?? "").slice(0, 120);
    }
    send("record-event", { kind: "field", selector: cssSelector(element), field, url: location.href });
  }

  if (topFrame) window.addEventListener("click", holdPinnedLink, false);

  ipcRenderer.on("tweb-recording", (_event, state) => {
    const on = Boolean(state?.recording);
    const learn = on && Boolean(state?.learn);
    const goal = on && typeof state?.goal === "string" && state.goal ? state.goal : null;
    if (on === recordingOn && learn === recordingLearn && goal === recordingGoal) return;
    recordingLearn = learn;
    recordingGoal = goal;
    if (on === recordingOn) {
      if (topFrame) renderIndicator();
      return;
    }
    recordingOn = on;
    // Capture phase, so a page that stops propagation still has its click recorded; the listener
    // only reads, it never cancels.
    if (on) {
      document.addEventListener("click", recordClick, true);
      document.addEventListener("change", recordFieldChange, true);
    } else {
      document.removeEventListener("click", recordClick, true);
      document.removeEventListener("change", recordFieldChange, true);
    }
    if (topFrame) renderIndicator();
  });

  document.addEventListener("fullscreenchange", onFullscreenChange);

  // A same-document navigation (pushState, popstate) in the top frame. The held media is let go
  // by `mediaSurface` on the next key or the element's next event either way; this makes the
  // indicator go at the moment the page changes, even with the video paused and nothing firing.
  ipcRenderer.on("tweb-page-changed", () => {
    if (!mediaTarget) return;
    const showing = document.documentElement?.dataset.twebMode === "media";
    if (!mediaSurface() && showing) normalMode();
  });
  ipcRenderer.on("tweb-audio-state", (_event, state) => {
    audioState = { muted: Boolean(state?.muted), owner: state?.owner || null };
    renderIndicator();
  });

  ipcRenderer.on("tweb-select-all", () => {
    if (!frameOwnsCaret()) return;
    const active = activeElement();
    if (isTag(active, "input") || isTag(active, "textarea")) {
      active.select();
    } else {
      document.execCommand("selectAll");
    }
  });

  // Cmd motions are driven directly rather than dispatched as key events, for the same
  // reason `tweb-select-all` is: a `meta` modifier goes down the native path, and a
  // synthetic native key carries no default editing behaviour with it. Here the renderer
  // already knows the selection and the focused field, which is all these need.
  ipcRenderer.on("tweb-caret-motion", (_event, motion) => {
    if (!frameOwnsCaret()) return;
    const active = activeElement();
    const key = motion?.key;
    const extend = Boolean(motion?.extend);
    if (moveTextControlCaret(active, key, extend)) return;
    if (active?.isContentEditable) moveContentEditableCaret(key, extend);
  });

  ipcRenderer.on("tweb-tabs", (_event, model) => {
    renderTabList(model);
  });

  ipcRenderer.on("tweb-history", (_event, model) => {
    renderHistoryModel(model);
  });

  ipcRenderer.on("tweb-bookmarks", (_event, model) => {
    renderBookmarksModel(model);
  });

  ipcRenderer.on("tweb-downloads", (_event, model) => {
    renderDownloadsModel(model);
  });

  ipcRenderer.on("tweb-file-chooser", (_event, request) => {
    showFileChooser(request || {});
  });

  ipcRenderer.on("tweb-file-chooser-completion", (_event, model) => {
    renderFileChooserCompletion(model);
  });

  ipcRenderer.on("tweb-transfer", (_event, summary) => {
    transferState = summary || null;
    renderIndicator();
    // A transfer badge that waits for the frame clock can miss the completion entirely on
    // an idle page — the one moment the badge exists to cover.
    paintNow();
  });

  // Paper printing rides the transfer badge rather than `flash`: the outcome of a job the
  // user cannot see in any queue window needs to outlast 650ms, and "no printer configured"
  // is the answer they are most likely to get and least able to guess.
  //
  // It deliberately overwrites the "✓ file.pdf" the save already posted. The PDF is on disk
  // either way and `gd` still lists it; what changes is whether the paper the user asked
  // for is coming, and that is the newer and more surprising fact.
  // A one-line message from the engine, shown the way a key's own feedback is (`flash`), but long
  // enough to read: it was not a reaction to a key the user is watching for.
  // A site asking for a device or notifications. Main holds the request and takes the answer keys
  // itself (`routePermissionKey`), so this is the picture of the question and a place to click.
  // Top frame only: main sends it to the main frame, and an iframe's copy would be a second box.
  let permissionHost = null;
  ipcRenderer.on("tweb-permission-prompt", (_event, prompt) => {
    if (prompt === undefined || window !== window.top) return;
    permissionHost?.remove();
    permissionHost = null;
    if (!prompt) return;
    const host = document.createElement("div");
    host.id = "__tweb_permission__";
    host.style.cssText = "position:fixed;inset:0 0 auto 0;z-index:2147483647;pointer-events:none";
    const shadow = host.attachShadow({ mode: "open" });
    const box = document.createElement("div");
    box.style.cssText = "box-sizing:border-box;width:min(560px,calc(100vw - 32px));margin:14px auto;padding:12px 14px;border:2px solid #f6a723;border-radius:8px;background:#202124;color:#e8eaed;box-shadow:0 8px 28px #000a;pointer-events:auto;font:14px/1.4 system-ui,-apple-system,sans-serif";
    const question = document.createElement("div");
    const site = document.createElement("b");
    site.textContent = String(prompt.origin || "This site").replace(/^https?:\/\//, "");
    question.append(site, document.createTextNode(` wants to use the ${prompt.what}`));
    const choices = document.createElement("div");
    choices.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;margin-top:10px";
    for (const [key, label, answer] of [["y", "Allow once", "once"], ["a", "Always allow", "always"], ["n", "Deny", "deny"], ["N", "Never", "never"]]) {
      const button = document.createElement("button");
      button.type = "button";
      button.style.cssText = "border:1px solid #5f6368;border-radius:5px;background:#303134;color:#e8eaed;padding:4px 9px;font:12px system-ui,-apple-system,sans-serif;cursor:pointer";
      const keyLabel = document.createElement("span");
      keyLabel.textContent = key;
      keyLabel.style.cssText = "font:12px ui-monospace,Menlo,monospace;color:#f6a723;margin-right:6px";
      button.append(keyLabel, document.createTextNode(label));
      button.onmousedown = (event) => {
        event.preventDefault();
        send("permission-answer", { id: prompt.id, answer });
      };
      choices.append(button);
    }
    box.append(question, choices);
    shadow.append(box);
    document.documentElement.append(host);
    permissionHost = host;
    paintNow();
  });

  // A new kind of failure is shown; a repeat only counts on a badge already up (see main.cjs
  // `announceUncaught`), so one bug firing on every pointer move cannot keep it on screen.
  ipcRenderer.on("tweb-engine-error", (_event, report) => {
    if (!topFrame || !report || typeof report.message !== "string") return;
    if (!report.first && engineError?.key !== report.key) return;
    engineError = { key: report.key, message: report.message.slice(0, 160), count: report.count, total: report.total };
    if (report.first) {
      if (engineErrorTimer) clearTimeout(engineErrorTimer);
      engineErrorTimer = setTimeout(() => {
        engineErrorTimer = null;
        engineError = null;
        renderIndicator();
      }, ENGINE_ERROR_SHOW_MS);
    }
    renderIndicator();
  });

  ipcRenderer.on("tweb-flash", (_event, message) => {
    if (typeof message === "string" && message) flash(message, 2500);
  });

  // A carry waiting for the person's answer (main.cjs `askCarry`). Its own host at the top of the
  // page, not a badge in the corner: it asks for something, and the code it shows is the answer.
  // Closed shadow root, so the page's scripts cannot read the code off it.
  let carryHost = null;
  let carryText = null;
  ipcRenderer.on("tweb-carry", (_event, state) => {
    if (!topFrame) return;
    if (!state || typeof state.text !== "string") {
      carryHost?.remove();
      carryHost = null;
      carryText = null;
      return;
    }
    if (!carryHost?.isConnected) {
      if (!document.documentElement) return;
      const host = document.createElement("div");
      host.id = "__tweb_carry__";
      host.setAttribute("aria-hidden", "true");
      host.style.cssText = "position:fixed;left:50%;top:8px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;max-width:calc(100vw - 16px)";
      const shadow = host.attachShadow({ mode: "closed" });
      const bar = document.createElement("div");
      bar.style.cssText = [
        "box-sizing:border-box", "padding:6px 12px", "border:2px solid #fdd663", "border-radius:6px",
        "background:#202124f2", "color:#fdd663", "box-shadow:0 2px 10px #000a",
        "font:700 13px/18px ui-monospace,SFMono-Regular,Menlo,monospace", "white-space:normal",
      ].join(";");
      shadow.append(bar);
      document.documentElement.append(host);
      carryHost = host;
      carryText = bar;
    }
    const typed = Number(state.typed) || 0;
    const wrong = Number(state.wrong) || 0;
    carryText.textContent = `⇄ ${state.text}${typed ? ` · ${"•".repeat(typed)}` : ""}${wrong ? ` · ${wrong} wrong` : ""}`;
  });

  ipcRenderer.on("tweb-print-paper", (_event, result) => {
    if (!result) return;
    transferState = {
      text: result.ok ? `⎙ ${result.filename} queued for printer` : `✕ ${result.message}`,
      tone: result.ok ? "done" : "failed",
      state: "completed",
      path: result.message,
    };
    renderIndicator();
    paintNow();
    // Long enough to read a sentence, since it is the only report of the job there will be.
    setTimeout(() => {
      if (transferState && transferState.path === result.message) {
        transferState = null;
        renderIndicator();
        paintNow();
      }
    }, 6000);
  });

  ipcRenderer.on("tweb-tab-state", (_event, model) => {
    updateTabState(model);
  });

  ipcRenderer.on("tweb-context-menu", (_event, model) => {
    showBrowserContextMenu(model);
  });

  ipcRenderer.on("tweb-context-inspect", (_event, point) => {
    inspectContextPoint(point);
  });

  ipcRenderer.on("tweb-context-copy-image", (_event, point) => {
    copyContextImage(point);
  });

  // Only the top frame answers agent requests; subframe refs would collide.
  ipcRenderer.on("tweb-agent-request", (_event, request) => {
    if (!topFrame || !request || typeof request.id !== "number") return;
    try {
      ipcRenderer.send("tweb-agent-response", { id: request.id, result: agentDispatch(request) });
    } catch (error) {
      ipcRenderer.send("tweb-agent-response", { id: request.id, error: String(error?.message || error) });
    }
  });

  ipcRenderer.on("tweb-agent-keys", (_event, announced) => {
    if (!announced || !Array.isArray(announced.keys)) return;
    for (const name of announced.keys) {
      if (typeof name === "string") agentKeys.set(name, (agentKeys.get(name) || 0) + 1);
    }
    agentKeysUntil = Date.now() + 1500;
  });

  ipcRenderer.on("tweb-frame-mode", (_event, state) => {
    if (topFrame && state?.mode) setMode(state.mode, state.detail || "");
  });

  ipcRenderer.on("tweb-terminal-text", (_event, text) => {
    if (!vimiumEnabled || insertMode || !shortcutFrame || typeof text !== "string" || [...text].length !== 1) return;
    const mapped = commandKey(text);
    if (!mapped || eventIsEditable({ composedPath: () => [] })) return;
    // Only the frame that owns focus handles terminal text. The main frame
    // yields when an iframe is focused; background subframes ignore it.
    if (topFrame && isTag(document.activeElement, "iframe", "frame")) return;
    if (!topFrame && !document.hasFocus()) return;
    handleNormalKey({
      key: mapped,
      code: "",
      shiftKey: mapped !== mapped.toLowerCase(),
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      composedPath: () => [],
      preventDefault: () => {},
      stopImmediatePropagation: () => {},
    });
  });

  ipcRenderer.on("tweb-terminal-key", (_event, payload) => {
    if (!payload || typeof payload.key !== "string") return;
    const active = activeElement() || document.body;
    const editable = isEditable(active);
    // Insert mode must not rewrite Korean keys to their Latin command letters —
    // the page is receiving them as text, not as TWeb commands.
    const mapped = vimiumEnabled && shortcutFrame && !editable && !insertMode
      ? commandKey(payload.key, Boolean(payload.shiftKey))
      : payload.key;
    let prevented = false;
    let stopped = false;
    const event = {
      key: mapped,
      code: payload.code || "",
      shiftKey: Boolean(payload.shiftKey),
      ctrlKey: Boolean(payload.ctrlKey),
      metaKey: Boolean(payload.metaKey),
      altKey: Boolean(payload.altKey),
      isComposing: false,
      defaultPrevented: false,
      composedPath: () => [active],
      preventDefault() { prevented = true; this.defaultPrevented = true; },
      stopImmediatePropagation() { stopped = true; },
    };
    if (payload.event === "keydown") handleNormalKey(event);
    if (prevented || stopped) return;

    const init = {
      key: payload.key,
      code: payload.code || payload.key,
      bubbles: true,
      cancelable: true,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
    };
    const runDefault = active.dispatchEvent(new KeyboardEvent(payload.event, init));
    if (payload.event !== "keydown") return;
    if (runDefault) performKeyDefault(active, payload, editable);
    if (payload.synthesizeKeyUp) active.dispatchEvent(new KeyboardEvent("keyup", init));
  });

  addEventListener("keydown", handleNormalKey, true);
  if (!selectsBelongToTop) watchSelectDocument(document);
  function handleFocusIn(event) {
    // Focus entering a preloadless frame arrives here as the IFRAME element; the field is
    // what `activeElement` finds inside it.
    const editable = isEditable(event.target) || isEditable(activeElement());
    if (vimiumEnabled && editable && !searchState && !promptHost) setMode("insert");
    reportCaret();
  }
  // BrowserWindow stays hidden for offscreen painting. Once its focused input
  // blurs, Chromium may stop servicing requestAnimationFrame altogether, which
  // used to leave the terminal cursor behind indefinitely.
  // A microtask still runs after the complete focus transition (including the
  // matching focusin), without depending on a visible frame clock.
  function handleFocusOut() {
    queueMicrotask(() => {
      if (!hasTransientMode()) normalMode();
      reportCaret();
    });
  }
  addEventListener("focusin", handleFocusIn, true);
  addEventListener("focusout", handleFocusOut, true);
  for (const event of ["input", "keyup", "click", "selectionchange"]) {
    document.addEventListener(event, reportCaret, true);
  }
  document.addEventListener("scroll", reportCaret, true);
  addEventListener("resize", reportCaret);
  document.addEventListener("scroll", drawVisualSelection, true);
  addEventListener("resize", drawVisualSelection);
  // A scroll or a resize here moves every child frame's box, and a child has no way to
  // notice that from the inside — its own viewport did not change.
  document.addEventListener("scroll", broadcastFrameOffsets, true);
  addEventListener("resize", broadcastFrameOffsets);
  // A frame that has just loaded has not been told where it is yet, and the parent is
  // the only one that can say. Both ends push: the child asks on startup, the parent
  // answers each child as it commits.
  addEventListener("load", broadcastFrameOffsets);
  requestFrameOffset();
  addEventListener("blur", () => {
    cancelPicker(false);
    resetPendingG();
    resetPendingZ();
  });

  // The main-world shim cannot reach IPC, so it announces the request as a DOM event and
  // this listener carries it across. Every frame listens: an iframe's print() is the
  // parent page's print in Chrome too.
  addEventListener("tweb-print-request", () => send("print"));

  const initializeDocument = () => {
    document.documentElement.dataset.twebInputMode = modeIndicator();
    if (shortcutFrame) {
      ensureIndicator();
      normalMode();
      reportCaret();
    }
  };
  if (document.documentElement) initializeDocument();
  else addEventListener("DOMContentLoaded", initializeDocument, { once: true });

  // How a preload that is alive but unregistered gets itself back on the books.
  //
  // The engine drops a key when the frame it would go to is not in its ready set, and after
  // a renderer crash and reload that set can end up empty while this preload is running
  // perfectly well — the page paints, the mode badge is there, and every shortcut is
  // silently discarded. The engine pings on a dropped key; answering with the same
  // registration it would have sent at startup is the whole repair.
  //
  // Safe to answer more than once: `tweb-preload-ready` is idempotent on the engine side —
  // it sets membership in two sets by frame key rather than accumulating anything.
  ipcRenderer.on("tweb-are-you-there", () => {
    ipcRenderer.send("tweb-preload-ready", { shortcutFrame });
  });

  // Register only after every listener above is installed. Main then targets
  // this frame for IPC broadcasts without racing preload initialization.
  // Report whether this frame can run TWeb shortcuts. A cross-origin subframe
  // cannot, and main needs to know so it does not hand keys to a frame that
  // will silently drop them.
  ipcRenderer.send("tweb-preload-ready", { shortcutFrame });
  // A page that drives the keyboard itself asks for every key (see `pageKeysWanted` in main).
  // Any frame may ask: a claude.ai artifact is an iframe of another origin under the viewer.
  const askPageKeys = () => {
    if (document.querySelector('meta[name="tweb:keys" i][content="page" i]')) send("page-keys", true);
  };
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", askPageKeys, { once: true });
  else askPageKeys();
  // Tells a parent's `preloadlessChildDocument` that this frame handles its own keys.
  if (!topFrame && document.documentElement) document.documentElement.dataset.twebPreload = "1";
}
