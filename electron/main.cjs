// tweb-electron/main.cjs — Electron offscreen browser → Kitty graphics.
//
// Follows the cliweb approach exactly:
// - tmux passthrough: double-escaped ESC + pane origin anchor
// - a=T transfer&display, C=1, f=100 PNG, local file transport
// - frame files avoid flooding the terminal with bytes; direct transfer is the fallback
// - alternate screen and raw mode are handled by tweb-pane (Rust)

const electron = require("electron");
const { app, clipboard, nativeImage, screen, shell } = electron;
// `TWEB_BROWSER=chrome` puts the tabs in the user's real, managed Chrome over CDP; see
// cdp/backend.cjs. Unset, these are Electron's own objects and nothing below changes.
// Its diagnostics are always recorded, like every other engine line (see `debugLogging`).
const pageBackend = require("./cdp/backend.cjs").createBackend(electron, { debug: true });
const { BrowserWindow, ipcMain, session } = pageBackend;
const { isGoogleSignInRejection, signInNoticePage } = require("./cdp/sign-in-block.cjs");
const sitePermissionRules = require("./site-permissions.cjs");
const { isStartPage, parseListeningPorts, startPageUrl } = require("./start-page.cjs");
const { toCdpKey } = require("./cdp/input.cjs");
const { createHeldKeys, macKeyCode } = require("./held-keys.cjs");
const { searchUrl, suggestUrl, parseSuggestions, keywordSearch, keywordTable } = require("./search-engines.cjs");
// The frame whose editable armed native key delivery, per tab (see "insert-mode"). Declared up
// here because the mode resets that clear it run from functions defined well above that case.
const insertModeOwners = new WeakMap();
const {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} = require("node:fs");
const { execFile, execFileSync, spawn } = require("node:child_process");
const { Worker } = require("node:worker_threads");
const { AsyncLocalStorage } = require("node:async_hooks");
// console.error's own formatting, applied before a line is compared with the one before it.
const { format: formatLogLine } = require("node:util");
const net = require("node:net");
const { hangulKeys } = require("./hangul-keys.cjs");
const { TEXT_MODES, focusHookCommands, keysAreText } = require("./input-source.cjs");
const path = require("node:path");
const { createInputTrace } = require("./input-trace.cjs");
const { runtimeInfoRows } = require("./runtime-info.cjs");
const { StringDecoder } = require("node:string_decoder");
const { MouseClickState } = require("./mouse-click-state.cjs");
const { tabShowingPage } = require("./tab-dedupe.cjs");
const os = require("node:os");
const settings = require("./settings.cjs");
const { parseKeymap } = require("./keymap.cjs");
const { createPaintCollector, minorCollector } = require("./paint-memory.cjs");

// `tweb action` drives a tab with agent-browser over CDP. The Electron engine opens no CDP port for
// it: the endpoint is cdp-relay.cjs, opened per run and closed after (see there for why not
// --remote-debugging-port). `agent.cdp = false` refuses `tweb action` on Electron tabs outright.
const { openCdpRelay } = require("./cdp-relay.cjs");
const agentCdpAllowed = () => settings.get("agent.cdp") !== false;
const { ENGINE_LABELS, engineBadgeModel, pinLists, pinTable, routeNavigation } = require("./engine-routing.cjs");
const { engineKind } = require("./cdp/backend.cjs");
const { PasteState, PASTE_START } = require("./paste-state.cjs");
const { startAgentServer, runtimeDir, STREAM } = require("./agent-server.cjs");
const watchStream = require("./watch-stream.cjs");
const carryLib = require("./carry.cjs");
const { buildBrowserContextMenu, externalOpenable } = require("./context-menu.cjs");
const { visibleTmuxClientTtys, parseVisibilityPush, hideTransition } = require("./tmux-visibility.cjs");
const { normalizeUrl } = require("./url-normalization.cjs");
const { waitFor } = require("./agent-wait.cjs");
const { elementCrop, findAgentPane, pasteToAgent, inspectMessage } = require("./agent-handoff.cjs");
const presenceLib = require("./agent-presence.cjs");
const { Recording, cleanPageEvent, oneLine, timelineMarkdown } = require("./recorder.cjs");
const { evaluate } = require("./agent-eval.cjs");
const { navigate: agentNavigateTab, historyWord } = require("./agent-navigate.cjs");
const { patchGeometry, patchCursorMove, patchRelativeKeys, unionDamage } = require("./patch-geometry.cjs");
const {
  findTerminalApp, parseProcessTable, parseTtyPids, preferredClientTty,
} = require("./terminal-focus.cjs");
const { deflateFramesAllowed } = require("./deflate-policy.cjs");
const { relativePatchesDecision } = require("./relative-placement.cjs");
const {
  placeholderBlock, placeholdersDecision, MAX_ROWS: PLACEHOLDER_MAX_ROWS, graphicsWithCells,
} = require("./placeholder-cells.cjs");
const { createPatchBudget } = require("./patch-budget.cjs");
const { passthroughRuns } = require("./tmux-passthrough.cjs");
const {
  terminalSequence, screenOrigin, outerTmuxPath, createOuterTmuxSource,
  describeOuterTmux, outerTmuxShows, outerTmuxTransition, POLL_MS: OUTER_TMUX_POLL_MS,
} = require("./outer-tmux.cjs");
const { parkSequence, unparkSequence } = require("./terminal-caret.cjs");
const { markdownLink, clipboardUrl } = require("./copy-format.cjs");
const {
  shmFramesDecision, paneShmMedium, shmPatchName, paneShmNames, shmFrameName, shmMarkerName, abandonedShmFrames,
  SHM_RING, SHM_PATCH_RING,
} = require("./shm-frames.cjs");
const {
  mouseEventParams, pointerTarget, nextCapture, routingCapture, outermostSession, reusableVerdict,
} = require("./oopif-input.cjs");
const { capability } = require("./engine-capabilities.cjs");
const { interpolatePoints } = require("./pointer-interpolation.cjs");
const { NativeInput, createPaneNative, paneGeometry } = require("./native-input.cjs");
const { shareLabels } = require("./hint-labels.cjs");
const { cachesToClear, cachePaths, DISPOSABLE: DISPOSABLE_CACHES } = require("./profile-hygiene.cjs");
const {
  RELAY_JPEG_QUALITY,
  centeredStatusSequence,
  fullscreenSurfaceScale,
  scaledSurfaceSize,
  floatingLayoutSize,
  displayWindowOptions,
  centeredDisplayBounds,
  relayInputEvents,
} = require("./float-display.cjs");
const {
  frameRateTiers,
  playbackHeadroom,
  floatingFrameRateTiers,
  playbackWindowMs,
  settledFrameRate,
  interactionRate,
  KEY_ECHO_MS,
  TYPING_PAINT_MS,
  paintsAhead,
  isKeyboardInput,
  PLAYBACK_BYTE_BUDGET,
  remoteFrameRateTiers,
  nextWireEstimate,
  REMOTE_BYTE_BUDGET,
} = require("./frame-rate-policy.cjs");
const { watchedPid, abandonedFrameFiles } = require("./orphan-watch.cjs");
const { startOrphanReaper } = require("./orphan-reaper.cjs");
const { createLogCollapser } = require("./log-collapse.cjs");
const {
  surfacePlan, surfaceResizeNeeded, paintingTransition, agentNeedsGeometry, agentSendsInput, INPUT_SETTLE_MS,
  restoredLayoutScript,
  presentedFrameScript, acceptsRestoredPaint, layoutPixels,
} = require("./surface-policy.cjs");
const { pressEvents, typeSteps, typedKeys, parseChord, terminalKeyText } = require("./agent-key.cjs");
const { pdfKeyAction, pdfViewportScript, findPdfFrame } = require("./pdf-frame.cjs");
const { recoveryDecision } = require("./renderer-recovery.cjs");
const { rendererUsage, memoryDecision } = require("./renderer-memory.cjs");
const { IDLE: FIND_IDLE, findStep, endStep } = require("./find-session.cjs");
const { withHistoryLock } = require("./history-lock.cjs");
const {
  parseClaim,
  claimExpired,
  audioDecision,
  shouldReleaseClaim,
  heartbeatOwns,
  HEARTBEAT_MS: AUDIO_HEARTBEAT_MS,
} = require("./audio-owner.cjs");
const { settleAudioFocus } = require("./audio-focus.cjs");
const {
  abandonedClaimFiles,
  claimIsReleasable,
  claimWindowSessionSlot,
  isRestorableUrl,
  normalizeWindowSession,
  parseSlotClaim,
  sessionWithOpenedUrl,
  windowSessionForSave,
  windowSessionKeys,
} = require("./window-session.cjs");
const {
  parseHistoryLines,
  historyDays,
  removeEntries,
  appendedSince,
  compactLines,
} = require("./history-view.cjs");
const {
  foldBookmarkLines, bookmarkLine, tombstoneLine, parseChromeBookmarks, mergeBookmarks, filterBookmarks,
} = require("./bookmarks.cjs");
const {
  extensionsDir,
  loadExtensions,
  watchServiceWorkers,
} = require("./extensions.cjs");
const { extensionReport } = require("./extension-report.cjs");
const { createPaneWriter, fdSink, channelSink, writeFully } = require("./frame-writer.cjs");
const { serverIdentityFrom, paneKey } = require("./pane-identity.cjs");
const {
  PaneRegistry, createPaneRecord, applyVisibility: recordVisibility,
  applyFrameTier: recordFrameTier, applySurface: recordSurface, applyAudio: recordAudio,
  audioOwnerAmong, paneImageIds, collidingImageRange, PATCH_ID_COUNT,
} = require("./pane-registry.cjs");
const { paneFrameFileList, runTeardown } = require("./teardown.cjs");
const { remoteNetwork, remoteProfileDir, proxyConfig } = require("./remote-network.cjs");
const { handleFileRequest } = require("./markdown-page.cjs");
const { transparentPages, transparentWindowOptions } = require("./transparent-pages.cjs");
const { popupNeedsFreshDocument, retryLoad } = require("./popup-fresh-document.cjs");
const {
  parseControlLine, resolveTarget, formatOutbound, keyboardRestoreEvent,
} = require("./pane-control.cjs");
const { createControlGate } = require("./control-gate.cjs");
const { isHostedRuntime, hostProtocolVersion } = require("./hosted-runtime.cjs");
const {
  createFrameContext, nextPatchId: takeNextPatchId, notePatch, takeLivePatchIds,
  applyFrameViewport, queueGfxFrame: enqueueGfxFrame, completeGfxFrame,
  takeWholeFrameBase, settleWholeFrameBase, retirePatchesOnPlace, takePatchesToRetire, survivingPatches,
  notePatchCells, wholeFrameCells, noteCellsWritten, forgetCells,
} = require("./frame-context.cjs");
const {
  createPaneWindows, surfaceHeld, holdSurface, releaseSurface, heldScreenshotFrame,
  applyFrameRate: applyPaneFrameRate, isThrottled,
} = require("./pane-windows.cjs");
const {
  transferSummary, downloadRecord, parseDownloadLines, downloadRows, printFilename,
  printShimScript, SETTLED_HOLD_MS,
} = require("./download-state.cjs");
const {
  completionScope, expandHome, completionEntries, completedInput, chosenPaths,
} = require("./file-chooser.cjs");

if (process.env.TWEB_USER_DATA_DIR) {
  app.setPath("userData", process.env.TWEB_USER_DATA_DIR);
}
// `downloads.dir` in config.toml, or TWEB_DOWNLOAD_DIR over it. Read once: Electron takes the
// downloads path at startup, so a change applies from the next engine start.
if (settings.get("downloads.dir")) {
  mkdirSync(settings.get("downloads.dir"), { recursive: true });
  app.setPath("downloads", settings.get("downloads.dir"));
}
if (process.platform === "darwin") {
  app.setActivationPolicy("prohibited");
}
// What `ps`, Activity Monitor and `pkill` call this process.
//
// Without it the engine is one of several processes on the machine named "Electron" — Slack and
// Claude ship their own — and the one that belongs to a terminal pane is indistinguishable from
// the ones that do not. That matters beyond tidiness: `pkill -f Electron` while debugging a
// stuck pane takes the user's chat apps with it, and DESIGN.md's orphan sweeper reasons about
// engines by process, so the name is what a human cross-checks its decisions against.
//
// `process.title` rather than `app.setName`. setName looks like the right call and is the wrong
// one: it also moves `app.getPath("userData")`, which is where every cookie, session and login
// lives — measured here at 1.5GB under "tweb-electron". Renaming the app silently starts a fresh
// profile and logs the user out of everything, which is a steep price for a nicer `ps` line.
// Verified under Electron 43.2.0 that `process.title` alone changes both the `comm` and `args`
// columns and leaves userData exactly where it was.
//
// The helper processes (GPU, renderer, network) keep Chromium's own names: each is a separate
// exec of `Electron Helper`, not a fork of this one, so nothing set here reaches them. They are
// still attributable — their parent is this process, and their --user-data-dir names tweb.
//
// Set again below once the pane is known, since `ps` shows one engine per pane and "which pane
// is this one" is the question being asked when someone reaches for `ps` at all.
process.title = "tweb";
// Whether a supervisor started this process to host panes. Read once: it cannot change over a
// process's life, and re-reading it invites two call sites to disagree about which runtime they
// are in — which is exactly how a hosted pane ends up drawing into a control pipe.
const hostedRuntime = isHostedRuntime(process.env);

// The tmux pane this PROCESS was started in, or null when it has none it may act on.
//
// A per-pane engine's own pane is the pane it serves, so everything tmux-related — the origin
// query, the visibility poll, the passthrough key tables, the pane title — is addressed to it.
// A hosted engine's `TMUX_PANE` is the DAEMON's. Acting on it would query the daemon pane's
// origin, poll the daemon pane's visibility and rewrite the daemon pane's title, all on behalf of
// panes that are somewhere else entirely — measured in the same class of defect as the agent
// socket claimed as `agent-%304.sock`. So a host has no pane of its own, and every one of those
// call sites falls through to its "not in tmux" branch, which already exists and is already
// correct. A hosted pane's geometry and visibility arrive over its own connection instead.
const ownTmuxPane = hostedRuntime ? null : (process.env.TMUX_PANE || null);
// `--ssh`: this pane's network is a remote host's, through the tunnel its frontend opened. Never
// on a host: the frontend keeps a tunnelled pane off the daemon, because a proxy is per session
// and a host's panes share one. The profile moves before anything opens it — `ready` is too late,
// Chromium has the cookie store by then. See remote-network.cjs for why the profile moves at all.
const remote = hostedRuntime ? null : remoteNetwork(process.env);
if (remote) {
  app.setPath("userData", remoteProfileDir(app.getPath("userData"), remote));
  // WebRTC's UDP does not go through SOCKS; without this a page on the remote network could
  // still read the local machine's addresses.
  app.on("web-contents-created", (_event, contents) => {
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  });
}
// Now that the pane is known, say which one this is. A host serves many panes and names none of
// them; a per-pane engine names the pane it belongs to, which is what tells two engines apart in
// `ps` when two panes are open. The `comm` column truncates to about 15 characters, so the
// distinguishing part goes early — `tweb %5`, not `tweb (pane %5)`.
process.title = hostedRuntime ? "tweb host" : (ownTmuxPane ? `tweb ${ownTmuxPane}` : "tweb");
let quitting = false;
// Independent toggles: bypass (P) and vimium turn on and off separately.
//   Ctrl-;  → bypass toggle (whether Cmd-K/A/... go to the page)
//   Ctrl-:  → vimium toggle (f/j/k/... normal-mode keys)
// Their combination makes the mode indicator:
//   vimium on  + bypass off = N (normal)
//   vimium off + bypass on  = P (passthrough)
//   vimium on  + bypass on  = N-vim (both)
//   vimium off + bypass off = D (web only)
// The shortcut mode is per-pane, on the input state beside the parse buffer it steers. A user
// switching one pane to passthrough is saying it about THAT pane's page; shared, one Ctrl-;
// re-routed every pane's keys at once, and a pane in insert mode made every other pane's typing go
// native. Same for the insert-mode mirror below.
// Pane visibility lives in the registry record, not in a variable beside it. It is the gate on
// frame send, frame rate, and the surface plan — and on a terminal with tmux
// `allow-passthrough=all`, which forwards a hidden pane's passthrough to whatever window the
// client is actually viewing, it is the only thing between a hidden pane and drawing over the
// user's visible one. A second copy of it is therefore the one piece of state that must not exist.

const passthroughClientTables = new Map();

// Where this pane lives *right now* is `vis().placement`, on the pane's record. `sess().identity`
// above is the startup identity and stays pinned because the window-session save path is derived
// from it, but a pane moves: `break-pane` gives it a new window id and `join-pane` can change its
// session too. Matching clients against the startup window then fails for every client, the pane
// looks hidden, and painting stops — the pane freezes after being moved. Visibility therefore
// tracks the live placement instead.
let originalPaneTitle = null;
const tabFrames = new Map();
const tabZoomFactors = new Map();
const tabSessionUrls = new Map();
// The last main-frame load failure per tab, and the error page shown for it. `tweb navigate` reads
// it to tell "the tab is on tweb's error page for my URL" from a page that merely loaded.
const tabLoadFailures = new WeakMap();
// The pane a tab belongs to. Every event a tab emits — paint above all — arrives with the tab and
// nothing else, so this is what turns that into a pane. Read at fire time and never captured when a
// handler is registered: `configureTab` runs before `adoptTab` records the mapping.
const tabPanes = new Map();
// Recovery attempts per tab, so a page that crashes its renderer on every load stops being
// reloaded instead of looping forever. See renderer-recovery.cjs.
const tabRendererRecoveries = new Map();
// The last key, click or paste per tab (epoch-ms) — the person's, or an agent call that reached the
// page — and the memory guard's per-tab state.
// WeakMaps: a closed tab takes its entries with it. See renderer-memory.cjs.
const tabLastUserInput = new WeakMap();
const tabMemoryGuard = new WeakMap();
// Shared on purpose, and shared BEYOND this process: `historyPath` is one file per user-data
// directory that every pane and every engine appends to under a lock, because history is the user's,
// not the pane's. See `historyLockPath`.
const navigationHistory = [];
let navigationSerial = 0;
// This pane's window-session state, on its record — see `createPaneRecord` for why it cannot be one
// set of module variables once a host serves panes in different tmux windows.
function sess() {
  return currentPane().session;
}

let hiddenWindowWatchdog = null;
let orphanWatchdog = null;
let agentServer = null;
// Set while a close came from the tab list, so the list can be redrawn once the
// tab has actually left `soleWindows.tabs`.
let refreshTabListAfterClose = false;
// Electron logs an ipcNative error when frame.send races preload setup or navigation.
// A frame opts in only after its preload has installed all IPC listeners.
const readyFrameKeysByTab = new WeakMap();
// Context-menu URLs come from Chromium's hit test, not renderer input. Keep them
// here so a compromised page can only choose among the actions we displayed.
const contextMenuStateByTab = new WeakMap();
// Whether Chromium currently holds an open find session for a tab. See find-session.cjs:
// the renderer emits nothing at all for a follow-up request with no session behind it.
const findSessionByTab = new WeakMap();
// The frame whose find bar is open, and the tab's last query. Chromium's find moves focus to the
// frame holding the match it activates, so the frame the person types into stops being the bar's
// frame as soon as the match is in an iframe. Every frame is told both (`broadcastFindState`),
// and a frame without the bar hands its keys back to this one.
const searchBarOwnerByTab = new WeakMap();
const lastFindQueryByTab = new WeakMap();

function setFindSession(tab, state) {
  findSessionByTab.set(tab, state);
  if (state.active) lastFindQueryByTab.set(tab, state.query);
  broadcastFindState(tab);
}

function liveSearchBarOwner(tab) {
  const frame = searchBarOwnerByTab.get(tab);
  if (frame && !frame.isDestroyed() && !frame.detached) return frame;
  searchBarOwnerByTab.delete(tab);
  return null;
}

function broadcastFindState(tab) {
  if (!tab || tab.isDestroyed()) return;
  sendToTabFrames(tab, "tweb-find-state", {
    bar: Boolean(liveSearchBarOwner(tab)),
    lit: Boolean(findSessionByTab.get(tab)?.active),
    query: lastFindQueryByTab.get(tab) || "",
  });
}

function commandLineValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function commandLineUrl() {
  const optionsWithValues = new Set(["--tweb-frame-rate", "--tweb-adaptive-frame-rate", "--tweb-transparent"]);
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === ".") continue;
    if (optionsWithValues.has(argument)) {
      index += 1;
      continue;
    }
    if (!argument.startsWith("--")) return argument;
  }
  return undefined;
}

// Every paint's NativeImage is native memory V8 does not count; see paint-memory.cjs.
const notePaintedBytes = createPaintCollector(minorCollector());

// The CLI resolves `frame_rate.*` from config.toml and passes the result as a flag; the setting is
// the fallback for an engine started some other way.
const configuredFrameRate = Number.parseInt(
  commandLineValue("--tweb-frame-rate") || String(settings.get("frame_rate.max")),
  10
);
const maxActiveFrameRate = Number.isFinite(configuredFrameRate)
  ? Math.min(60, Math.max(1, configuredFrameRate))
  : 30;
const configuredAdaptiveFrameRate = commandLineValue("--tweb-adaptive-frame-rate");
const adaptiveFrameRate = configuredAdaptiveFrameRate !== undefined
  ? configuredAdaptiveFrameRate !== "0"
  : settings.get("frame_rate.adaptive");
const idleFrameRate = adaptiveFrameRate ? Math.min(maxActiveFrameRate, 4) : maxActiveFrameRate;
// `tweb open --transparent` passes this; `page.transparent` in config.toml is read per new tab, so
// it reaches hosted panes too, whose ATTACH carries no such flag. See transparent-pages.cjs.
const transparentFlag = commandLineValue("--tweb-transparent") === "1";
function newTabsTransparent(engine = pageBackend.kind) {
  return transparentPages({ flag: transparentFlag, setting: settings.get("page.transparent"), backend: engine });
}
// The tabs created transparent. Per tab rather than read from the setting at paint time: the
// setting can change under a running engine, and a tab created clear must keep refusing patches
// (see transparent-pages.cjs) even after the setting is turned off.
const transparentTabs = new WeakSet();
// See frame-rate-policy.cjs for why playback is its own tier and how it is detected.
const frameRates = frameRateTiers(maxActiveFrameRate, adaptiveFrameRate);
const playbackWindow = playbackWindowMs(idleFrameRate);
// The window/tab and frame-rate state for this pane. Like the frame context, the shipping path
// has exactly one and runs through it — the ceiling is per-pane because a host serves panes
// launched with different `--tweb-frame-rate` settings, and because the adaptive tiers are decided
// by counting THAT pane's paints.
const soleWindows = createPaneWindows({
  maxFrameRate: maxActiveFrameRate,
  adaptive: adaptiveFrameRate,
});
// One window context per pane, keyed like `frameContexts` and for the same reason. What lives in
// here is not only the window: `frameIdleTimer`, `activeFrameRate` and `paintsSinceSettle` are
// the adaptive frame-rate state, and sharing those across panes would let one pane's video pull
// another pane's rate up — the tiers are decided by counting THAT pane's paints.
//
// The sole pane's entry IS `soleWindows`, so the single-pane path that ships resolves to the same
// object it always did rather than to a copy of it.
const paneWindows = new Map();

/**
 * The window context a pane owns, created on first use.
 *
 * Keyed rather than assumed, exactly as `frameContextFor` is. A window resolved for the wrong
 * pane does not fail loudly — it draws one pane's page into another pane's rectangle, which is
 * the hazard `attachPane` refuses a second pane to avoid.
 */
function windowsFor(record) {
  const key = record?.key;
  if (!key) return soleWindows;
  const existing = paneWindows.get(key);
  if (existing) return existing;
  // Per-pane rates, not the process's: a hosted engine serves panes whose frontends were launched
  // with different `--tweb-frame-rate` settings.
  const created = createPaneWindows({
    maxFrameRate: maxActiveFrameRate,
    adaptive: adaptiveFrameRate,
  });
  paneWindows.set(key, created);
  return created;
}

/** The window context for the pane a bare call means — the same rule `currentFrames` uses. */
function currentWindows() {
  return windowsFor(currentPane());
}
// `zoom.default`, clamped to 0.5..2 by the schema. A function, not a constant, so an edit to
// config.toml reaches the next tab without restarting the engine.
function defaultZoomFactor() {
  return settings.get("zoom.default");
}
const configuredDeviceScaleFactor = Number.parseFloat(process.env.TWEB_DEVICE_SCALE_FACTOR || "");
// A Kitty placement with z >= 0 covers the terminal's own text — including the
// cell the terminal paints IME preedit into, and the cursor we park on the web
// caret for it. So a composing Korean syllable was drawn behind the page and never
// seen. Below the text the page still shows through: the cells tmux fills a pane
// with carry the default background, which the terminal leaves see-through.
// Measured in Ghostty; `TWEB_IMAGE_Z=0` restores the old layering if some terminal
// paints those cells opaque.
const configuredImageZ = Number.parseInt(process.env.TWEB_IMAGE_Z || "", 10);
const imageZ = Number.isSafeInteger(configuredImageZ) ? configuredImageZ : -1;
// stderr belongs to the pane, so the `resize generation=` / `frame generation=`
// lines an agent needs were only reachable by running a separate harness with the
// output redirected. Keep the last of them addressable over the socket instead.
const engineLog = [];
// The diagnostic lines used to be gated on TWEB_DEBUG, which meant `engine-log`
// was empty exactly when someone was debugging a pane they had not launched with
// it. Now that engine stderr goes to a file rather than over the page, they can
// always be recorded; TWEB_DEBUG only decides whether stderr is inherited.
const debugLogging = true;

// A `live` setting is read where it is used, so re-reading the file is all a change needs; this
// only reports it, and the warnings that would otherwise be invisible.
settings.watch((changed, resolved) => {
  console.error(`tweb: settings changed: ${changed.join(", ")}`);
  for (const warning of resolved.warnings) console.error(`tweb: config.toml: ${warning}`);
  // Pin lists are live. Refresh every pane's engine badge and its link-routing table within the
  // same settings tick; no navigation should be needed to see the new pin.
  if (changed.some((key) => /^engine\.(?:chrome|webkit|electron)_sites$/.test(key))) {
    forEachPane(() => sendTabState());
  }
  // Live: every frame of every tab gets the new keymap, so a remap works without a reload.
  if (changed.includes("keys.map")) {
    const { pairs, warnings } = parseKeymap(settings.get("keys.map"));
    for (const warning of warnings) console.error(`tweb: config.toml: ${warning}`);
    forEachPane(() => {
      for (const tab of currentWindows().tabs || []) sendToTabFrames(tab, "tweb-keymap", pairs);
    });
  }
});
for (const warning of parseKeymap(settings.get("keys.map")).warnings) console.error(`tweb: config.toml: ${warning}`);
for (const warning of settings.snapshot().warnings) console.error(`tweb: config.toml: ${warning}`);

// --- frame latency probe -------------------------------------------------------------
//
// Off unless TWEB_FRAME_PROBE is set, and deliberately so: this samples `hrtime` several
// times per paint, and the thing being measured is single-digit milliseconds. A probe that
// is always on shows up in its own numbers.
//
// What it answers is the one question the code cannot answer by being read: between the
// compositor producing a frame and the bytes reaching the terminal, how much is pipeline
// COST (readback, encode, hand-off, escape-sequence write) and how much is a deliberate
// WAIT (the frame-rate pacer holding a frame until the interval expires)? The first is what
// a GPU-surface fast path (DESIGN 7.2) would remove. The second it would not touch — no
// amount of Zig makes a 250ms idle interval shorter.
//
// Stages, in the order a whole frame passes through them:
//   pace     queueFrame -> flushPendingFrame     the pacer's deliberate wait
//   bitmap   image.toBitmap() / toPNG()          GPU -> CPU readback and encode
//   transfer transferFrame -> queueGfxFrame      header build, hand-off to the worker
// A patch reports `patch` for its crop+encode instead of `bitmap`, and no `pace` — patches
// deliberately bypass the pacer.
const frameProbeEnabled = Boolean(process.env.TWEB_FRAME_PROBE);
// Per-key steps for bench/feel.py; see input-trace.cjs.
const inputTrace = createInputTrace();
const frameProbeSamples = [];
const frameProbeMark = () => (frameProbeEnabled ? process.hrtime.bigint() : 0n);
// Nanoseconds to milliseconds. A number, not a bigint: these are summarised, not accumulated.
const frameProbeMs = (from, to) => Number(to - from) / 1e6;

function frameProbeRecord(kind, stages, bytes) {
  if (!frameProbeEnabled) return;
  frameProbeSamples.push({ kind, ...stages, bytes });
  // Bounded: the probe runs as long as the pane does, and a session left open overnight must
  // not turn a diagnostic into the reason the engine ran out of memory.
  if (frameProbeSamples.length > 600) frameProbeSamples.shift();
}

// Percentiles rather than a mean. A mean hides exactly the case that matters — the occasional
// whole frame behind a run of cheap patches — and latency is felt at the peak, not at the
// average. Same reasoning frame-rate-policy.cjs records for the playback budget.
function frameProbeSummary() {
  if (!frameProbeEnabled || frameProbeSamples.length === 0) return null;
  const sortedValues = (rows, key) => rows
    .map((row) => row[key])
    .filter((value) => typeof value === "number")
    .sort((a, b) => a - b);
  const at = (sorted, q) => (sorted.length === 0
    ? null
    : Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))].toFixed(2)));
  const summarise = (rows) => {
    if (rows.length === 0) return null;
    const out = { n: rows.length };
    for (const key of ["pace", "bitmap", "patch", "transfer", "total"]) {
      const sorted = sortedValues(rows, key);
      if (sorted.length === 0) continue;
      out[key] = { p50: at(sorted, 0.5), p95: at(sorted, 0.95), max: at(sorted, 1) };
    }
    const bytes = sortedValues(rows, "bytes");
    if (bytes.length > 0) out.bytes = { p50: at(bytes, 0.5), max: at(bytes, 1) };
    return out;
  };
  return {
    whole: summarise(frameProbeSamples.filter((row) => row.kind === "whole")),
    patch: summarise(frameProbeSamples.filter((row) => row.kind === "patch")),
  };
}
// Whoever reads the engine's stderr can go away first: a `TWEB_DEBUG` pane's terminal closes, or a
// harness that piped it exits and leaves the engine orphaned. The next write then fails with EPIPE,
// and a stream with no "error" listener turns that into an uncaught exception, which Electron shows
// as a modal dialog over a pane nobody is watching. Losing diagnostics is the right outcome, so the
// error is dropped; `engineLog` below still keeps every line for `engine-log`.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", () => {});
}
const writeError = console.error.bind(console);
// Identical lines in a row are written once and then counted (log-collapse.cjs): a loop that logs
// on every turn filled engine-hosted.log to 12.7GB before anyone saw it. `engineLog` gets the same
// collapsed stream, so `engine-log` shows the count rather than 400 copies of one line.
const logCollapser = createLogCollapser({
  write: (line) => {
    engineLog.push({ at: Date.now(), line });
    if (engineLog.length > 400) engineLog.shift();
    writeError(line);
  },
});
console.error = (...args) => logCollapser.log(formatLogLine(...args));
// A run still being counted when the process ends is written, so its last count is not lost.
process.on("exit", () => logCollapser.flush());

// An exception nothing caught in this process is logged, not shown. Electron's default shows a modal
// "Uncaught Exception" dialog per throw. A hosted engine serves every pane of every tmux window, and
// a throw on an input path repeats on every mouse report: measured, a pane whose active tab had been
// destroyed raised a dialog for each pointer move, over whatever the person was doing in any app.
// Logged with the pane it happened in and counted in `tweb diag` (`engine.uncaught`), so a new one
// is still found — and the engine keeps serving the other panes.
let uncaughtErrors = 0;
let lastUncaught = null;
// Per kind of failure: its message and the first frame of its stack. One bug thrown on every mouse
// report is one entry with a count, not a page of the same line.
const uncaughtByKind = new Map();

function uncaughtKind(error) {
  const frame = String(error?.stack || "").split("\n").find((line) => line.trim().startsWith("at ")) || "";
  return `${String(error?.message || error)}|${frame.trim()}`;
}

function noteUncaught(kind, error) {
  uncaughtErrors += 1;
  let record = null;
  try { record = paneScope.getStore() || null; } catch (_) { /* scope not set up yet */ }
  const pane = record?.paneId || null;
  const message = String(error?.message || error);
  lastUncaught = { at: Date.now(), kind, pane, message };
  console.error(`tweb: uncaught ${kind}${pane ? ` in ${pane}` : ""}: ${error?.stack || error}`);
  const key = uncaughtKind(error);
  const entry = uncaughtByKind.get(key) || { key, kind, message, count: 0, firstAt: Date.now(), sentAt: 0 };
  entry.count += 1;
  entry.at = Date.now();
  uncaughtByKind.set(key, entry);
  // Shown, briefly and without taking anything away: the dialog this replaced was at least seen.
  // Never allowed to throw from here — a throw in this handler has nothing left to catch it.
  try { announceUncaught(entry, record); } catch (_) { /* nothing to report it with */ }
}

/// What `tweb status` says about failures: how many, the last one on one line, the commonest kinds.
function engineErrorSummary() {
  const kinds = [...uncaughtByKind.values()].sort((a, b) => b.count - a.count).slice(0, 5)
    .map(({ kind, message, count, at }) => ({ kind, message, count, at }));
  const last = lastUncaught
    ? `${lastUncaught.kind}${lastUncaught.pane ? ` in ${lastUncaught.pane}` : ""}: ${lastUncaught.message}`
    : null;
  return { count: uncaughtErrors, last, kinds };
}

// A kind seen for the first time is shown in the pane it happened in (every pane when no pane was
// in scope); a repeat only updates the count of a badge already up, at most once a second, so one
// bug firing on every pointer move is one badge and a number, not a flicker.
const UNCAUGHT_REPEAT_MS = 1000;
function announceUncaught(entry, record) {
  const now = Date.now();
  if (entry.count > 1 && now - entry.sentAt < UNCAUGHT_REPEAT_MS) return;
  entry.sentAt = now;
  const payload = { key: entry.key, message: entry.message, count: entry.count, first: entry.count === 1, total: uncaughtErrors };
  const tell = () => {
    const tab = currentWindows().win;
    if (tab && !tab.isDestroyed()) sendToMainTabFrame(tab, "tweb-engine-error", payload);
  };
  if (record) withPaneScope(record, tell);
  else forEachPane(tell);
}
process.on("uncaughtException", (error) => noteUncaught("exception", error));
process.on("unhandledRejection", (reason) => noteUncaught("rejection", reason));

const configuredImageId = Number.parseInt(process.env.TWEB_IMAGE_ID || "", 10);
const configuredPaneImageId = Number.isSafeInteger(configuredImageId) && configuredImageId > 0
  ? configuredImageId
  : 1;

// --- per-pane runtime registry ---
//
// One Electron per pane meant every piece of pane state was a module-level variable and "which
// pane is this for" never had to be asked. The registry names that state and keys it by pane
// identity, so one runtime can hold several.
//
// The default path registers exactly one pane and runs through the registry and the writer like
// any other, rather than keeping a second code path beside them. That is deliberate: a seam only
// used by a flag is a seam nothing proves, and this one carries every frame the shipping build
// draws.
const paneRegistry = new PaneRegistry();

// Which pane the code currently running belongs to.
//
// A host serving N panes has to answer that at roughly 240 call sites, and threading a parameter
// through all of them is not the shape of the problem: the frame-rate policy defers with
// `setTimeout(settleFrameRate, 700)` and settles with no tab in hand, the agent surface path
// resumes after an `await`, and `setWindowOpenHandler` opens a tab from a `setImmediate`. None of
// those callbacks has a pane argument to receive.
//
// So the pane travels with the execution instead. Verified under Electron 43 rather than assumed:
// a `paint` handler registered outside any store reads `undefined` (native emit captures nothing at
// registration, which is why every entry point below binds explicitly), a store established inside
// the handler survives both a `setTimeout` and an `await` continuation, and a timer bound to a
// second pane reads that second pane — not the first.
//
// `run` and never `enterWith`: the latter leaks into the rest of the tick, which for an event
// dispatch means into whatever the emitter does next.
const paneScope = new AsyncLocalStorage();

/**
 * Runs `fn` as work belonging to `record`.
 *
 * `record` may be resolved lazily by passing a function, because a tab's pane is not always known
 * when a handler is registered — `configureTab` runs before `adoptTab` records the mapping.
 */
function withPaneScope(record, fn) {
  const resolved = typeof record === "function" ? record() : record;
  if (!resolved) return fn();
  return paneScope.run(resolved, fn);
}

/**
 * Runs `fn` once per hosted pane, each time in that pane's scope.
 *
 * For the process-wide work that is really per-pane work N times: the hidden-window watchdog
 * reconciles every window every second, and the quit path tears down every pane. Both used to run
 * once against whichever pane was first, which for the watchdog meant reconciling pane 2..N's tabs
 * against pane 1's visibility and frame rate — 84 fallback resolutions in a 15s three-pane run.
 */
function forEachPane(fn) {
  if (!hostedRuntime) return void fn(solePane);
  const records = paneRegistry.list();
  if (records.length === 0) return void withPaneScope(solePane, () => fn(solePane));
  for (const record of records) withPaneScope(record, () => fn(record));
}

/** Wraps a handler so every call runs in its pane's scope. Registration order does not matter. */
function bindPane(resolve, handler) {
  return function boundToPane(...handlerArgs) {
    return withPaneScope(() => resolve(...handlerArgs), () => handler.apply(this, handlerArgs));
  };
}

// A pane the ambient scope could not name, in a host that serves more than one. Every such
// resolution silently falls back to the first pane, which is the bug this whole change removes —
// so it is counted and reported by `diag` rather than left to be discovered as one pane's input
// occasionally landing in another. An entry point nobody bound shows up here.
let unscopedPaneResolutions = 0;
const loggedUnscopedSites = new Set();
// The tmux server this process sits on. It is the SERVER, not a pane — an engine and the daemon
// that started it are on the same server, so this is one of the few things a hosted engine can
// still read from its own environment. Which pane, and whether that pane is in tmux at all, comes
// from each ATTACH; see `paneIsInTmux`.
const tmuxServerIdentity = serverIdentityFrom(process.env.TMUX);
// The generation is assigned by the supervisor once one exists. Until then a pane is generation
// 0 — a real value, not a placeholder, because this process *is* the only registration of this
// pane and nothing can supersede it from outside.
const SOLE_PANE_GENERATION = 0;
// A hosted engine has no pane of its own, and the identity it *would* derive one from is the
// supervisor's — measured as an agent socket claimed inside an unrelated pane's namespace. So
// this identity is only ever the per-pane runtime's. A host registers each pane from its ATTACH.
const solePaneId = ownTmuxPane || `pid-${process.pid}`;
const solePane = createPaneRecord({
  tmuxServer: tmuxServerIdentity,
  paneId: solePaneId,
  generation: SOLE_PANE_GENERATION,
  imageId: configuredPaneImageId,
});
// A host registers nothing of its own: its panes arrive by ATTACH, each with the identity and
// image id its frontend allocated. Registering this process's derived identity first would make
// the first real attach look like a supersession of a pane that never existed — and would put a
// record in the registry that nothing is drawing for.
// `tweb open` with no url asks the pane to restore its tmux window's tabs. A host learns that per
// pane from each ATTACH (`restoreSession`); a per-pane engine is told once, through the environment.
// Reading it was lost when the session state moved onto pane records (#54), so every engine started
// without the supervisor — every `--engine chrome` pane, and Electron with the daemon off — opened
// about:blank instead of restoring. Measured on an `--engine chrome` pane: `tab opened 1
// about:blank` logged ahead of the session slot it should have restored from.
if (!hostedRuntime) solePane.session.restore = process.env.TWEB_RESTORE_SESSION === "1";
if (!hostedRuntime) paneRegistry.attach(solePane);
// The sole pane's window context is registered under its key, so `windowsFor` returns the very
// object the single-pane path has always used instead of creating a second one beside it.
paneWindows.set(solePane.key, soleWindows);

// There is deliberately no module-level image id. One process serving N panes has one pid and N
// image ids, so a constant here would put every pane's frame under the same id — and the Kitty id
// namespace is terminal-wide, so that is a collision not only between our own panes but with every
// per-pane engine drawing beside us. Every id comes from a frame context's `imageIds`, which comes
// from that pane's record. See `paneImageIds`.

// The frame pipeline's state for this pane. The shipping path has exactly one, and runs through
// it like any other — a seam only a flag exercises is a seam nothing proves, and this one carries
// every frame the default build draws.
const frameContexts = new Map();
const soleFrames = createFrameContext(solePane);
frameContexts.set(solePane.key, soleFrames);

/**
 * The frame context a worker completion belongs to.
 *
 * Keyed rather than assumed. A completion applied to the wrong pane frees that pane's base image
 * and dispatches its queue against another pane's generation, which shows up as one pane's frame
 * appearing in another pane's rectangle rather than as an error.
 */
function frameContextFor(paneKey) {
  if (!paneKey) return null;
  return frameContexts.get(paneKey) || null;
}

// Every byte bound for this pane's terminal goes through one writer: graphics, the caret
// sequences that park on the web caret, and the image delete on exit. Two writers to one pane tore
// roughly one frame in 750 under realistic contention — realistic meaning a caret sequence after
// every frame, which is exactly what this file does — and moving into one process does not repair
// that, it only changes which two writers are racing.
//
// The sink is synchronous because `process.on("exit")` writes the delete that removes this pane's
// image, and an exit handler cannot await. Stdout is inherited from the frontend that owns the
// pty; a host that opens a pane tty by name instead must pass O_NOCTTY, or the first pane's
// hangup takes down the runtime serving all the others.
// The ONE place anything is written to the supervisor's control channel.
//
// A hosted engine's stdout is a protocol stream, not a terminal, and it is shared by every pane
// the engine serves. So it is funnelled through a single synchronous write: two writers on it
// would interleave two panes' lines, and an interleaved line is not a corrupt frame for one pane,
// it is an unparseable line for both.
//
// Synchronous for the same reason `fdSink` is: the exit path writes each pane's image delete and
// an exit handler cannot await.
function writeProtocolLine(line) {
  if (!hostedRuntime) return;
  try {
    // Whole, never part: `writeSync` returns short on a full non-blocking pipe, and the rest of
    // the line was silently lost — see `writeFully`.
    writeFully(writeSync, 1, line);
  } catch (error) {
    // stdout closing means the supervisor is gone. The orphan watchdog is what reaps this
    // process; complaining once per frame here would fill the log while it does.
    if (debugLogging && !protocolChannelBroken) {
      protocolChannelBroken = true;
      console.error(`tweb: control channel write failed: ${error.message}`);
    }
  }
}
let protocolChannelBroken = false;

const paneWriters = new Map();
// A hosted pane's automation endpoint, one per pane rather than one per process.
const paneAgentServers = new Map();
// Whether Electron is far enough along to make a window. An ATTACH that arrived before
// `app.whenReady()` would fail inside BrowserWindow rather than anywhere legible.
let hostReady = false;

/**
 * The descriptor a pane's bytes go to, or null when it has no terminal yet.
 *
 * Falling back to stdout is right for a per-pane engine, whose stdout IS its pane's terminal.
 * It is never right for a hosted one, whose stdout is the supervisor's control pipe: bytes
 * written there are not a frame but a corrupted protocol stream, and the pane they were meant
 * for stays blank. So a hosted pane with no tty of its own writes nowhere rather than somewhere
 * wrong — measured, this is what stops even the exit-path image delete from reaching the pipe.
 */
/**
 * The file descriptor this pane's bytes go to, or null when they travel over the host channel.
 *
 * A HOSTED pane always answers null, whatever `record.tty` says. That field carries the pane's tty
 * PATH — `/dev/ttys013` — and it is diagnostics only: the protocol says so, and the reason is the
 * one `hostedFrameSink` records below. An engine that wrote there would be a second writing
 * *process* on that pty, racing the frontend's own caret, alternate-screen and keyboard writes,
 * and `createPaneWriter` serialises within one process only.
 *
 * It used to be returned as if it were a descriptor, and `writeSync` rejected it every time:
 * `The "fd" argument must be of type number. Received type string ('/dev/ttys013')`. Every frame
 * for every hosted pane failed, the engine exited, and the pane fell back to spawning its own —
 * so the daemon path cost a full engine startup and then did what it had always done. It survived
 * because no harness sent a tty: they all pass `None`, which took the null branch, and only the
 * real frontend fills the field in.
 */
function paneOutputFd(record) {
  if (hostedRuntime) return null;
  return typeof record.tty === "number" ? record.tty : 1;
}

// One addressed line on the supervisor's stdout, carrying a pane's bytes to the frontend that
// owns its pty.
//
// The frontend does the writing, and that is the load-bearing part rather than an implementation
// detail: an engine that opened the pane's tty itself would be a second writer PROCESS on it,
// racing the frontend's own caret, alternate-screen and keyboard writes — and `createPaneWriter`
// serialises within one process only, so there would be nothing to serialise them.
//
// Hex rather than raw bytes because this channel is line-delimited and a frame is arbitrary
// binary. It costs a doubling of a payload that is measured at ~110 bytes a frame on the file
// transport, where the pixels travel as a pathname.
function hostedFrameSink(record) {
  return channelSink((bytes) => {
    writeProtocolLine(formatOutbound("FRAME", record.paneId, bytes.toString("hex")));
  });
}

function writerFor(record) {
  let writer = paneWriters.get(record.key);
  if (!writer) {
    const fd = paneOutputFd(record);
    // A hosted pane with no tty of its own goes out over the control channel. A hosted pane with
    // nowhere at all to write — neither tty nor host channel — writes nowhere rather than to fd 1,
    // which under hosting is the control pipe: bytes there are a corrupted protocol stream, not a
    // frame, and the pane they were meant for stays blank.
    let sink;
    if (fd !== null) sink = fdSink(fd);
    else if (hostedRuntime) sink = hostedFrameSink(record);
    else sink = () => {};
    writer = createPaneWriter({
      sink,
      onError: (error) => {
        if (debugLogging) console.error(`tweb: pane write failed ${record.paneId}: ${error.message}`);
      },
    });
    paneWriters.set(record.key, writer);
  }
  return writer;
}

// The shipping path has exactly one pane, so this is the writer everything in this file uses.
// A host resolves the record first and calls `writerFor` with it.
// The pane every un-parameterised write goes to.
//
// A per-pane engine has exactly one and it is `currentPane()`. A host has exactly one *attached*, and
// it is that pane's writer these bytes belong on — writing them to `currentPane()` instead would
// address them `@pid-<pid>`, a pane name the supervisor has never heard of, and the frontend
// would drop every one. Measured: the harness saw `@pid-53793 FRAME ...` instead of `@%3 FRAME`.
//
// A second attached pane is refused (see `handleAttach`), which is what keeps this answer
// unambiguous. It is the piece that has to become a parameter before a host serves two.
function currentPane() {
  if (!hostedRuntime) return solePane;
  const scoped = paneScope.getStore();
  if (scoped) return scoped;
  // Falling back to the first pane is right for exactly one pane and wrong for two, so say so.
  if (paneRegistry.size > 1) {
    unscopedPaneResolutions += 1;
    if (debugLogging) {
      const stack = new Error("unscoped").stack.split("\n").slice(1, 5).join("\n");
      if (!loggedUnscopedSites.has(stack)) {
        loggedUnscopedSites.add(stack);
        console.error(`tweb: pane resolved with no scope\n${stack}`);
      }
    }
  }
  return paneRegistry.list()[0] || solePane;
}

// The frame context those bytes belong to, by the same rule and for the same reason. The two are
// resolved together so a write and the generation it was rendered for can never disagree about
// which pane they are for.
function currentFrames() {
  return frameContexts.get(currentPane().key) || soleFrames;
}

function paneWrite(text) {
  writerFor(currentPane()).write(text);
}

const frameTransport = process.env.TWEB_FRAME_TRANSPORT === "direct" ? "direct" : "file";
// Why, as the frontend decided it (crates/tweb-pane/src/remote_terminal.rs). The frontend is the
// process standing in the pane, so it is the one that can tell an SSH session from a local one;
// this engine only carries the answer to `tweb diag`.
const frameTransportReason = process.env.TWEB_FRAME_TRANSPORT_REASON
  || (process.env.TWEB_FRAME_TRANSPORT ? "TWEB_FRAME_TRANSPORT" : "default");
// The terminal is on another machine: whole frames are paced by the bytes they put on the link.
const remoteTerminal = process.env.TWEB_REMOTE_TERMINAL === "1";
// A remote pane's whole frame is a PNG, and `toPNG()` is synchronous on this thread: 400ms p50 at
// 2560x1312 on a loaded warren workspace, which held the pane near 2.5fps and froze input for as
// long (frame probe `bitmap`). So the worker encodes it (png-encode.cjs) from the `toBitmap()`
// copy instead. `TWEB_WORKER_PNG=0` puts the encode back here.
const workerPngFrames = remoteTerminal && process.env.TWEB_WORKER_PNG !== "0";
// And above this many pixels it encodes the frame at half size: the terminal scales it into the
// same cells (`c=`/`r=`), the bytes on the link drop by about half and the encode by three
// quarters, and the text is a little softer. `TWEB_REMOTE_SCALE=full` keeps every frame whole.
const REMOTE_HALVE_PIXELS = 1_500_000;
const remoteHalving = process.env.TWEB_REMOTE_SCALE !== "full";
function halvesRemoteFrame(size) {
  return workerPngFrames && remoteHalving && size.width * size.height >= REMOTE_HALVE_PIXELS;
}

// Where a pane's whole frames are staged for the terminal to read.
//
// Keyed on the pane's image id, not only on the pid. The pid alone is one path for every pane a
// host serves, so N panes would overwrite each other's pixels in one file while each told the
// terminal to read it — the same defect class as a shared image id, arrived at through the
// filesystem. The image id is unique per pane by construction, and the pid stays in the name
// because that is what `abandonedFrameFiles` collects a dead engine's leftovers by.
//
// Raw frames go to their own path so a stale PNG can never be read as pixels, or the other
// way round — the terminal is told the format out of band, not by extension. Unlike a PNG,
// a raw file carries no dimensions of its own: the `s=`/`v=` in the escape sequence supply
// them. A resize can therefore shear one frame, if the terminal reads the file after the
// next frame has already overwritten it at a new size. The window is a single frame and the
// one after it corrects the pane, so this is left alone.
function frameFilePathFor(frames, format) {
  const extension = format === "raw" ? "rgba" : "png";
  return path.join(app.getPath("userData"),
    `tweb-frame-${process.pid}-${frames.imageIds.base}.${extension}`);
}

// Whole frames can travel as raw pixels rather than PNG. The encode is what the main thread
// was paying for — 28ms on an ordinary page, 101ms on a photo, against ~2ms to hand the
// bitmap to the worker — and `f=32` costs the terminal nothing to decode.
//
// It needs the file medium: 20MB does not go through an escape sequence, and the direct
// transport is the fallback for when a frame file cannot be written. So raw is off whenever
// frames are not going through files, and it switches itself off if writing raw keeps
// failing — see `noteRawFrameFailure`.
let rawFramesEnabled = frameTransport === "file"
  && process.env.TWEB_RAW_FRAMES !== "0";
// Shared on purpose: it dedupes ONE log line per frame generation. N panes bump each other's value,
// so a host logs that line less often than it could — the cost of getting this wrong is log noise.
let loggedFrameGeneration = -1;
// Whole frames the worker deflated, against `whole` for the total. The ratio is the only outside
// view of the sampling decision in `gfx-worker.cjs`: 0 on a text-heavy page means compression
// silently stopped engaging, which shows up as dropped frames long before anything says why.
//
// Per pane, on the frame context, because a host serves N and the ratio is only meaningful against
// THAT pane's `whole`. As a module-level counter it summed every pane's compressions and reported
// the sum to each of them: two panes with wildly different content both read 473, which reads as
// a working ratio for the idle pane and hides the sampling decision for the playing one.
// The terminal this pane is actually drawn on, by name.
//
// Inside tmux, `TERM` and `TERM_PROGRAM` in this process are tmux's own — the outer terminal is
// simply not in the environment. `#{client_termname}` is the attached client's real TERM, and it
// is live rather than whatever the server inherited when it started.
function attachedTerminalName() {
  try {
    return execFileSync("tmux", ["display-message", "-p", "#{client_termname}"], {
      encoding: "utf8", timeout: 1000,
    }).trim();
  } catch (error) {
    // Not in tmux, or no client attached. The environment is then honest about the terminal.
    if (debugLogging) console.error(`tweb: client termname lookup failed: ${error.message}`);
    return "";
  }
}

// Decided once, here, rather than in the worker: the worker has no tmux and no terminal of its
// own, and this is the process that knows which one the frames are going to.
const clientTermname = attachedTerminalName();

// The attached client's version, which the name above does not carry: tmux keeps the terminal's
// own XTVERSION answer ("ghostty 1.4.0") as `#{client_termtype}`. Empty outside tmux, where
// `TERM_PROGRAM_VERSION` is the terminal's own and is read instead.
//
// Only asked when this process is in tmux. Outside it, `tmux display-message` still answers — for
// whatever client of the DEFAULT server was active last, which is some other terminal entirely:
// measured, a pane on a bare Ghostty 1.3.1 read "ghostty 1.4.0" from the user's own tmux client,
// and was sent relative patches it silently dropped.
function attachedTerminalType() {
  if (!process.env.TMUX) return "";
  try {
    return execFileSync("tmux", ["display-message", "-p", "#{client_termtype}"], {
      encoding: "utf8", timeout: 1000,
    }).trim();
  } catch (error) {
    if (debugLogging) console.error(`tweb: client termtype lookup failed: ${error.message}`);
    return "";
  }
}

// Decided once with the other terminal facts. A terminal that cannot place a relative patch drops
// it silently under `q=2`, so this only turns on for one known to — see relative-placement.cjs.
const relativePatches = relativePatchesDecision({
  clientTermtype: attachedTerminalType(),
  termProgram: process.env.TERM_PROGRAM,
  termProgramVersion: process.env.TERM_PROGRAM_VERSION,
  override: process.env.TWEB_RELATIVE_PATCHES,
});
console.error(`tweb: patch placement ${relativePatches.allowed ? "relative" : "absolute"} (${relativePatches.reason})`);

// Whether this terminal draws the page through Unicode placeholders — see placeholder-cells.cjs.
// The terminal half is decided here, once, from the same client facts as relative patches; the
// tmux half is per pane (`usesPlaceholders`), because a hosted engine can serve a pane outside tmux
// beside ones inside it. `inTmux: true` here only means "if the pane is in tmux".
const placeholders = placeholdersDecision({
  inTmux: true,
  clientTermtype: attachedTerminalType(),
  override: process.env.TWEB_PLACEHOLDERS,
});
console.error(`tweb: page cells ${placeholders.allowed ? "placeholders" : "overlay"} (${placeholders.reason})`);

function usesPlaceholders(record = currentPane()) {
  if (!placeholders.allowed || !paneIsInTmux(record)) return false;
  // A pane taller than the diacritic table can name has no way to address its lower rows (a
  // portrait monitor at a small font gets there). It keeps the overlay rather than losing them.
  const frames = frameContexts.get(record.key);
  return !frames || frames.cells.rows <= PLACEHOLDER_MAX_ROWS;
}

// The page's cells for whichever base is on screen, as plain pane text. Not passthrough: these are
// grid cells tmux stores, which is the point. Pane-relative coordinates, so no origin is needed.
function basePlaceholderCells(frames, id = frames.shownBase) {
  return placeholderBlock(id, { rows: frames.cells.rows, cols: frames.cells.cols });
}

const deflateFrames = deflateFramesAllowed({
  clientTermname,
  term: process.env.TERM,
  termProgram: process.env.TERM_PROGRAM,
  override: process.env.TWEB_DEFLATE_FRAMES,
});

// The shared-memory frame addon (`crates/tweb-frame-native`), unpacked beside this file by the
// binary. The main thread loads it too — not to write frames, which the worker does, but to unlink
// a dead engine's objects at startup, which only native code can do.
const shmAddonPath = process.env.TWEB_SHM_ADDON || path.join(__dirname, "native", "tweb-frame.node");
let shmAddon = null;
let shmAddonError = null;
if (existsSync(shmAddonPath)) {
  try {
    shmAddon = require(shmAddonPath);
  } catch (error) {
    shmAddonError = error.message;
    console.error(`tweb: shm frame addon failed to load: ${error.message}`);
  }
}
const shmDecision = shmFramesDecision({
  addonLoaded: Boolean(shmAddon),
  clientTermname,
  term: process.env.TERM,
  termProgram: process.env.TERM_PROGRAM,
  remote: Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY),
  override: process.env.TWEB_SHM_FRAMES,
});
// Raw only: `t=s` carries `f=32` pixels, and the PNG path has no use for it. Turned off for the
// rest of the session after repeated write failures — see `noteShmFrameResult`.
let shmFramesEnabled = rawFramesEnabled && shmDecision.allowed;
console.error(`tweb: whole-frame medium ${shmFramesEnabled ? "shm" : frameTransport} (${shmDecision.reason})`);

const gfxWorker = new Worker(path.join(__dirname, "gfx-worker.cjs"), {
  workerData: { deflateFrames, shmAddon: shmFramesEnabled ? shmAddonPath : null },
});
gfxWorker.unref();

const ESC = "\x1b";
const CSI = (s) => `${ESC}[${s}`;

// --- tmux passthrough (the cliweb escapeCodes.ts approach) ---


// Where this pane sits on screen, resolved from the engine's OWN tmux pane.
//
// Right for a per-pane engine and wrong for every pane a host serves: a hosted engine's
// `TMUX_PANE` is the DAEMON's, so this would anchor every pane at the daemon pane's origin —
// each one drawing over whatever is actually there. A hosted pane's origin arrives in its ATTACH
// and in the RESIZE lines after it, which is the only place that knows it.
function getTmuxPaneOrigin() {
  if (!ownTmuxPane) return;
  const configured = String(process.env.TWEB_PANE_ORIGIN || "").split(/[ ,]+/).map(Number);
  if (configured.length === 2 && configured.every(Number.isFinite)) {
    currentFrames().origin = { left: configured[0], top: configured[1] };
    return;
  }
  try {
    const out = execFileSync(
      "tmux",
      ["display-message", "-p", "-t", ownTmuxPane, "#{pane_left}\t#{pane_top}"],
      { encoding: "utf8", timeout: 1000 }
    ).trim();
    const parts = out.split("\t").map(Number);
    if (parts.length >= 2) {
      currentFrames().origin = { left: parts[0], top: parts[1] };
    }
  } catch (e) {}
}

// A laptop tmux between this engine's tmux and the terminal, as `warren ssh` describes it in
// `~/.warren/outer-tmux` (outer-tmux.cjs). The frontend hands the path over (it is the process that
// can read the pane's own environment); unset, there is no file to watch and nothing below changes.
const outerTmux = createOuterTmuxSource({ path: outerTmuxPath() });

// The laptop tmux pane, or null when there is none (no file, a stale one, or nesting off).
function outerTmuxState() {
  return outerTmux.current();
}

// cliweb wrapTmuxPassthrough (outer-tmux.cjs) escapes each ESC by doubling it.
//
// cliweb anchorTmuxGraphics: move the cursor to the pane origin, emit the graphics, restore it —
// wrapped once for every tmux between here and the terminal, and anchored on the terminal's screen
// rather than the pane's tmux client when a laptop tmux holds that client. `terminalSequence` is
// the one place that rule lives.
function anchorTmuxGraphics(sequence, record = currentPane()) {
  return terminalSequence(sequence, {
    innerTmux: paneIsInTmux(record),
    origin: currentFrames().origin,
    outer: outerTmuxState(),
  });
}

// A sequence that positions nothing (a delete, an OSC), for the path to the terminal: wrapped as
// many times as there are tmuxes in the way, never anchored.
function unanchoredPassthrough(sequence, innerTmux) {
  return terminalSequence(sequence, { innerTmux, outer: outerTmuxState(), anchor: false });
}

// Where the pane's top-left cell is on the terminal's screen. Only differs from `frames.origin`
// under a laptop tmux; without one it IS `frames.origin`, so an absolute patch walk is unchanged.
function terminalOrigin(frames = currentFrames()) {
  const outer = outerTmuxState();
  if (!outer) return frames.origin;
  return screenOrigin({ innerTmux: paneIsInTmux(frames.record), origin: frames.origin, outer });
}

// Whether a pane's bytes have to travel through tmux's passthrough wrapper.
//
// Asked of the PANE, not of the process. A per-pane engine's `$TMUX` describes the only pane it
// serves, so reading the environment was right — but a hosted engine's describes the daemon, and
// one answer for N panes is wrong in both directions: a bare-terminal pane's frames would be
// wrapped in a passthrough its terminal prints literally, and a tmux pane's would go out unwrapped
// and unanchored, landing wherever the cursor happens to be. The record's `tmuxServer` comes from
// the pane's own ATTACH.
function paneIsInTmux(record = currentPane()) {
  return record.tmuxServer !== null && record.tmuxServer !== undefined;
}

function graphicsPassthrough(sequence, record = currentPane()) {
  if (!paneIsInTmux(record) && !outerTmuxState()) return sequence;
  return anchorTmuxGraphics(sequence, record);
}

/// The bytes for a run of complete graphics commands, in as many passthroughs as tmux needs.
///
/// One passthrough per run (see tmux-passthrough.cjs for why there can be several), each anchored
/// at the pane origin the way the single run used to be.
function graphicsPassthroughRuns(commands, record = currentPane()) {
  if (!paneIsInTmux(record) && !outerTmuxState()) return commands.join("");
  return passthroughRuns(commands).map((run) => anchorTmuxGraphics(run, record)).join("");
}

function rawKittyDelete(record = currentPane()) {
  // The base image plus every damage patch slot. A client that stopped showing this pane
  // keeps whatever was placed on it, so leaving the patches would strand them there.
  return paneImageIds(record).ownedIds.map((id) => `${ESC}_Ga=d,d=I,i=${id},q=2${ESC}\\`).join("");
}

function deleteImageFromClientTty(tty) {
  let fd;
  try {
    fd = openSync(tty, "w");
    // Straight to a client of this engine's tmux, so past it — but not past a laptop tmux that
    // client may be running in, which drops a raw APC. One wrap for that one, none otherwise.
    writeSync(fd, unanchoredPassthrough(rawKittyDelete(), false));
  } catch (error) {
    if (debugLogging) console.error(`tweb: client tty delete failed ${tty}: ${error.message}`);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch (e) {}
    }
  }
}

// The same delete, written through the pane's own output instead of to a client tty, so it is
// ordered behind every frame the pane has already written. The image data is gone afterwards, so
// the claim that the terminal holds it goes too: the reveal then sends a whole frame rather than
// a patch or a re-place over a base the terminal no longer has.
function deleteImageInBand(record = currentPane(), frames = currentFrames()) {
  const commands = paneImageIds(record).ownedIds.map((id) => `${ESC}_Ga=d,d=I,i=${id},q=2${ESC}\\`);
  try {
    writerFor(record).write(graphicsPassthroughRuns(commands, record));
  } catch (error) {
    if (debugLogging) console.error(`tweb: in-band image delete failed ${record.paneId}: ${error.message}`);
  }
  takeLivePatchIds(frames);
  frames.retireOnPlace = [];
  frames.patchPlaces.clear();
  frames.imageTransferred = false;
  frames.pendingImageDelete = false;
  forgetCells(frames);
}

const passthroughTable = "tweb-pass";
const passthroughMouseKeys = [
  "MouseDown1Pane", "MouseDown2Pane", "MouseDown3Pane",
  "MouseUp1Pane", "MouseUp2Pane", "MouseUp3Pane",
  "MouseDrag1Pane", "MouseDrag2Pane", "MouseDrag3Pane",
  "MouseDragEnd1Pane", "MouseDragEnd2Pane", "MouseDragEnd3Pane",
  "WheelUpPane", "WheelDownPane",
];

function tmuxRootBinding(key) {
  try {
    return execFileSync(
      "tmux",
      ["list-keys", "-T", "root", key],
      { encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] }
    );
  } catch (error) {
    return "";
  }
}

function ensureTmuxRootBinding(key, args, isManaged, replaceManaged = false) {
  const current = tmuxRootBinding(key);
  if (current && (!replaceManaged || !isManaged(current))) {
    if (!isManaged(current) && debugLogging) {
      console.error(`tweb: preserving custom root ${key} binding`);
    }
    return;
  }
  try {
    execFileSync("tmux", ["bind-key", "-T", "root", key, ...args], { timeout: 1000, stdio: "ignore" });
  } catch (error) {}
}

function configureTmuxRootBindings() {
  const privateKey = (key, digits, replaceManaged = false) => {
    const hex = digits.split("").map((digit) => digit.charCodeAt(0).toString(16));
    ensureTmuxRootBinding(
      key,
      ["send-keys", "-H", "1b", "5b", ...hex, "7e"],
      (binding) => binding.includes(`send-keys -H 1b 5b ${hex.join(" ")} 7e`),
      replaceManaged,
    );
  };

  // User110 is Ghostty's private sequence for Ctrl-;. TWeb's earlier binding also switched the
  // client table, but the engine is now the only side that switches tables and restores them.
  const toggle = tmuxRootBinding("User110");
  const legacyToggle = toggle.includes("@tweb_browser") && toggle.includes("35 30 30 31");
  if (legacyToggle) {
    try {
      execFileSync("tmux", ["unbind-key", "-T", "root", "User110"], { timeout: 1000, stdio: "ignore" });
    } catch (error) {}
  }
  privateKey("User110", "5001");
  privateKey("User111", "5009");
  privateKey("User113", "5002");
  privateKey("User114", "5003");
  privateKey("User115", "5004");
  privateKey("User116", "5007");
  // Shift-Enter is bound from every Ghostty pane, so the root binding cannot just forward the
  // private code: in Claude Code or a shell next to tweb it would arrive as noise. Only a tweb
  // pane gets the code; any other gets a real S-Enter, encoded by tmux for that pane's mode.
  ensureTmuxRootBinding(
    "User118",
    [
      "if-shell", "-F", "#{==:#{@tweb_browser},1}",
      "send-keys -H 1b 5b 35 30 30 38 7e", "send-keys S-Enter",
    ],
    (binding) => binding.includes("send-keys -H 1b 5b 35 30 30 38 7e"),
  );
  // Ctrl-; → 5001 (bypass toggle). Ctrl-/ → 5014 (vimium toggle).
  privateKey("C-\\;", "5001");
  privateKey("C-/", "5014");
  ensureTmuxRootBinding(
    "User112",
    ["detach-client"],
    (binding) => binding.includes("detach-client"),
  );
}

function ensureTmuxPassthroughTable() {
  if (!tmuxPaneId()) return;
  configureTmuxRootBindings();
  const zoomUserKeys = [
    [113, "User113", 5002],
    [114, "User114", 5003],
    [115, "User115", 5004],
    [116, "User116", 5007],
  ];
  const commands = [
    ...zoomUserKeys.map(([index, _key, code]) => ["set-option", "-s", `user-keys[${index}]`, `\x1b[${code}~`]),
    ["set-option", "-s", "user-keys[110]", "\x1b[5001~"],
    ["set-option", "-s", "user-keys[111]", "\x1b[5009~"],
    ["set-option", "-s", "user-keys[112]", "\x1b[5010~"],
    ["set-option", "-s", "user-keys[117]", "\x1b[5014~"],
    ["set-option", "-s", "user-keys[118]", "\x1b[5008~"],
    [
      "bind-key", "-T", passthroughTable, "User110",
      "send-keys", "-H", "1b", "5b", "35", "30", "30", "31", "7e",
      "\\;", "switch-client", "-T", passthroughTable,
    ],
    [
      "bind-key", "-T", passthroughTable, "C-\\;",
      "send-keys", "-H", "1b", "5b", "35", "30", "30", "31", "7e",
      "\\;", "switch-client", "-T", "root",
    ],
    [
      "bind-key", "-T", passthroughTable, "C-/",
      "send-keys", "-H", "1b", "5b", "35", "30", "31", "34", "7e",
      "\\;", "switch-client", "-T", passthroughTable,
    ],
  ];
  for (const [_index, key, code] of zoomUserKeys) {
    const codeHex = [...String(code)].map((digit) => digit.charCodeAt(0).toString(16));
    commands.push([
      "bind-key", "-T", passthroughTable, key,
      "send-keys", "-H", "1b", "5b", ...codeHex, "7e",
      "\\;", "switch-client", "-T", passthroughTable,
    ]);
  }
  commands.push(["bind-key", "-T", passthroughTable, "User112", "detach-client"]);
  for (const [key, ...digits] of [
    ["User100", "35", "30", "30", "35"],
    ["User101", "35", "30", "30", "36"],
    ["User111", "35", "30", "30", "39"],
    ["User117", "35", "30", "31", "34"],
    ["User118", "35", "30", "30", "38"],
  ]) {
    commands.push([
      "bind-key", "-T", passthroughTable, key,
      "send-keys", "-H", "1b", "5b", ...digits, "7e",
      "\\;", "switch-client", "-T", passthroughTable,
    ]);
  }
  // Every key goes to the pane — but only while the pane the client is in is the one that asked.
  // The focus hooks below normally switch the table back the instant focus leaves; this guard is
  // what holds if a hook was missed (another tmux config replaced them, a client attached while
  // the table was armed): the key is then delivered and the client returns to root at once.
  commands.push([
    "bind-key", "-T", passthroughTable, "Any",
    "if-shell", "-F", "#{||:#{==:#{@tweb_edit},1},#{==:#{@tweb_browser},1}}",
    `send-keys ; switch-client -T ${passthroughTable}`,
    "send-keys ; switch-client -T root",
  ]);
  // Edit mode is scoped to the focused pane. Leaving the pane — prefix-arrow, a mouse click, a
  // window or session switch — puts the client back on the root table before the next key; coming
  // back to a pane whose `@tweb_edit` is still 1 arms it again.
  commands.push(["set-hook", "-g", "pane-focus-out[71]",
    `if-shell -F "#{==:#{client_key_table},${passthroughTable}}" "switch-client -T root"`]);
  commands.push(["set-hook", "-g", "pane-focus-in[71]",
    `if-shell -F "#{==:#{@tweb_edit},1}" "switch-client -T ${passthroughTable}"`]);
  for (const key of passthroughMouseKeys) {
    commands.push(["bind-key", "-T", passthroughTable, key, "send-keys", "-M", "\\;", "switch-client", "-T", passthroughTable]);
  }

  for (const args of commands) {
    try {
      execFileSync("tmux", args, { timeout: 1000, stdio: "ignore" });
    } catch (error) {
      if (debugLogging) {
        console.error(`tweb: passthrough command failed: ${error.message}`);
      }
    }
  }
}

function listTmuxClientStates() {
  if (!tmuxPaneId()) return new Map();
  try {
    const output = execFileSync(
      "tmux",
      ["list-clients", "-F", "#{client_tty}\t#{client_session}\t#{window_id}\t#{pane_id}\t#{client_key_table}"],
      { encoding: "utf8", timeout: 1000 }
    );
    const states = new Map();
    for (const line of output.trim().split("\n")) {
      const [tty, session, windowId, paneId, keyTable] = line.split("\t");
      if (tty) states.set(tty, { session, windowId, paneId, keyTable: keyTable || "root" });
    }
    return states;
  } catch (error) {
    return new Map();
  }
}

// The tmux pane whose keys this engine owns right now: its own pane, or in a host the pane being
// served. A host's `ownTmuxPane` is null (its TMUX_PANE is the daemon's), and every passthrough
// path below used to return on that null — so in a hosted pane Ctrl-; flipped the engine's mode
// but never set `@tweb_edit` or moved the client to the passthrough table, and tmux kept Escape,
// the prefix and the rest for itself. Reported from a web terminal on the Chrome engine: Ctrl-;
// logged "bypass ON" and Escape still did not reach the page.
function tmuxPaneId() {
  if (ownTmuxPane) return ownTmuxPane;
  if (!hostedRuntime) return null;
  const paneId = String(currentPane()?.paneId || "");
  return /^%\d+$/.test(paneId) ? paneId : null;
}

function switchTmuxClientTable(tty, table) {
  try {
    execFileSync(
      "tmux",
      ["switch-client", "-c", tty, "-T", table],
      { timeout: 1000, stdio: "ignore" }
    );
    return true;
  } catch (error) {
    if (debugLogging) console.error(`tweb: client table switch failed ${tty}: ${error.message}`);
    return false;
  }
}

// The passthrough table is armed only while vimium is off. Bypass (Cmd) does not
// depend on the tmux table — the engine delivers it natively regardless of mode —
// and with vimium on the normal-mode keys have to work, so the table stays off.
// That is what makes "bypass on + vimium on" give both vimium and Cmd.
function reconcileTmuxPassthrough(states = listTmuxClientStates()) {
  const paneId = tmuxPaneId();
  if (!paneId) return;
  // A host serves several panes; the bindings are global and installed once, idempotently.
  if (hostedRuntime) ensureTmuxPassthroughTableOnce();
  const passthroughArmed = !inputState().vimium || inputState().bypass;
  setPaneEditOption(paneId, inputState().bypass);

  for (const [tty, entry] of [...passthroughClientTables]) {
    // Each pane restores only the clients it armed: in a host, another pane's reconcile must not
    // switch a client that is on that other pane now.
    if (entry.paneId !== paneId) continue;
    const originalTable = entry.table;
    const state = states.get(tty);
    if (!passthroughArmed || !state || state.paneId !== paneId) {
      // A client that moved to another pane armed by this engine is that pane's now.
      const movedToArmedPane = state && [...passthroughClientTables.values()]
        .some((other) => other !== entry && other.paneId === state.paneId);
      if (state && !movedToArmedPane) switchTmuxClientTable(tty, originalTable);
      passthroughClientTables.delete(tty);
      if (debugLogging) {
        console.error(`tweb: passthrough client restore ${tty} ${state?.paneId || "detached"} -> ${originalTable}`);
      }
    }
  }

  if (!passthroughArmed) return;
  for (const [tty, state] of states) {
    if (state.paneId !== paneId || passthroughClientTables.get(tty)?.paneId === paneId) continue;
    const originalTable = state.keyTable === passthroughTable ? "root" : state.keyTable;
    if (switchTmuxClientTable(tty, passthroughTable)) {
      passthroughClientTables.set(tty, { paneId, table: originalTable || "root" });
      if (debugLogging) {
        console.error(`tweb: passthrough client arm ${tty} ${state.paneId} from ${originalTable || "root"}`);
      }
    }
  }
}

// `@tweb_edit` on this pane is what the tmux focus hooks read (see `ensureTmuxPassthroughTable`):
// the hooks run inside tmux the moment focus moves, so they can switch a client's key table back
// before the next key is read — the engine only learns of a focus change at its next tick.
// Last value written per pane, so a reconcile that changes nothing runs no tmux command.
const paneEditOptions = new Map();

// The pane process (crates/tweb-pane) is the only side that sees a typed Ctrl-C: raw mode turns
// it into a byte, and that process ends the pane on it before the engine hears anything. In edit
// mode Ctrl-C belongs to the page, so the pane process has to know the mode at that moment — and
// a file it can stat is the one thing both processes can see without a round trip. Named after
// the pane identity both sides use (`%3`, or `pid-<engine pid>` outside tmux).
function editFlagPath(paneId = currentPane().paneId) {
  return path.join(runtimeDir(), `edit-${String(paneId).replace(/[^%\w.-]/g, "")}`);
}

function setEditFlagFile(on) {
  const file = editFlagPath();
  try {
    if (on) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "1");
    } else {
      rmSync(file, { force: true });
    }
  } catch (error) {
    if (debugLogging) console.error(`tweb: edit flag ${on ? "write" : "remove"} failed: ${error.message}`);
  }
}

function setPaneEditOption(paneId, on) {
  if (!paneId || paneEditOptions.get(paneId) === on) return;
  try {
    execFileSync("tmux", ["set-option", "-p", "-t", paneId, "@tweb_edit", on ? "1" : "0"],
      { timeout: 1000, stdio: "ignore" });
    paneEditOptions.set(paneId, on);
  } catch (error) {
    if (debugLogging) console.error(`tweb: @tweb_edit failed: ${error.message}`);
  }
}

// The input source follows the pane's keys: ABC while they are commands, the person's own while
// they are text (input-source.cjs, crates/tweb-cli/src/ime.rs). `TWEB_IME_SWITCH=0` leaves the
// input source alone; typed Hangul is then still read as the keys under it (hangul-keys.cjs).
const imeSwitching = process.env.TWEB_IME_SWITCH !== "0" && process.platform === "darwin";
const twebBinary = () => process.env.TWEB_BIN || path.join(os.homedir(), ".local", "bin", "tweb");
let imeHooksInstalled = false;

function ensureImeHooks() {
  if (imeHooksInstalled) return;
  imeHooksInstalled = true;
  for (const args of focusHookCommands(twebBinary(), imeSwitching)) {
    execFile("tmux", args, { timeout: 1000 }, (error) => {
      if (error && debugLogging) console.error(`tweb: ime hook failed: ${error.message}`);
    });
  }
}

// Called wherever the pane's keys may have changed between commands and text. Writes `@tweb_text`
// for the focus hooks, and when this pane has focus right now, switches the source itself.
function syncInputSource(record = currentPane()) {
  const paneId = record?.paneId;
  if (!paneId || String(paneId).startsWith("pid-")) return;
  ensureImeHooks();
  const text = withPaneScope(record, () => keysAreText(inputState()));
  if (record.keysAreText === text) return;
  record.keysAreText = text;
  execFile("tmux", ["set-option", "-p", "-t", paneId, "@tweb_text", text ? "1" : "0"], { timeout: 1000 }, () => {});
  if (!imeSwitching) return;
  execFile("tmux", ["display-message", "-p", "-t", paneId,
    "#{&&:#{pane_active},#{&&:#{window_active},#{session_attached}}}"], { timeout: 1000 }, (error, stdout) => {
    if (error || String(stdout).trim() !== "1") return;
    execFile(twebBinary(), ["__ime", text ? "restore" : "normal"], { timeout: 3000 }, () => {});
  });
}

function restoreTmuxPassthroughClients(paneId = null) {
  for (const [tty, entry] of [...passthroughClientTables]) {
    if (paneId && entry.paneId !== paneId) continue;
    switchTmuxClientTable(tty, entry.table);
    passthroughClientTables.delete(tty);
  }
}

let tmuxPassthroughTableReady = false;
function ensureTmuxPassthroughTableOnce() {
  if (tmuxPassthroughTableReady) return;
  tmuxPassthroughTableReady = true;
  ensureTmuxPassthroughTable();
}

function initializeTmuxVisibility() {
  if (!ownTmuxPane) return;
  ensureTmuxPassthroughTable();
  try {
    const output = execFileSync(
      "tmux",
      [
        "display-message",
        "-p",
        "-t",
        ownTmuxPane,
        "#{socket_path}\t#{start_time}\t#{session_name}\t#{window_id}\t#{window_index}\t#{pane_title}",
      ],
      { encoding: "utf8", timeout: 1000 }
    ).trim();
    const [socketPath, serverStartedAt, session, windowId, windowIndex, ...titleParts] = output.split("\t");
    if (socketPath && serverStartedAt && session && windowId && windowIndex !== "") {
      sess().identity = {
        socketPath,
        serverStartedAt,
        session,
        windowId,
        windowIndex,
        paneId: ownTmuxPane,
      };
      resolveWindowSessionPaths();
      vis().placement = { session, windowId, paneId: ownTmuxPane };
    }
    originalPaneTitle = titleParts.join("\t");

    if (vis().placement) {
      const clients = execFileSync(
        "tmux",
        ["list-clients", "-F", "#{client_tty}\t#{client_session}\t#{window_id}\t#{window_zoomed_flag}\t#{pane_id}"],
        { encoding: "utf8", timeout: 1000 }
      );
      vis().clientTtys = visibleTmuxClientTtys(clients, vis().placement);
      currentPane().tmuxShown = vis().clientTtys.size > 0;
      recordVisibility(currentPane(), paneShown(currentPane()));
    }
  } catch (error) {
    if (debugLogging) console.error(`tweb: visibility init failed: ${error.message}`);
  }
  armVisibilityFallback();
}

// === Pane visibility ================================================================
//
// DESIGN.md 5.2 gives the pane visibility lifecycle to the `tweb __pane` frontend, and
// that is where it now lives: the frontend already owns $TMUX_PANE and already wakes on a
// tick for geometry, so it probes tmux once per tick and pushes the raw result over the
// control channel (see the VIS line in the control-channel parser). The engine spawns no
// tmux child for visibility at all — it only reacts.
//
// FALLBACK, when no push ever arrives. The engine is launched directly by tests and by
// hand, where there is no frontend to push. Two signals decide:
//   - no TWEB_FRONTEND_PID  -> no frontend exists, poll from startup.
//   - TWEB_FRONTEND_PID set -> wait one grace window for the first push, then poll anyway.
// The grace window matters beyond belt-and-braces: an installed `tweb` older than this
// main.cjs spawns an engine that would otherwise wait forever for a line that version
// never sends, and the pane would freeze at its startup visibility. The first push
// disarms the poll permanently; the frontend's death is already handled by the orphan
// watchdog, so there is no need to re-arm afterwards.
const VISIBILITY_PUSH_GRACE_MS = 2000;
const VISIBILITY_POLL_MS = 250;

// This pane's visibility state, which lives on its record — see `createPaneRecord` for why it is
// not one set of module variables. Every read below goes through here so the ambient pane decides
// which pane's placement, clients and poll timer are meant.
function vis() {
  return currentPane().visibility;
}

function armVisibilityFallback() {
  if (!ownTmuxPane) return;
  const delay = process.env.TWEB_FRONTEND_PID ? VISIBILITY_PUSH_GRACE_MS : 0;
  vis().fallbackTimer = setTimeout(() => {
    vis().fallbackTimer = null;
    if (vis().source === "push") return;
    vis().source = "poll";
    if (debugLogging) console.error("tweb: visibility falling back to polling tmux");
    scheduleVisibilityCheck();
  }, delay);
  vis().fallbackTimer.unref();
}

function scheduleVisibilityCheck() {
  if (vis().pollTimer) clearTimeout(vis().pollTimer);
  vis().pollTimer = setTimeout(() => {
    vis().pollTimer = null;
    syncTmuxVisibility();
    scheduleVisibilityCheck();
  }, VISIBILITY_POLL_MS);
  vis().pollTimer.unref();
}

// Applies a client listing to this pane. Shared by the push and the fallback poll so the
// two cannot drift — the tty bookkeeping below is the part that has to stay identical.
function applyClientListing(clients, placement) {
  vis().placement = placement;
  const next = visibleTmuxClientTtys(clients, vis().placement);
  const wasVisible = currentPane().visible;
  const transition = hideTransition(vis().clientTtys, next);
  // A placeholder pane has nothing to delete on a hide: its page is cells in the window the client
  // left, and tmux stopped drawing them. Its image data stays in the terminal, so going back shows
  // the page at once rather than after the next frame. Freed when the pane closes.
  const evicted = usesPlaceholders() ? [] : transition.evicted;
  // A client that stopped showing this pane keeps the image placed on it, so the delete
  // goes to that tty directly.
  for (const tty of evicted) {
    // Logged because it is a pane going blank, and the two reasons for it are indistinguishable
    // from the outside: a client that really stopped showing this pane, or this pane reading
    // another pane's client set and evicting itself from a terminal still watching it. That second
    // one is what per-pane visibility state exists to prevent, and `bench/host-multipane.py`
    // gates on this line.
    if (debugLogging) {
      console.error(`tweb: image evicted from ${tty} for ${currentPane().paneId}`);
    }
    deleteImageFromClientTty(tty);
  }
  // The direct delete above can overtake frames still queued on the way through tmux; this one
  // follows them. See `hideTransition`.
  if (transition.deleteInBand && !usesPlaceholders()) deleteImageInBand();
  const becameVisible = [...next].some((tty) => !vis().clientTtys.has(tty));
  vis().clientTtys = next;
  currentPane().tmuxShown = next.size > 0;
  const changed = recordVisibility(currentPane(), paneShown(currentPane()));
  if (changed) {
    updatePaintingState();
    scheduleAudioSettle();
    // Logged unconditionally, not behind `debugLogging`. A pane that goes hidden and does
    // not come back is invisible from the outside — no frames arrive, and every other
    // symptom (a strip of stale image, a dead-looking page) is downstream of this one line.
    // The placement and the client set go with it because "hidden" has two very different
    // causes: no client is watching, or this pane resolved to the wrong window.
    console.error(`tweb: visibility ${changed.visible ? "visible" : "hidden"}`
      + ` ttys=${[...next].join(",") || "none"} source=${vis().source}`
      + ` placement=${vis().placement?.session}:${vis().placement?.windowId}:${vis().placement?.paneId}`);
  }
  if (becameVisible) repaintActiveTab();
}

// The frontend's push. It carries the client key tables too, so the passthrough
// reconcile runs off the same data instead of spawning its own `list-clients`.
function applyVisibilityPush(hex) {
  const push = parseVisibilityPush(hex);
  if (!push) return;
  if (vis().fallbackTimer) {
    clearTimeout(vis().fallbackTimer);
    vis().fallbackTimer = null;
  }
  if (vis().pollTimer) {
    clearTimeout(vis().pollTimer);
    vis().pollTimer = null;
  }
  vis().source = "push";
  vis().pushedAt = Date.now();
  if (debugLogging
    && (push.placement.session !== vis().placement?.session
      || push.placement.windowId !== vis().placement?.windowId)) {
    console.error(
      `tweb: pane moved ${vis().placement?.session}:${vis().placement?.windowId}`
      + ` -> ${push.placement.session}:${push.placement.windowId}`
    );
  }
  applyClientListing(push.clients, push.placement);
  reconcileTmuxPassthrough(push.states);
}

// Whether anyone can see this pane: a client of its own tmux shows it (`tmuxShown`, unset until
// tmux has answered, which counts as shown — the record's own default), and no laptop tmux has it
// on a window that is not on screen (`outerTmuxShows` says why that one matters).
function paneShown(record = currentPane()) {
  return record.tmuxShown !== false && outerTmuxShows(outerTmuxState());
}

// The laptop tmux pane moved, appeared, went away, or was hidden or shown. What that asks for is
// decided in `outerTmuxTransition`; the delete goes in band, behind any frame still on its way, so
// the next frame is a whole one placed afresh.
function applyOuterTmuxChange(previous, next) {
  forEachPane((record) => {
    const { moved, deleteImage } = outerTmuxTransition(previous, next, {
      visible: record.visible, placeholders: usesPlaceholders(record),
    });
    if (deleteImage) deleteImageInBand(record, currentFrames());
    const changed = recordVisibility(record, paneShown(record));
    if (changed) {
      updatePaintingState();
      scheduleAudioSettle();
      console.error(`tweb: visibility ${changed.visible ? "visible" : "hidden"} source=outer-tmux`);
    }
    if (record.visible && (moved || changed)) repaintActiveTab();
  });
}

if (outerTmux.path) {
  console.error(`tweb: outer tmux ${describeOuterTmux(outerTmuxState(), outerTmux.path)}`);
  // The first tick applies the state found at startup even though it did not change: a pane
  // outside a local tmux has no tmux push to fold a hidden laptop pane into its visibility.
  let applied = false;
  const tick = () => {
    const previous = outerTmuxState();
    const changed = outerTmux.refresh();
    if (!changed && applied) return;
    applied = true;
    if (changed) console.error(`tweb: outer tmux ${describeOuterTmux(outerTmuxState(), outerTmux.path)}`);
    applyOuterTmuxChange(previous, outerTmuxState());
  };
  const timer = setInterval(tick, OUTER_TMUX_POLL_MS);
  timer.unref();
  // The interval alone added up to a second to every laptop window switch, on top of the
  // companion's own poll: the pane stayed blank (or showed the other window) that long after
  // the switch. A directory watch reacts as the file is renamed into place; the interval stays,
  // because a file nobody rewrites must still go stale, and a watch can miss events.
  try {
    const name = path.basename(outerTmux.path);
    const watcher = require("node:fs").watch(path.dirname(outerTmux.path), (_event, changed) => {
      if (!changed || changed === name) tick();
    });
    watcher.on("error", () => watcher.close());
    watcher.unref();
  } catch (error) {
    console.error(`tweb: outer tmux watch unavailable (${error.message}); polling every ${OUTER_TMUX_POLL_MS}ms`);
  }
}

function syncTmuxVisibility() {
  if (!vis().placement || vis().checkRunning) return;
  vis().checkRunning = true;
  // Re-resolve where the pane is before matching clients. A pane that was moved
  // by break-pane/join-pane keeps its id but changes window (and possibly
  // session); matching against a stale window makes every client miss and the
  // pane look hidden, which stops painting until the process restarts.
  execFile(
    "tmux",
    ["display-message", "-p", "-t", vis().placement.paneId, "#{session_name}\t#{window_id}"],
    { encoding: "utf8", timeout: 1000 },
    (placementError, placementOut) => {
      let placement = vis().placement;
      if (!placementError) {
        const [session, windowId] = String(placementOut).trim().split("\t");
        if (session && windowId) placement = { ...vis().placement, session, windowId };
      }
      // The flag is cleared in the inner callback. If spawning it throws, clear
      // it here instead — otherwise visibility polling stops for good.
      try {
        execFile(
          "tmux",
          ["list-clients", "-F", "#{client_tty}\t#{client_session}\t#{window_id}\t#{window_zoomed_flag}\t#{pane_id}"],
          { encoding: "utf8", timeout: 1000 },
          (error, stdout) => {
            vis().checkRunning = false;
            if (error) return;
            // A push can land while this poll is still in flight: clearing the timer
            // does not recall an execFile already running. Its answer predates the
            // push, so applying it would put the engine back on stale state that
            // nothing corrects until the next change.
            if (vis().source === "push") return;
            applyClientListing(stdout, placement);
            reconcileTmuxPassthrough();
          }
        );
      } catch (spawnError) {
        vis().checkRunning = false;
        if (debugLogging) console.error(`tweb: visibility poll failed: ${spawnError.message}`);
      }
    }
  );
}

// --- Kitty graphics ---

// Hands one frame to the shared graphics worker.
//
// The worker is one thread doing one CPU-bound job, so it is shared between panes — but each
// pane's view of what it has in flight there is its own, which is what `frame-context.cjs`
// keeps. The pane a completion belongs to travels with the message rather than being inferred,
// because inferring it is how one pane's frame ends up placed in another pane's rectangle.
// The next ring slot's object name for this pane, or null when frames are not going through
// shared memory. The first one also drops the pane's marker file, so a later engine can find and
// unlink these objects if this one dies before its worker's exit path runs.
function markShmPane(frames) {
  if (frames.shmMarked) return;
  frames.shmMarked = true;
  try {
    writeFileSync(path.join(app.getPath("userData"), shmMarkerName(process.pid, frames.imageIds.base)), "");
  } catch (error) {
    console.error(`tweb: shm marker write failed: ${error.message}`);
  }
}

// Shared memory is one reader's medium: the terminal unlinks the object once it has read it, so a
// second client tmux forwards the same command to finds nothing. A placeholder pane therefore takes
// shm only while exactly one client shows it — see `paneShmMedium` for the measurements. The client
// set is the pane's own (its record), not the ambient pane's: a host serves panes in different
// windows watched by different clients.
function paneShmMediumFor(frames) {
  const record = frames.record;
  return paneShmMedium({
    shmEnabled: shmFramesEnabled,
    placeholders: usesPlaceholders(record),
    clientCount: record?.visibility?.clientTtys?.size,
  });
}

function shmUsableFor(frames) {
  return paneShmMediumFor(frames).shm;
}

function nextShmFrameName(frames) {
  if (!shmUsableFor(frames)) return null;
  markShmPane(frames);
  const slot = frames.shmSlot;
  frames.shmSlot = (slot + 1) % SHM_RING;
  return shmFrameName(process.pid, frames.imageIds.base, slot);
}

function nextShmPatchName(frames) {
  markShmPane(frames);
  const slot = frames.shmPatchSlot;
  frames.shmPatchSlot = (slot + 1) % SHM_PATCH_RING;
  return shmPatchName(process.pid, frames.imageIds.base, slot);
}

// A frame whose shm write failed already went out through the file medium inside the worker, so a
// failure costs speed rather than the frame. Repeated failures mean shm is broken here — a full
// `/dev/shm`, a sandbox refusing `shm_open` — and paying a failed attempt per frame would be pure
// waste, so the medium is given up for the session.
const SHM_FRAME_FAILURE_LIMIT = 3;
let shmFrameFailures = 0;
let lastShmFrameError = shmAddonError;

function noteShmFrameResult(message, frames) {
  if (message?.shm) {
    shmFrameFailures = 0;
    frames.shmWholeFrames += 1;
  }
  if (!message?.shmError) return;
  lastShmFrameError = message.shmError;
  console.error(`tweb: shm frame failed: ${message.shmError}`);
  shmFrameFailures += 1;
  if (shmFramesEnabled && shmFrameFailures >= SHM_FRAME_FAILURE_LIMIT) {
    shmFramesEnabled = false;
    console.error(`tweb: shm frames off for this session after ${shmFrameFailures} failures`);
  }
}

// Whether whole frames alternate between the pane's two bases. They must where a frame reaches
// the terminal in many chunks: inline (`t=d`) over SSH, where the first chunk removes the image
// on screen. A local placeholder pane must not: alternating renames every cell, so each whole
// frame rewrote the pane's text — 135-270KB through tmux, which tmux 3.8 parses a cell at a time
// with a flush per combining mark. That pegged the tmux server at ~97% and lagged every pane by
// tens of seconds. A local frame is one `t=f` command, so the same id has no gap to hide.
function alternatesWholeFrameBase(record) {
  return !(usesPlaceholders(record) && frameTransport === "file" && !remoteTerminal);
}

// Whether a whole frame may replace the pixels of the image on screen in place (`a=f`). Only a
// remote placeholder pane: its frame arrives in many chunks, and alternating ids there rewrote
// every cell — 84% of the link. A local frame is one command under one id already.
function editsWholeFrameInPlace(record) {
  return remoteTerminal && usesPlaceholders(record);
}

function sendGfxFrameToWorker(frame, frames = currentFrames()) {
  // Which patches this frame contains, for when it lands (`takePatchesToRetire`).
  frames.inFlightSeq = frame.seq;
  // The id is chosen here, not when the frame was queued: see `takeWholeFrameBase`.
  const base = takeWholeFrameBase(frames, {
    alternate: alternatesWholeFrameBase(frames.record),
    editable: editsWholeFrameInPlace(frames.record),
    size: frame.width && frame.height ? { width: frame.width, height: frame.height } : null,
  });
  // An edit of the root frame keeps the image's placement, so it carries none of the transmit's
  // placement keys; the worker adds the format and transport as for any frame.
  const header = frames.inFlightEdit
    ? `a=f,i=${base},r=1,x=0,y=0${frame.header.endsWith(",f=100") ? ",f=100" : ""}`
    : frame.header.replace(WHOLE_FRAME_ID, String(base));
  const pixels = frame.png.byteOffset === 0 && frame.png.byteLength === frame.png.buffer.byteLength
    ? frame.png
    : Buffer.from(frame.png);
  try {
    gfxWorker.postMessage({
      type: "frame",
      paneKey: frames.record.key,
      buffer: pixels.buffer,
      byteOffset: pixels.byteOffset,
      byteLength: pixels.byteLength,
      header,
      format: frame.format || "png",
      width: frame.width,
      height: frame.height,
      halve: frame.format === "bgra" && halvesRemoteFrame({ width: frame.width, height: frame.height }),
      transport: frameTransport,
      filePath: frameFilePathFor(frames, frame.format),
      shmName: frame.format === "raw" ? nextShmFrameName(frames) : null,
    }, [pixels.buffer]);
  } catch (error) {
    // The hand-off never happened, so the pane must not be left believing the worker is busy —
    // it would never dispatch again and the pane would freeze on its last frame.
    frames.gfxBusy = false;
    frames.activeGfxGeneration = null;
    frames.inFlightBase = null;
    console.error(`tweb: graphics dispatch failed: ${error.message}`);
  }
}

// The escape sequences the worker produced, put on the pane's own tty by the pane's own
// writer. The worker no longer writes them itself: a second writer on one tty is the tear
// `frame-writer.cjs` exists to remove, and on a hosted engine stdout is the supervisor's
// control pipe rather than anybody's terminal.
//
// One write for the whole run, not one per command. The direct transport splits a payload
// into `m=1` continuation chunks that the terminal must read consecutively, and writing them
// separately would let a caret sequence land in the middle of one.
// `after` is plain pane text written behind the graphics and `retire` graphics written behind
// that, all in the same write — the placeholder flip needs the new image, then the cells that point
// at it, then the old image's delete, with no caret sequence able to land between them.
function writeGfxCommands(commands, { after = "", retire = [] } = {}) {
  if (!commands || commands.length === 0) return;
  const encode = (list) => list.map((command) => `${ESC}_G${command.header}`
    + (command.payload && command.payload.length > 0 ? `;${command.payload}` : "")
    + `${ESC}\\`);
  const tail = retire.length > 0 ? graphicsPassthroughRuns(encode(retire)) : "";
  try {
    paneWrite(graphicsWithCells(graphicsPassthroughRuns(encode(commands)), after, tail));
  } catch (error) {
    void error;
  }
  // The graphics command leaves the cursor at the pane origin, and whole frames are
  // continuous — so without this the caret is dragged back to the corner several times a
  // second. `writeGfx` does the same for everything that does not come from the worker.
  reassertTerminalCaret();
}

// What a run of graphics commands puts on the wire: `ESC _ G`, header, `;`, payload, `ESC \`.
function wireBytesOf(commands) {
  let bytes = 0;
  for (const command of commands || []) {
    bytes += 5 + command.header.length + (command.payload ? 1 + command.payload.length : 0);
  }
  return bytes;
}

function handleGfxWorkerReady(commands, frames = currentFrames()) {
  // The bookkeeping — was that frame stale, what runs next, and the `imageTransferred` reset
  // that goes with freeing a stale frame's data — is decided in `frame-context.cjs` and tested
  // there. What is left here is the writing, which is the part that needs a terminal.
  // Visibility is read when the frame comes back, not when it was sent: a window switch in
  // between has already deleted the image from the client (see `completeGfxFrame`).
  // A placeholder pane's frame may land while it is hidden: it draws into cells tmux is not
  // showing, so it cannot appear over another window, and the reveal then has it already.
  const settled = completeGfxFrame(frames, {
    visible: frames.record.visible !== false || usesPlaceholders(frames.record),
  });
  // A frame the viewport has already moved past is never placed: the terminal would scale a
  // stale-sized image into the new pane box. Its data is freed instead of drawn. So is a frame
  // that finished after the pane was hidden.
  const transmitted = frames.inFlightBase;
  const placed = !settled.stale && Boolean(commands && commands.length > 0);
  const replaced = settleWholeFrameBase(frames, { placed });
  if (settled.stale) {
    // Only the id this frame went to. The one on screen is not this frame's to free: the hide
    // that made it stale has already deleted it, and a resize re-places it.
    // Never the base on screen: a pane that does not alternate sent this frame under that id.
    if (transmitted !== null && transmitted !== frames.shownBase) {
      writeGfx(`a=d,d=I,i=${transmitted},q=2`, "");
    }
  } else {
    // The new frame first, the old one's delete after it, in one write: there is no moment
    // between them with neither on screen. The patches go with the old frame — they were
    // placed over it, and the new frame already contains what they covered.
    const retiredPatches = takePatchesToRetire(frames, frames.inFlightSeq);
    const retire = [replaced, ...retiredPatches].filter((id) => id !== null)
      .map((id) => ({ header: `a=d,d=I,i=${id},q=2`, payload: "" }));
    // Patches newer than this frame stay on screen; as children of the base about to be deleted
    // they would go with it, so they are placed again under the new one first (`survivingPatches`).
    const replaces = replaced !== null ? patchReplacements(frames) : [];
    let cellBytes = 0;
    if (usesPlaceholders(frames.record)) {
      // Three parts in one write: the frame and its virtual placement, the cells pointing at it,
      // and the deletes. Graphics are passthrough, the cells are not. The cells are only what the
      // grid does not already hold (`wholeFrameCells`): all of them after a flip or a resize, else
      // just the blocks of the retired patches, which still name the patch ids.
      const plan = wholeFrameCells(frames, { now: Date.now(), retired: retiredPatches });
      // Then the surviving patches' own cells, oldest first: they are newer than this frame, and
      // the base's cells just written may cover them (`wholeFrameCells`). Counted from 0 like any
      // patch's, as `patchPlacementSequence` wrote them.
      const cells = (plan.full
        ? basePlaceholderCells(frames)
        : plan.rects.map((rect) => placeholderBlock(frames.shownBase, {
          rows: rect.rows, cols: rect.cols, top: rect.row + 1, left: rect.col + 1,
          rowOffset: rect.row, colOffset: rect.col,
        })).join(""))
        + plan.restore.map((patch) => placeholderBlock(patch.id, {
          rows: patch.rows, cols: patch.cols, top: patch.row + 1, left: patch.col + 1,
        })).join("");
      cellBytes = Buffer.byteLength(cells);
      writeGfxCommands(commands, { after: cells, retire });
    } else {
      writeGfxCommands([...commands, ...replaces, ...retire]);
    }
    // The cells are on the link too — 68KB at 240x70 — so a remote pane's rate is paced on them.
    const bytes = wireBytesOf(commands) + cellBytes;
    frames.wholeWireBytes += bytes;
    frames.wireBytesPerWhole = nextWireEstimate(frames.wireBytesPerWhole, bytes);
  }
  // `writeGfxCommands` reasserts the caret itself; the stale branch above wrote a delete
  // through `writeGfx`, which does the same. So there is nothing left to do here.
  if (settled.next) sendGfxFrameToWorker(settled.next, frames);
}

// The PNG path degrades to `t=d` when a frame file cannot be written, but a raw frame has
// nowhere to degrade to inside the worker — 20MB does not fit an escape sequence, and the
// worker holds pixels, not an encoder. So a persistent failure (a full disk, an unwritable
// userData) would drop every whole frame and leave the pane frozen on its last one.
//
// Fall back here instead: after a couple of consecutive failures, give up raw for the rest
// of the session and repaint, which comes back through the PNG path and its own fallbacks.
const RAW_FRAME_FAILURE_LIMIT = 3;
let rawFrameFailures = 0;

function noteRawFrameFailure() {
  if (!rawFramesEnabled) return;
  rawFrameFailures += 1;
  if (rawFrameFailures < RAW_FRAME_FAILURE_LIMIT) return;
  rawFramesEnabled = false;
  console.error(`tweb: raw frames failed ${rawFrameFailures}x, falling back to PNG`);
  if (currentWindows().win && !currentWindows().win.isDestroyed() && currentPane().visible) currentWindows().win.webContents.invalidate();
}

gfxWorker.on("message", (message) => {
  if (message?.type === "error") {
    console.error(`tweb: graphics writer failed: ${message.message}`);
    noteRawFrameFailure();
  } else {
    rawFrameFailures = 0;
  }
  // The completion is routed to the pane whose frame it was, by the key that travelled with the
  // request. A completion applied to the wrong pane would free that pane's image and dispatch
  // its queue against another's generation.
  const frames = frameContextFor(message?.paneKey);
  if (!frames) {
    // Never silent. An unroutable completion means that pane is stuck believing the worker is
    // busy, so it will never dispatch again — a pane frozen on its last frame with no error is
    // exactly the failure this run exists to avoid.
    console.error(`tweb: graphics completion for an unknown pane: ${message?.paneKey}`);
    return;
  }
  // Counted after the routing, not before it: the key is what says whose compression this was,
  // and a count taken above would land on whichever pane happened to ask for its diag.
  if (message?.type !== "error" && message?.compressed) frames.compressedWholeFrames += 1;
  if (message?.type !== "error" && Number.isFinite(message?.encodeMs)) {
    frames.workerEncodes += 1;
    frames.workerEncodeMs = nextWireEstimate(frames.workerEncodeMs, message.encodeMs);
    frames.workerHalved = Boolean(message.halved);
  }
  noteShmFrameResult(message, frames);
  // Scoped to the pane the completion belongs to: dispatching the queue reads the frame-rate state
  // and the window, and doing that against another pane's is how one pane's frame lands in
  // another's rectangle.
  withPaneScope(frames.record, () => {
    handleGfxWorkerReady(message?.commands, frames);
  });
});
gfxWorker.on("error", (error) => {
  // The worker is gone, so every pane's in-flight hand-off is gone with it. Leaving any of them
  // marked busy would freeze that pane on its last frame.
  for (const frames of frameContexts.values()) {
    frames.gfxBusy = false;
    frames.activeGfxGeneration = null;
    frames.pendingGfxFrame = null;
    frames.inFlightBase = null;
  }
  console.error(`tweb: graphics writer crashed: ${error.stack || error.message}`);
});

function queueGfxFrame(png, header, generation, format = "png", size = null, frames = currentFrames(), seq) {
  const frame = { png, header, generation, format, width: size?.width, height: size?.height, seq };
  // Whether it goes now or waits — and whether it is already too old to be worth either — is
  // decided in `frame-context.cjs`, which is where the one-deep queue's reasons are written down.
  const ready = enqueueGfxFrame(frames, frame);
  if (ready) sendGfxFrameToWorker(ready, frames);
}

function writeGfx(header, payload) {
  // ESC _ G <header> [; <payload>] ESC \
  let raw = `${ESC}_G${header}`;
  if (payload && payload.length > 0) {
    raw += `;${payload}`;
  }
  raw += `${ESC}\\`;
  // Wrap it in tmux passthrough.
  const wrapped = graphicsPassthrough(raw);
  try {
    paneWrite(wrapped);
  } catch (e) {}
  reassertTerminalCaret();
}

// The Kitty protocol caps one escape sequence's payload, so anything larger arrives as a
// run of `m=1` continuation chunks. The gfx worker does this for whole frames; a patch is
// written inline, so it needs its own.
//
// `prefix`/`suffix` walk the cursor to the patch's cell and back. They have to travel
// inside the same passthrough wrapper as the graphics command — the wrapper is what parks
// the cursor at the pane origin, and a separate write would start from wherever the cursor
// happens to be. Only the first chunk carries the prefix; the continuations follow at the
// same spot.
const GFX_CHUNK = 3072;

// `cells` is plain pane text written after the graphics in the same write: a placeholder patch's
// cells, which must reach tmux's grid and so cannot travel inside the passthrough.
function writeGfxChunked(header, payload, prefix = "", suffix = "", cells = "") {
  if (!payload || payload.length === 0) {
    writeGfx(header, "");
    return;
  }
  const raw = [];
  let first = true;
  for (let offset = 0; offset < payload.length; offset += GFX_CHUNK) {
    const chunk = payload.slice(offset, offset + GFX_CHUNK);
    const more = offset + GFX_CHUNK < payload.length;
    const chunkHeader = first
      ? `${header}${more ? ",m=1" : ""}`
      : `${more ? "m=1," : ""}q=2`;
    first = false;
    raw.push(`${ESC}_G${chunkHeader};${chunk}${ESC}\\`);
  }
  // The cursor walk goes on the first command and the walk back on the last, so each travels in
  // the same passthrough as the command it positions. Patches are capped at 64KB, so in practice
  // this is still one passthrough.
  raw[0] = `${prefix}${raw[0]}`;
  raw[raw.length - 1] = `${raw[raw.length - 1]}${suffix}`;
  try {
    paneWrite(graphicsWithCells(graphicsPassthroughRuns(raw), cells));
  } catch (e) {}
  reassertTerminalCaret();
}

// --- terminal setup ---
// Note: inside tmux, the alternate screen (1049h) and clear screen (2J) can affect other
// panes, so neither is used.
// Cell-based placement keeps the image confined to the pane's own area.

function terminalSetup() {
  // The image shows up in the pane on its own, but the cursor does not: the pane inherits
  // whatever the shell left behind, which is a visible block in the top-left corner. Nothing
  // in tweb ever shows it again — a parked caret stays hidden (terminal-caret.cjs).
  inputState().caretHidden = true;
  try {
    paneWrite(unparkSequence());
  } catch (error) {
    void error;
  }
}

// Chromium's native DevTools resets the terminal's modified-key mode, and the process that has
// to re-declare it is the one holding this pane's pty — its own frontend. A per-pane engine can
// ask directly, because `TWEB_FRONTEND_PID` is that frontend.
//
// A hosted engine MUST NOT. The pid it has is the supervisor's, which owns no pty and has
// nothing to re-declare, and SIGUSR1's default action is *terminate*: measured, the daemon died
// the moment a real engine started, taking every other hosted pane with it. The supervisor now
// ignores the signal (`engine_host::ignore_frontend_signals`), but ignoring is a guard against
// the hazard rather than a way to do the work — so the hosted path does not signal at all, and
// the request travels as an addressed event over that pane's connection instead.
function requestTrackedKeyboardModeRestore() {
  if (!paneIsInTmux()) return;
  if (hostedRuntime) {
    // The verb is the supervisor's to define, so this stays a no-op until it lands rather than
    // inventing one the daemon would drop. Signalling in the meantime is the one thing that is
    // definitely wrong.
    if (debugLogging) console.error("tweb: keyboard mode restore skipped (hosted)");
    return;
  }
  const frontendPid = Number.parseInt(process.env.TWEB_FRONTEND_PID || "", 10);
  if (!Number.isSafeInteger(frontendPid) || frontendPid <= 1) return;
  try {
    // Electron may be reparented while Chromium starts, so process.ppid is not
    // a stable frontend identity. Rust passes its PID explicitly.
    process.kill(frontendPid, "SIGUSR1");
    if (debugLogging) console.error(`tweb: keyboard mode restore requested ${frontendPid}`);
  } catch (error) {
    if (debugLogging) console.error(`tweb: keyboard mode restore request failed: ${error.message}`);
  }
}

function scheduleTrackedKeyboardModeRestore() {
  for (const delay of [0, 100, 500, 1000]) {
    setTimeout(requestTrackedKeyboardModeRestore, delay);
  }
}

function terminalCleanup(record = currentPane()) {
  try {
    // Delete the base image and any damage patches still placed over it. A patch left
    // behind would outlive the pane as a stale image in the terminal's cache.
    for (const id of paneImageIds(record).ownedIds) {
      writeGfx(`a=d,d=I,i=${id}`, "");
    }
  } catch (e) {}
  // An engine from before terminal-caret.cjs left the cursor shape as a bar; restore the default.
  try {
    paneWrite(CSI("0 q"));
  } catch (e) {}
}

// --- frame transfer ---

function applyActiveFrameRate(rate, windows = currentWindows(), record = currentPane()) {
  // Both mutators suppress a redundant call, and that matters beyond saving a syscall:
  // `setFrameRate` provokes a paint of its own, and the playback tier is decided by counting
  // paints over a window, so re-applying the current tier feeds the detector its own noise.
  const change = applyPaneFrameRate(windows, rate);
  if (!change) return;
  recordFrameTier(record, change.rate);
  // `record.visible` is about the tmux pane, and a floating tab's surface is the OS window
  // instead — so a pane scrolled out of view still has someone looking at its page. Without
  // this the rate reached the tab only when the per-second watchdog got round to it.
  if (windows.win && !windows.win.isDestroyed() && (record.visible || inputState().floating)) {
    windows.appliedPaintRate = paintRate(windows);
    windows.win.webContents.setFrameRate(windows.appliedPaintRate);
  }
  if (debugLogging) console.error(`tweb: frame rate ${change.rate}fps`);
}

function markInteractionActivity() {
  if (!adaptiveFrameRate) return;
  // Raising the rate only affects future paints, so coming out of the idle rate
  // would otherwise leave the last idle frame on screen for a whole interval —
  // a quarter second of "nothing happened" after a keypress.
  const wasIdle = isThrottled(currentWindows());
  // Capped while the page is painting on its own. Without this the playback budget holds only
  // between interactions: a hover, a resize, or the `isLoading` branch below hands the pane the
  // full rate for the next 700ms, which on a large pane is more than twice the bytes the tier
  // exists to bound. `invalidate()` below is what makes an interaction feel immediate, and it
  // still runs — the rate only decides what happens after that first paint.
  applyActiveFrameRate(interactionRate(currentWindows().settledPainting, currentPlaybackTiers()));
  // Same reason as in `applyActiveFrameRate`: while floating, the viewer is the surface, so the
  // pane's own visibility says nothing about whether anyone is waiting for this frame.
  if (wasIdle && currentWindows().win && !currentWindows().win.isDestroyed()
    && (currentPane().visible || inputState().floating)) currentWindows().win.webContents.invalidate();
  if (currentWindows().frameIdleTimer) clearTimeout(currentWindows().frameIdleTimer);
  // The paints this interaction is about to cause say nothing about whether the page
  // paints on its own, which is the only thing the settle decides — so the count starts
  // fresh. It does not need a handicap beyond that: over a 700ms window, echoing a
  // keystroke is one or two paints while an animating page is dozens, and the threshold
  // sits between them.
  currentWindows().paintsSinceSettle = 0;
  currentWindows().frameIdleTimer = setTimeout(settleFrameRate, 700);
}

// How often Chromium paints this pane's page, as against how often its frames are sent.
//
// They were the same number, and that is what made a key typed beside an animation slow: the
// playback tier set both to 8-17fps on a large pane, so the paint carrying the key came at that
// rate. Raising the rate on the key could not help, because Chromium adopts a new rate only at its
// next tick (bench/keyvis.py: it took p50 from 104 to 136ms). So while someone types into a page
// that plays (`paintsAhead`), Chromium paints at the maximum and `queueFrame` still sends whole
// frames at the playback interval, taking the latest one when it is time. The bytes the tier
// bounds are what reach the terminal, and those do not change. bench/keyvis.py at 2880x1800, the
// pixels that show each key, p50 / p90 / max:
//
//     whole page animating     104 / 136-153 / 230-259ms  ->  43-55 / 68 / 72-74ms
//     320x200 corner animation  98 / 202 / 253ms          ->  41-46 / 47-50 / 51-64ms
function paintRate(windows) {
  if (!adaptiveFrameRate || !windows.settledPainting) return windows.activeFrameRate;
  if (!paintsAhead(settings.get("frame_rate.typing_paint"), windows.lastKeyAt || 0, Date.now())) {
    return windows.activeFrameRate;
  }
  return Math.max(windows.activeFrameRate, windows.maxFrameRate);
}

function applyPaintRate(windows, record) {
  if (!windows.win || windows.win.isDestroyed() || !(record.visible || inputState().floating)) return;
  const rate = paintRate(windows);
  if (windows.appliedPaintRate === rate) return;
  windows.appliedPaintRate = rate;
  windows.win.webContents.setFrameRate(rate);
}

// A key typed into a page that paints on its own: the page starts painting ahead (`paintRate`),
// and for `KEY_ECHO_MS` frames are sent at the maximum rate too, so the paint that carries the
// key does not wait for the next playback-tier send. A frame already waiting is moved up to the
// faster interval. Only a key: see `KEY_ECHO_MS`.
function boostKeyEcho(windows = currentWindows(), record = currentPane()) {
  windows.lastKeyAt = Date.now();
  if (!adaptiveFrameRate || !windows.settledPainting) return;
  applyPaintRate(windows, record);
  if (windows.paintAheadTimer) clearTimeout(windows.paintAheadTimer);
  windows.paintAheadTimer = setTimeout(() => withPaneScope(record, () => {
    windows.paintAheadTimer = null;
    applyPaintRate(windows, record);
  }), TYPING_PAINT_MS + 10);
  windows.keyEchoUntil = Date.now() + KEY_ECHO_MS;
  const frames = currentFrames();
  if (frames.pendingFrameTimer) {
    clearTimeout(frames.pendingFrameTimer);
    const elapsed = Date.now() - frames.lastFrameSentAt;
    frames.pendingFrameTimer = setTimeout(flushPendingFrame, Math.max(0, sendIntervalMs(windows) - elapsed));
  }
}

// The interval whole frames are paced to: the pane's tier, or the maximum while a key is echoing.
function sendIntervalMs(windows = currentWindows()) {
  if ((windows.keyEchoUntil || 0) > Date.now()) return Math.ceil(1000 / windows.maxFrameRate);
  return windows.frameIntervalMs;
}

// Where the rate lands once the active window expires: the playback rate while the page is
// still painting by itself, the idle rate once it stops. Re-armed rather than left alone,
// so a video that ends drops the rest of the way and a static page that starts an animation
// picks up without needing a keystroke.
function settleFrameRate() {
  currentWindows().frameIdleTimer = null;
  // Dropping the rate while a page is still loading stops offscreen painting
  // almost entirely: measured on google.com, the page committed at 1.4s and the
  // next frame did not go out until 5.4s. Stay at the active rate until the load
  // settles — that is precisely when the screen is changing anyway.
  if (currentWindows().win && !currentWindows().win.isDestroyed() && currentWindows().win.webContents.isLoading()) {
    markInteractionActivity();
    return;
  }
  // Judge against the paints that arrived over the window just ended, then reset the
  // count. Reading a timestamp instead would count the paint that changing the rate
  // itself provokes, and a static page would hold the playback rate forever.
  //
  // The tiers are resolved here rather than at startup because the playback rate depends on
  // how large this pane is right now, and a pane is resized freely while it runs. A resize
  // during playback is picked up at the next settle — within the 1.5s window — which is soon
  // enough for a bound on bytes and avoids a second path that recomputes the rate mid-frame.
  // What the far end did with the rate it was last given, before deciding the next one. A
  // frame dropped to backpressure is the only direct evidence the terminal could not keep up —
  // everything else about the budget is a guess about the machine.
  const frames = currentFrames();
  const droppedSince = frames.droppedGfxFrames - frames.droppedAtLastSettle;
  frames.droppedAtLastSettle = frames.droppedGfxFrames;
  // Patches count: a video in a corner of a large page goes out as patches, and they load the
  // terminal the same way whole frames do.
  const sent = currentPane().frames.whole + currentPane().frames.patches;
  const sentSince = sent - frames.sentAtLastSettle;
  frames.sentAtLastSettle = sent;
  frames.playbackHeadroom = playbackHeadroom(frames.playbackHeadroom, droppedSince, sentSince);
  const settled = settledFrameRate(currentWindows().paintsSinceSettle, currentPlaybackTiers());
  currentWindows().paintsSinceSettle = 0;
  // Remembered for the interaction path, which has no paint count of its own to judge from.
  currentWindows().settledPainting = settled.painting;
  applyActiveFrameRate(settled.rate);
  if (settled.painting) {
    currentWindows().frameIdleTimer = setTimeout(settleFrameRate, playbackWindow);
  }
}

// The tiers for THIS pane at its current size.
//
// `frameRates` is the startup shape, computed before any viewport exists; this is the one that
// bounds the bytes. Per pane because a host serves panes of different sizes, and a rate derived
// from another pane's area is exactly the crossing this engine is careful about elsewhere.
function currentPlaybackTiers() {
  // A floating pane's frames never reach the terminal — the `paint` handler skips `queueFrame`
  // outright — so the byte budget is bounding a cost this pane is not paying. It was bounding it
  // hard: at dsf2 every floating window, whatever its size, resolved to the 8fps floor, which is
  // what a 60fps video looked like through the viewer. See `floatingFrameRateTiers`.
  if (inputState().floating) return floatingFrameRateTiers(maxActiveFrameRate, adaptiveFrameRate);
  // A remote terminal's limit is the link, and what a frame costs on it is measured, not derived
  // from the area — see `remoteFrameRateTiers`.
  if (remoteTerminal) {
    return remoteFrameRateTiers(maxActiveFrameRate, adaptiveFrameRate,
      currentFrames().wireBytesPerWhole);
  }
  const viewport = currentFrames().viewport;
  if (!viewport) return frameRates;
  const size = renderedFrameSize(viewport);
  const tiers = frameRateTiers(maxActiveFrameRate, adaptiveFrameRate,
    size.width * size.height, currentFrames().playbackHeadroom);
  // The area above is the worst case: every frame the whole pane, uncompressed. Once this pane
  // has actually sent some, what they cost is known, and a page that damages a corner sends
  // PNG patches that are a fraction of that — measured on a whiteboard in a call, 618 patches
  // against 331 whole frames, averaging 2.6MB where the assumption said 7.1MB. Holding that
  // pane to the worst case ran it at a third of what the budget allows.
  return tiers;
}

// A page can start painting long after the last keystroke — a video begins, an animation
// runs — and at the idle rate nothing would raise it again. Arm the timer so the next
// settle sees the paints and moves up to the playback rate.
function notePaintActivity() {
  currentWindows().paintsSinceSettle += 1;
  if (!adaptiveFrameRate || currentWindows().frameIdleTimer) return;
  if (currentWindows().activeFrameRate >= currentPlaybackTiers().playback) return;
  currentWindows().frameIdleTimer = setTimeout(settleFrameRate, playbackWindow);
}

// A placement the next frame will not fully cover has to be deleted, but the
// delete is paired with the replacement so the pane is never left bare: on its
// own it would bare the terminal for as long as the frame takes to arrive.
// The terminal holds the last image we transferred under `imageId`, which lets a
// resize re-place it without sending the pixels again.

// Every placement this pane makes carries this id. A put with no `p=` is an *anonymous*
// placement, and the protocol adds one each time rather than replacing the last: "Not
// specifying a placement id or using p=0 for multiple put commands (a=p) with the same
// non-zero image id results in multiple placements of the image." A resize re-places the
// base image, so each one stacked another copy at a different cell box, and the taller
// ones kept showing below the pane. Placements are keyed by (image id, placement id), so
// one fixed id per pane makes every re-place replace rather than accumulate.
//
// It goes on the transmits too, not just the put. An anonymous placement and `p=1` are
// different keys and would coexist: fixing only the put would leave the last whole
// frame's anonymous placement underneath the one the resize just made.
const PLACEMENT_ID = 1;

// Stands in for the image id in a whole frame's header until the frame is dispatched, which is
// when it is known which of the pane's two bases is free (`takeWholeFrameBase`).
const WHOLE_FRAME_ID = "@base@";

// `d=i` drops the placements but keeps the image data, so it can be re-placed.
function deletePlacement(frames = currentFrames()) {
  frames.pendingImageDelete = false;
  // The data stays but the placement goes, and an edit does not place: the next frame transmits.
  frames.shownFrameKey = null;
  writeGfx(`a=d,d=i,i=${frames.shownBase},q=2`, "");
}

// Chromium needs a moment to repaint at a new size, and tmux has already redrawn
// the pane underneath — so a resize would show the bare terminal until the frame
// lands. Re-placing the image the terminal already has covers the pane at once:
// it is a few dozen bytes, so unlike a frame it never waits behind the encoder.
// The accurate frame replaces it as soon as it arrives.
function replacePlacement(frames = currentFrames()) {
  if (!frames.imageTransferred) return;
  if (frames.pendingImageDelete) deletePlacement(frames);
  if (usesPlaceholders(frames.record)) {
    // A virtual placement at the new size and the cells for it. The cells of the old size that
    // fall outside the new one are tmux's to drop: they were in the grid, and the grid was resized.
    writeGfx(`a=p,U=1,i=${frames.shownBase},p=${PLACEMENT_ID},c=${frames.cells.cols},r=${frames.cells.rows},q=2`, "");
    // Every row of the pane: one synchronized update, like a whole frame's (`graphicsWithCells`).
    writerFor(frames.record).write(graphicsWithCells("", basePlaceholderCells(frames)));
    noteCellsWritten(frames, Date.now());
    return;
  }
  writeGfx(`a=p,i=${frames.shownBase},p=${PLACEMENT_ID},C=1,c=${frames.cells.cols},r=${frames.cells.rows}`
    + (imageZ === 0 ? "" : `,z=${imageZ}`) + ",q=2", "");
}

// --- damage patches ---
//
// Encoding a whole frame is what a frame costs: measured on this pane geometry, 23ms for a
// document, 28ms for an ordinary page, 101ms for a photo — all of it synchronous on this
// thread, so it stalls input for that long too. But the damage behind most of those frames
// is a caret: a 30x30 rect. Cropping to the damage first drops the encode to 0.02ms.
//
// A patch is a second image placed over the base frame. The terminal keeps both, and later
// placement wins within one z, so the patch covers the stale pixels underneath without
// touching the base — which stays valid, re-placeable on resize, and is what the next whole
// frame replaces. See DETAIL.md sections 8.1 and 8.2 for the measurements and the terminal
// probe behind this.
//
// Patches deliberately bypass the gfx worker. That queue is one frame deep, which is right
// for whole frames but would leave a 0.4KB patch waiting behind a 1.5MB one; a patch is
// small enough to write inline for the same reason `replacePlacement` does.
//
// The pool and the damage union it covers live on the pane's frame context — see
// `frame-context.cjs`. Whole/patch counts live on the pane record: `tweb diag` reports them per
// pane, and one runtime holding several must not attribute one pane's frames to another.

// `d=I` frees the image data as well as the placement. Unlike the base image a patch is
// never re-placed, so keeping its pixels around would only consume the terminal's image
// budget — and leaving them behind at exit is exactly the stale-image case DESIGN.md
// section 7.7 gates on.
function deletePatches(frames = currentFrames()) {
  const ids = new Set([...takeLivePatchIds(frames), ...frames.retireOnPlace.map((entry) => entry.id)]);
  frames.retireOnPlace = [];
  frames.patchPlaces.clear();
  for (const id of ids) writeGfx(`a=d,d=I,i=${id},q=2`, "");
}

// Two ways to put a patch on its cell.
//
// Relative, where the terminal supports it (relative-placement.cjs): the patch is a child of the
// base frame's placement, offset by its own cell, and the terminal does the addressing. Nothing
// moves the cursor and the pane's origin is not needed.
//
// Absolute, everywhere else — older Ghostty included: Kitty places an image at the cursor, so the
// cursor is walked to the patch's cell against the pane's own origin on screen and back — see
// `patchCursorMove` for why that is absolute rather than relative cursor motion.
//
// `format` is the transmission half of the header: `f=100` for a PNG sent inline, or the raw
// `f=32,s=,v=,t=s` of a shared-memory patch.
function patchPlacementSequence(id, place, frames = currentFrames(), format = "f=100") {
  const z = imageZ === 0 ? "" : `,z=${imageZ}`;
  if (usesPlaceholders(frames.record)) {
    // Its own image with its own virtual placement, drawn wherever its cells are: the block of the
    // pane's cells it covers, rewritten with the patch's id. Its cells count from 0 — they are the
    // patch's rows and columns, not the pane's. The next whole frame's cells overwrite them.
    const header = `a=T,U=1,${format},i=${id},p=${PLACEMENT_ID},c=${place.cols},r=${place.rows},q=2`;
    const cells = placeholderBlock(id, {
      rows: place.rows, cols: place.cols, top: place.row + 1, left: place.col + 1,
    });
    // Remembered so the whole frame that retires this patch rewrites just this block.
    notePatchCells(frames, id, place);
    return { header, prefix: "", suffix: "", cells };
  }
  if (relativePatches.allowed) {
    // Same z as the base: within one z the later placement draws on top, measured on Ghostty 1.4.
    const parent = patchRelativeKeys(place, frames.cells, frames.shownBase, PLACEMENT_ID);
    const header = `a=T,${format},i=${id},p=${PLACEMENT_ID},${parent},c=${place.cols},r=${place.rows}`
      + `${z},q=2`;
    return { header, prefix: "", suffix: "" };
  }
  const header = `a=T,${format},i=${id},p=${PLACEMENT_ID},C=1,c=${place.cols},r=${place.rows}${z},q=2`;
  return { header, ...patchCursorMove(place, terminalOrigin(frames), frames.cells, ESC) };
}

// The placements that put the surviving patches back over the base now on screen. Only relative
// patches are children of a base; an absolute one is placed at a cell and a placeholder one is
// cells in the grid, and neither goes with the base. A put (a=p) on the patch's own image re-places it
// under the same placement id, so nothing is transmitted again.
function patchReplacements(frames) {
  if (usesPlaceholders(frames.record) || !relativePatches.allowed) return [];
  const z = imageZ === 0 ? "" : `,z=${imageZ}`;
  return survivingPatches(frames).map(({ id, place }) => ({
    header: `a=p,i=${id},p=${PLACEMENT_ID},${patchRelativeKeys(place, frames.cells, frames.shownBase, PLACEMENT_ID)}`
      + `,c=${place.cols},r=${place.rows}${z},q=2`,
    payload: "",
  }));
}

// How much the immediate path will send, in encoded bytes (patch-budget.cjs). A caret or a typed
// word is a few KB and always goes; the whiteboard damage that blocked the main thread was 360KB
// and up, back to back, and never does.
const immediatePatchBudget = createPatchBudget();

// Returns true when the damage was sent as a patch, false when the caller should fall back
// to transferring the whole frame.
function sendPatch(image, dirty, generation, frames = currentFrames(), record = currentPane()) {
  if (!frames.viewport || generation !== frames.generation) return false;
  // Addressing a patch's cell needs to know where the pane sits on screen. Without tmux
  // there is no pane offset to resolve — the whole terminal is the pane — but the cursor is
  // then wherever the page last parked it, so the origin has to be known either way.
  // A relative patch is addressed by the terminal against the base placement, so it needs neither.
  if (!relativePatches.allowed && paneIsInTmux(record) && !frames.origin) return false;
  // A patch only makes sense over an already-correct base frame. With nothing on screen
  // yet, or a base from an older generation, the whole frame is what is needed.
  if (!frames.imageTransferred || frames.pendingImageDelete) return false;
  // Cover everything patched since the last whole frame, not just this frame's damage.
  // Without this a narrower patch leaves the previous, wider one showing around it — a
  // deleted character stays on screen until something forces a whole frame.
  const damage = unionDamage(dirty, frames.patchedDamage);
  // The dirty rect and the crop are in the frame's own pixels, so the cell grid has to be
  // measured against the frame rather than the pane: the two can differ by a rounding step,
  // and the terminal is already scaling the frame into the pane's cell box.
  const size = image.getSize();
  const geometry = patchGeometry(damage, frames.cells, size);
  if (!geometry) return false;

  const patchStarted = frameProbeMark();
  if (shmUsableFor(frames) && sendShmPatch(image, damage, geometry, frames, record, patchStarted)) return true;
  let png;
  try {
    png = image.crop(geometry.crop).toPNG();
  } catch (error) {
    console.error(`tweb: patch encode failed: ${error.message}`);
    return false;
  }
  if (!png || png.length === 0) return false;
  // A patch this large goes the paced way instead, because this path is not paced and its write
  // is synchronous on the main thread.
  //
  // The immediate path exists for a caret keeping up with the keyboard — a few KB, sent the
  // moment it is painted. A whiteboard being drawn on paints far larger damage just as often:
  // measured on a Google Meet whiteboard, patches of 360-430KB going out back to back with no
  // pacing at all. The pane's tty cannot drain that, the write blocks in the kernel, and the
  // engine's whole main thread stops with it — sampled while stuck, 100% of the main thread's
  // time was a timer callback sitting in `write()`. Every agent call timed out, the page stopped
  // painting, and the user saw the board grey out and stop taking input.
  //
  // Nothing upstream could see it coming. The backpressure counter only counts whole frames,
  // which go through the worker; a patch never waits for anything, so it is never dropped and
  // never counted. Declining here hands the damage to the whole-frame path, which is paced to
  // the frame rate and drops rather than blocks when the terminal falls behind.
  //
  // The limit is a budget (patch-budget.cjs) rather than a flat cap: what blocked the thread was a
  // STREAM of large patches, and a flat 64KB sent every larger single one — the command palette
  // opening, its selection moving — to the whole-frame path, a 20MB frame for a corner of the pane.
  if (!immediatePatchBudget.allows(png.length)) return false;
  const patchEncoded = frameProbeMark();

  const id = takeNextPatchId(frames);
  // Every pool id is waiting on the frame in flight; the damage goes out as a whole frame.
  if (id === null) return false;
  const { header, prefix, suffix, cells = "" } = patchPlacementSequence(id, geometry.place, frames);
  // The id may still hold an older patch from a previous cycle through the pool.
  writeGfx(`a=d,d=I,i=${id},q=2`, "");
  const encoded = png.toString("base64");
  writeGfxChunked(header, encoded, prefix, suffix, cells);
  immediatePatchBudget.note(png.length);
  frames.patchWireBytes += encoded.length + header.length;
  frameProbeRecord("patch", {
    // No `pace`: a patch deliberately bypasses the pacer, which is the whole reason it
    // exists. `patch` is the crop+encode, `transfer` the base64 and escape-sequence write.
    patch: frameProbeMs(patchStarted, patchEncoded),
    transfer: frameProbeMs(patchEncoded, frameProbeMark()),
    total: frameProbeMs(patchStarted, frameProbeMark()),
  }, png.length);
  notePatch(frames, id, damage, geometry.place);
  inputTrace.mark("frame", { kind: "patch", bytes: png.length });
  record.frames.patches += 1;
  const patchFramesSent = record.frames.patches;
  if (patchFramesSent <= 12) {
    console.error(`tweb: patch sent #${patchFramesSent} `
      + `cells=${geometry.place.cols}x${geometry.place.rows}`
      + `@${geometry.place.col},${geometry.place.row} bytes=${png.length}`);
  }
  return true;
}

// A patch through shared memory: the crop's raw pixels go into an object and only its name goes
// over the tty.
//
// What this removes is everything that kept patches small. The PNG path pays a SYNCHRONOUS
// `toPNG()` on this thread that scales with area (patch-geometry.cjs: p90 24ms at the 0.2 limit,
// 422ms at 0.85), and then writes the base64 inline — the 360-430KB whiteboard patches that
// blocked this thread in `write()` (see `immediatePatchBudget`). Here the cost is the crop's
// copy plus one more copy into the mapping, and the tty sees a few dozen bytes, so neither the
// encode nor the byte cap applies. The area limit is left as it is: raising it is a separate,
// measured change.
//
// Returns false when the shm write failed, and the caller carries on down the PNG path with the
// same geometry, so a broken shm costs a frame's worth of speed and never the patch.
function sendShmPatch(image, damage, geometry, frames, record, patchStarted) {
  let bitmap;
  const name = nextShmPatchName(frames);
  try {
    bitmap = image.crop(geometry.crop).toBitmap();
    // `s=`/`v=` are taken from the crop rect, so a bitmap of any other size would be read with the
    // wrong stride — a sheared patch rather than an error. The PNG path carries its own size.
    if (bitmap.length !== geometry.crop.width * geometry.crop.height * 4) return false;
    shmAddon.writeShmFrame(name, bitmap, true);
  } catch (error) {
    noteShmFrameResult({ shmError: `patch: ${error.message}` }, frames);
    return false;
  }
  const patchEncoded = frameProbeMark();
  const id = takeNextPatchId(frames);
  if (id === null) return false;
  const { width, height } = geometry.crop;
  const { header, prefix, suffix, cells = "" } = patchPlacementSequence(id, geometry.place, frames,
    `f=32,s=${width},v=${height},t=s`);
  writeGfx(`a=d,d=I,i=${id},q=2`, "");
  writeGfxChunked(header, Buffer.from(name).toString("base64"), prefix, suffix, cells);
  frameProbeRecord("patch", {
    patch: frameProbeMs(patchStarted, patchEncoded),
    transfer: frameProbeMs(patchEncoded, frameProbeMark()),
    total: frameProbeMs(patchStarted, frameProbeMark()),
  }, bitmap.length);
  notePatch(frames, id, damage, geometry.place);
  inputTrace.mark("frame", { kind: "patch", bytes: bitmap.length, medium: "shm" });
  record.frames.patches += 1;
  frames.shmPatches += 1;
  if (record.frames.patches <= 12) {
    console.error(`tweb: patch sent #${record.frames.patches} shm `
      + `cells=${geometry.place.cols}x${geometry.place.rows}`
      + `@${geometry.place.col},${geometry.place.row} bytes=${bitmap.length}`);
  }
  return true;
}

function transferFrame(pixels, generation, format = "png", size = null, probe = null) {
  if (currentFrames().pendingImageDelete) deletePlacement();
  // Patches on screen are NOT deleted here. They describe damage this frame already contains,
  // but this frame reaches the terminal only when the worker is done with it — over SSH that is
  // the whole inline transfer later — and deleting them now bared the stale pixels underneath
  // for all of that time. They are retired in the same write that places the new frame
  // (`handleGfxWorkerReady`).
  const seq = retirePatchesOnPlace(currentFrames());
  // c=/r= make the terminal scale the image into the pane's cell box, so a frame
  // whose pixel size no longer matches still covers exactly the pane. The id is filled in at
  // dispatch, where it is chosen; `f=` is left to the worker, which knows whether it is writing
  // a PNG or raw pixels.
  // In placeholder mode the same command also makes the virtual placement (`U=1`), measured on
  // Ghostty 1.4 to draw under cells already in the grid; the cells follow when it is placed.
  // No z for a placeholder: the image IS the cell's content, so a z below the text drew the
  // placeholder glyph's own fallback over it (measured, Ghostty 1.4: the page came out as rows of
  // boxes). The cursor and the IME preedit `imageZ` exists for are drawn over cell content anyway.
  const placeholder = usesPlaceholders();
  const header = `a=T,${placeholder ? "U=1," : ""}i=${WHOLE_FRAME_ID},p=${PLACEMENT_ID},C=1,`
    + `c=${currentFrames().cells.cols},r=${currentFrames().cells.rows}`
    + (imageZ === 0 || placeholder ? "" : `,z=${imageZ}`);
  queueGfxFrame(pixels, format === "raw" ? header : `${header},f=100`, generation, format, size,
    currentFrames(), seq);
  inputTrace.mark("frame", { kind: "whole", format });
  currentPane().frames.whole += 1;
  // Only the first few: enough to see when a page actually reached the pane, which
  // is what separates "the engine is behind" from "the site is slow", and quiet
  // after that.
  if (currentFrames().framesSentCount < 12) {
    console.error(`tweb: frame sent #${++currentFrames().framesSentCount} ${format}`);
  }
  currentFrames().lastFrameSentAt = Date.now();
  if (probe) {
    const handedOff = frameProbeMark();
    frameProbeRecord("whole", {
      // Zero when the frame went out through the `immediate` path rather than the pacer:
      // a genuine zero, not a missing reading.
      pace: probe.queuedAt ? frameProbeMs(probe.queuedAt, probe.flushed) : 0,
      bitmap: frameProbeMs(probe.flushed, probe.encoded),
      transfer: frameProbeMs(probe.encoded, handedOff),
      total: frameProbeMs(probe.queuedAt || probe.flushed, handedOff),
    }, pixels.length);
  }
}

function sendFrameNow(image, generation, queuedAt = 0n) {
  if (!currentPane().visible || generation !== currentFrames().generation || !image || image.isEmpty()) return;
  const viewport = currentFrames().viewport;
  const size = image.getSize();
  const expected = viewport && renderedFrameSize(viewport);
  if (!expected || size.width !== expected.width || size.height !== expected.height) return;
  // The wait ended when this ran, not when the timer was set: a busy main thread delays the
  // callback past its delay, and `pace` is the honest place for that — the frame was waiting.
  const flushed = frameProbeMark();
  try {
    // Raw pixels skip the encode entirely; the worker swaps the channels and writes the
    // file. `toBitmap` hands back an owned copy, which is what the worker needs anyway —
    // the view `getBitmap` returns belongs to the frame and cannot be transferred.
    if (rawFramesEnabled) {
      const bitmap = image.toBitmap();
      currentFrames().imageTransferred = true;
      transferFrame(bitmap, generation, "raw", size, { flushed, encoded: frameProbeMark(), queuedAt });
      return;
    }
    if (workerPngFrames) {
      const bitmap = image.toBitmap();
      currentFrames().imageTransferred = true;
      transferFrame(bitmap, generation, "bgra", size, { flushed, encoded: frameProbeMark(), queuedAt });
      return;
    }
    // Hand the base64 conversion and the terminal write off to a worker once the PNG exists.
    // Even under stdout backpressure, the Electron main thread and keyboard input keep going.
    const png = image.toPNG();
    currentFrames().imageTransferred = true;
    transferFrame(png, generation, "png", size, { flushed, encoded: frameProbeMark(), queuedAt });
  } catch (error) {
    console.error(`tweb: frame encode failed: ${error.message}`);
  }
}

function flushPendingFrame() {
  currentFrames().pendingFrameTimer = null;
  const frame = currentFrames().pendingFrame;
  currentFrames().pendingFrame = null;
  if (!frame || frame.tab !== currentWindows().win || frame.generation !== currentFrames().generation || !currentPane().visible) return;
  sendFrameNow(frame.image, frame.generation, frame.queuedAt);
}

function queueFrame(tab, image, immediate = false, dirty = null) {
  const generation = currentFrames().generation;
  const viewport = currentFrames().viewport;
  let size = image?.getSize();
  const expected = viewport && renderedFrameSize(viewport);
  // A popup cannot be made the pane's size (see `popupTabs`), so its frame is scaled to it. Not
  // as a patch: the damage rect is in the popup's pixels.
  if (expected && size && popupTabs.has(tab) && !image.isEmpty()
    && (size.width !== expected.width || size.height !== expected.height)) {
    image = image.resize({ width: expected.width, height: expected.height, quality: "good" });
    size = image.getSize();
    dirty = null;
  }
  if (!expected || !size || size.width !== expected.width || size.height !== expected.height) {
    if (debugLogging) {
      console.error(`tweb: frame dropped got=${size?.width}x${size?.height}`
        + ` want=${expected?.width}x${expected?.height}`);
    }
    return;
  }
  // The frame cache always takes the whole image, patch or not: a visibility repaint
  // re-places a complete frame, and a crop would leave it with a fragment of the page.
  //
  // Only the active tab's frame is kept. A NativeImage of a 2880x1800 frame is 20.7MB
  // (DETAIL.md 8.1), so caching every tab put N x that in the main process for the life of
  // the window — against DESIGN.md 6.5, which gates on a hidden page's buffers converging
  // to zero. Nothing reads a background tab's frame: `repaintActiveTab` only ever asks for
  // `soleWindows.win`, and `activateTab` calls `invalidate()`, so a switched-to tab paints fresh either
  // way. Dropping the entry is what makes it converge. The exception is a Chrome-engine tab, whose
  // frame `activateTab` keeps and re-places while the fresh capture is on its way; a hidden pane
  // still clears every entry (`updatePaintingState`).
  if (tab === currentWindows().win) tabFrames.set(tab, { image, generation });
  else tabFrames.delete(tab);
  if (tab !== currentWindows().win || !currentPane().visible) return;
  // Small damage goes out immediately as a patch instead of waiting for the frame
  // interval — the wait exists to pace whole-frame encodes, and a patch costs a
  // thousandth of one. A caret keeping up with the keyboard is the whole point.
  // Not for a transparent tab: a clear pixel in a patch shows the stale base frame beneath it.
  if (dirty && !transparentTabs.has(tab) && !currentFrames().pendingFrameTimer
    && sendPatch(image, dirty, generation)) {
    currentFrames().lastFrameSentAt = Date.now();
    return;
  }
  currentFrames().pendingFrame = { tab, image, generation, queuedAt: frameProbeMark() };
  if (currentFrames().pendingFrameTimer) return;
  const elapsed = Date.now() - currentFrames().lastFrameSentAt;
  const delay = immediate ? 0 : Math.max(0, sendIntervalMs() - elapsed);
  currentFrames().pendingFrameTimer = setTimeout(flushPendingFrame, delay);
}

function repaintActiveTab() {
  if (!currentPane().visible || !currentWindows().win || currentWindows().win.isDestroyed()) return;
  // A floating page is in its OS window, and the pane shows the float badge instead. Re-placing
  // the cached frame here, on a reveal, covered the badge with the page as it was before it
  // floated; the badge is redrawn instead, so switching back to the window still says where the
  // page went.
  if (inputState().floating) {
    writeFloatStatus();
    return;
  }
  const frame = tabFrames.get(currentWindows().win);
  if (frame && frame.generation === currentFrames().generation && !frame.image.isEmpty()) {
    queueFrame(currentWindows().win, frame.image, true);
    if (debugLogging) console.error("tweb: visibility repaint");
    return;
  }
  currentWindows().win.webContents.invalidate();
}

// --- viewport size query ---

function parseViewport(value) {
  if (!value) return null;
  const parts = value.trim().split(/[ ,]+/).map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isFinite(part) || part <= 0)) {
    return null;
  }
  const [cols, rows, width, height] = parts.map(Math.round);
  return { cols, rows, width, height };
}

function queryTmuxViewport() {
  if (!ownTmuxPane) return null;
  try {
    const { execFileSync } = require("node:child_process");
    const out = execFileSync(
      "tmux",
      [
        "display-message",
        "-p",
        "-t",
        ownTmuxPane,
        "#{pane_width} #{pane_height} #{client_cell_width} #{client_cell_height}",
      ],
      { encoding: "utf8", timeout: 1000 }
    );
    const [cols, rows, cellWidth, cellHeight] = out.trim().split(/\s+/).map(Number);
    if (cols > 0 && rows > 0 && cellWidth > 0 && cellHeight > 0) {
      return {
        cols,
        rows,
        width: Math.round(cols * cellWidth),
        height: Math.round(rows * cellHeight),
      };
    }
  } catch (e) {}
  return null;
}

// Prefer tmux's pane cell count and Ghostty's client cell pixel size above everything else.
function queryViewportSize() {
  return parseViewport(process.env.TWEB_VIEWPORT)
    || queryTmuxViewport()
    || currentFrames().viewport
    || { cols: 80, rows: 24, width: 640, height: 384 };
}


// --- browser window ---

function errorPage(url, code, description) {
  const html = `<!doctype html><meta charset="utf-8"><style>
    :root{color-scheme:light dark}body{font:16px system-ui;margin:3rem;line-height:1.5}
    code{overflow-wrap:anywhere}small{opacity:.7}
  </style><h1>Can't open this page</h1><p><code>${escapeHtml(url)}</code></p>
  <p>${escapeHtml(description)} <small>(${code})</small></p>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/// How a Chrome this process starts is launched: forced to the scale a tab at the default zoom is
/// emulated at (see cdp/engine.cjs `start`), so the two cannot disagree on where a click lands.
function chromeStartOptions() {
  return {
    scaleFactor: renderScaleFactor(),
    browserScaleFactor: renderScaleFactor() * defaultZoomFactor(),
  };
}

function renderScaleFactor() {
  if (Number.isFinite(configuredDeviceScaleFactor)) {
    return Math.min(3, Math.max(1, configuredDeviceScaleFactor));
  }
  return Math.min(3, Math.max(1, screen.getPrimaryDisplay().scaleFactor || 1));
}

function logicalContentSize(vp) {
  // The tmux/Ghostty viewport is in device pixels while BrowserWindow sizes are DIPs.
  // Divide the CSS size by the scale, but render the offscreen output at that same scale so the
  // final bitmap lands as close as possible to the pane's real pixel size.
  const scaleFactor = renderScaleFactor();
  const pixels = layoutPixels(vp, scaleFactor);
  return {
    width: Math.max(1, Math.round(pixels.width / scaleFactor)),
    height: Math.max(1, Math.round(pixels.height / scaleFactor)),
  };
}

function renderedFrameSize(vp) {
  const logical = logicalContentSize(vp);
  const scaleFactor = renderScaleFactor();
  return {
    width: Math.max(1, Math.round(logical.width * scaleFactor)),
    height: Math.max(1, Math.round(logical.height * scaleFactor)),
  };
}

// Tabs Electron made for an opener (`did-create-window`), and the size each one really has.
//
// WHY. Under Electron 43 an offscreen popup never changes size after it is created — measured
// in plain Electron: `setContentSize`, `setSize`, `setBounds`, `setContentBounds`, a page-side
// `resizeTo` and `createWindow` all leave the renderer at its first size, while the same calls
// resize an ordinary offscreen window. And a popup opened BY a popup paints at deviceScaleFactor
// 1 whatever it was created with: popups take their opener's construction-time factor, and a
// popup has none recorded. Measured with the root at 3: depth 1 painted at 3, depth 2 and 3 at 1.
// So a popup's frames stop matching the pane after any pane resize, and a second-level popup's
// never match at all — `queueFrame` dropped every one and the tab was blank. Multicampus opens
// its course player that way (home -> "Learning Home" -> "Learning Page").
//
// Since the popup cannot be resized, its frames are scaled to the pane instead, and input is
// mapped onto the size the popup really has.
//
// Worse than a stuck size: a popup whose first page is on its opener's site has no size at all
// and never paints (0x0, `paint` silent) until it leaves that first document. Naver Pay's
// password keypad opens that way. `loadPopupOverFreshDocument` covers it; the measurements are
// in popup-fresh-document.cjs.
const popupTabs = new WeakSet();
const popupWindowSizes = new WeakMap();

/// The window size, in DIPs, that input points and per-cell distances are measured against for
/// `tab`: the pane's logical size, or for a popup the size it was stuck at.
function tabLogicalSize(tab, vp) {
  return (tab && popupWindowSizes.get(tab)) || logicalContentSize(vp);
}

/// Loads a same-site popup's first page over a committed `about:blank` instead of over the
/// initial empty document, so the page gets a widget that paints (see popup-fresh-document.cjs).
///
/// Armed from `did-create-window`, which Electron emits before the popup's first navigation
/// starts. That navigation is stopped in `will-frame-navigate` and issued again from
/// `about:blank` with the same referrer, so the page is fetched once. The `about:blank` load can
/// lose a race with the cancelled navigation, hence `retryLoad`. The `about:blank` entry is
/// dropped from the popup's history once the page commits, or Back would land on it.
function loadPopupOverFreshDocument(child, { url, referrer }) {
  const contents = child.webContents;
  const intercept = (event) => {
    if (!event.isMainFrame || event.isSameDocument) return;
    contents.off("will-frame-navigate", intercept);
    // Not the page `window.open` asked for: the opener navigated the popup elsewhere before it
    // loaded, and that navigation may carry a body this cannot replay.
    if (event.url !== url) return;
    event.preventDefault();
    if (debugLogging) console.error(`tweb: popup first load over a fresh document ${url}`);
    const options = referrer && referrer.url ? { httpReferrer: referrer } : {};
    retryLoad(() => contents.loadURL("about:blank"), { gone: () => contents.isDestroyed() })
      .then(() => {
        if (contents.isDestroyed()) return undefined;
        contents.once("did-navigate", () => {
          try {
            const history = contents.navigationHistory;
            if (history.length() > 1 && history.getEntryAtIndex(0)?.url === "about:blank") {
              history.removeEntryAtIndex(0);
            }
          } catch (error) {
            if (debugLogging) console.error(`tweb: popup history trim failed: ${error.message}`);
          }
        });
        return contents.loadURL(url, options);
      })
      .catch((error) => {
        // ERR_ABORTED here is the page moving on (a client-side redirect) before its load ended.
        if (debugLogging) console.error(`tweb: popup fresh load: ${error.message}`);
      });
  };
  contents.on("will-frame-navigate", intercept);
}

/// Records the size a popup's renderer really has. `outerWidth` is the frameless window's size in
/// DIPs, which is what `sendInputEvent` takes; `getContentSize()` reports what was last asked for.
async function measurePopupSize(tab) {
  if (!tab || tab.isDestroyed() || !popupTabs.has(tab)) return;
  let size;
  try {
    size = await tab.webContents.executeJavaScript("[outerWidth, outerHeight]", true);
  } catch (error) {
    if (debugLogging) console.error(`tweb: popup size probe failed: ${error.message}`);
    return;
  }
  const [width, height] = (size || []).map(Number);
  if (tab.isDestroyed() || !(width > 0) || !(height > 0)) return;
  const known = popupWindowSizes.get(tab);
  if (known && known.width === width && known.height === height) return;
  popupWindowSizes.set(tab, { width, height });
  if (debugLogging) console.error(`tweb: popup window is ${width}x${height}`);
  if (tab === currentWindows().win) withPaneScope(tabPanes.get(tab), () => {
    broadcastCellMetrics(tab);
    reparkTerminalCaret();
  });
}

// `engine` is the page engine the tab runs on (cdp/backend.cjs); the pane's own when not given.
function browserWindowOptions(vp = currentFrames().viewport || queryViewportSize(), engine = pageBackend.kind) {
  const logical = logicalContentSize(vp);
  return {
    ...transparentWindowOptions(newTabsTransparent(engine)),
    twebEngine: engine,
    width: logical.width,
    height: logical.height,
    useContentSize: true,
    x: -10_000,
    y: -10_000,
    show: false,
    opacity: 0,
    paintWhenInitiallyHidden: true,
    frame: false,
    focusable: false,
    skipTaskbar: true,
    resizable: false,
    fullscreenable: false,
    enableLargerThanScreen: true,
    webPreferences: {
      offscreen: { deviceScaleFactor: renderScaleFactor() },
      // The window is hidden by design — that is how the pane keeps it off the
      // screen — and Chromium throttles a hidden window's timers and rendering as
      // if it were a background tab. The pane *is* the foreground here.
      backgroundThrottling: false,
      preload: path.join(__dirname, "preload.cjs"),
      devTools: false,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: true,
      contextIsolation: true,
    },
  };
}

// What a tab is showing, as the user should read it. A tab being made — the first load not committed,
// or a tab an engine move is building — reports "" or about:blank from `getURL()`, and that went
// into the tab list, the pane title and the agent's `tabs` as a page nobody opened. The URL it was
// asked to load is what it is about to show.
function tabUrl(tab) {
  if (!tab || tab.isDestroyed()) return "";
  const shown = tab.webContents.getURL();
  if (shown && shown !== "about:blank") return shown;
  const asked = tabSessionUrls.get(tab);
  return asked && asked !== "about:blank" ? asked : shown || "";
}

// For lists: a start page is its data: URL underneath, a screenful of escaped HTML in a tab list.
function tabDisplayUrl(tab) {
  const url = tabUrl(tab);
  return isStartPage(url) ? "tweb:start" : url;
}

function tabTitle(tab) {
  if (!tab || tab.isDestroyed()) return "";
  const title = tab.webContents.getTitle();
  const url = tabUrl(tab);
  if (title && title !== "about:blank") return title;
  if (isStartPage(url)) return "TWeb";
  return url || "New tab";
}

function tabLabel(tab, index) {
  const title = tabTitle(tab);
  return `${index + 1}/${currentWindows().tabs.length} ${title}`;
}

// Two browser panes split into ONE tmux window used to hash to one session file and
// silently overwrite each other's tabs. Each engine now claims a per-window slot and
// keys on it; see window-session.cjs for why a slot rather than the pane id, and for
// the guarantee that slot 0 still hashes exactly as the old key did.
//
// Not gated on TWEB_RESTORE_SESSION: a pane given a URL never restores but still SAVES,
// and it needs its own file to save into just as much.
function resolveWindowSessionPaths() {
  const directory = path.join(app.getPath("userData"), "window-sessions");
  readWindowName(sess().identity);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (debugLogging) console.error(`tweb: window session dir failed: ${error.message}`);
  }
  const claim = claimWindowSessionSlot({
    identity: sess().identity,
    directory,
    pid: process.pid,
    // THIS pane's id, not the process's. `ownTmuxPane` is null in a host, and the claim uses the
    // pane id to tell "my own claim" from "another pane's" — so passing null would make every
    // hosted pane in one window look like the same claimant.
    paneId: currentPane().paneId,
    now: Date.now(),
    io: {
      readClaim: (file) => {
        try {
          return readFileSync(file, "utf8");
        } catch (_) {
          return null;
        }
      },
      // "wx" is the whole arbitration: the create fails rather than truncating when
      // another engine got there first, so two panes cannot both believe they claimed.
      createClaim: (file, text) => {
        try {
          writeFileSync(file, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
          return true;
        } catch (_) {
          return false;
        }
      },
      removeClaim: (file) => {
        try { unlinkSync(file); } catch {}
      },
      isAlive: processAlive,
      // A per-pane engine has one pane, and it is the one asking.
      paneAttached: hostedRuntime
        ? (paneId) => paneRegistry.list().some((record) => record.paneId === paneId)
        : null,
    },
  });
  if (!claim) return;
  sess().path = path.join(directory, `${claim.keys.primary}.json`);
  sess().stablePath = claim.keys.stable
    ? path.join(directory, `${claim.keys.stable}.json`)
    : null;
  sess().legacyPath = claim.keys.legacy
    ? path.join(directory, `${claim.keys.legacy}.json`)
    : null;
  sess().namedPath = claim.keys.named
    ? path.join(directory, `${claim.keys.named}.json`)
    : null;
  sess().slot = claim.slot;
  sess().claimPath = claim.claimPath;
  if (debugLogging) {
    console.error(`tweb: window session slot ${claim.slot} (claimed=${claim.claimed})`);
  }
}

// The window's name and whether tmux chose it, for the name key (`windowSessionKeys`). Asked here
// rather than carried in the identity so a hosted pane's SESSION line and the per-pane probe stay
// as they are; one tmux call at attach.
function readWindowName(identity) {
  if (!identity?.paneId) return;
  try {
    const [name, automatic] = execFileSync(
      "tmux",
      ["-S", identity.socketPath, "display-message", "-p", "-t", identity.paneId, "#{window_name}\t#{automatic-rename}"],
      { encoding: "utf8", timeout: 1000 }
    ).replace(/\n$/, "").split("\t");
    identity.windowName = name || null;
    identity.windowNameAutomatic = automatic !== "0";
  } catch (error) {
    if (debugLogging) console.error(`tweb: window name lookup failed: ${error.message}`);
  }
}

// A window renamed while the pane runs — `rca:#3557 calls-prod` became `rca-us1` — saves under its
// new name from the next save on. Asynchronous: saves follow every navigation and tab switch.
function refreshWindowName(done) {
  const identity = sess().identity;
  const scope = currentPane();
  if (!identity?.paneId || !sess().path) {
    done();
    return;
  }
  execFile(
    "tmux",
    ["-S", identity.socketPath, "display-message", "-p", "-t", identity.paneId, "#{window_name}\t#{automatic-rename}"],
    { encoding: "utf8", timeout: 1000 },
    (error, stdout) => withPaneScope(scope, () => {
      if (!error) {
        const [name, automatic] = String(stdout).replace(/\n$/, "").split("\t");
        identity.windowName = name || null;
        identity.windowNameAutomatic = automatic !== "0";
        const named = windowSessionKeys(identity, sess().slot || 0)?.named;
        sess().namedPath = named ? path.join(path.dirname(sess().path), `${named}.json`) : null;
      }
      done();
    })
  );
}

// The claim file is deleted only by the process named in it, and only on a clean exit.
// A SIGKILLed engine leaves its claim behind, which costs nothing: the next pane in that
// window reads it, finds the pid gone, and takes the slot over. Deleting a claim we do
// not own is the one thing that could hand a LIVE pane's session to a second pane, so
// the pid check is not optional.
function releaseWindowSessionClaim() {
  if (!sess().claimPath) return;
  const claimPath = sess().claimPath;
  sess().claimPath = null;
  try {
    // The pane as well as the pid: a host has N panes on one pid, and releasing by pid alone would
    // let one pane delete a sibling's claim while that pane is still saving into the slot.
    const claimPane = currentPane().paneId;
    if (!claimIsReleasable(readFileSync(claimPath, "utf8"), process.pid, claimPane)) return;
    unlinkSync(claimPath);
  } catch (error) {
    if (error.code !== "ENOENT" && debugLogging) {
      console.error(`tweb: window session claim release failed: ${error.message}`);
    }
  }
}

// Saved under both keys (see `windowSessionKeys`): the window id for this tmux server's lifetime,
// the window index for after a server restart.
function writeWindowSessionState(state) {
  if (!sess().path || !state) return;
  for (const target of [sess().stablePath, sess().namedPath, sess().path]) {
    if (!target) continue;
    const temporaryPath = `${target}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(temporaryPath, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(temporaryPath, target);
    } catch (error) {
      try { unlinkSync(temporaryPath); } catch {}
      if (debugLogging) console.error(`tweb: window session save failed: ${error.message}`);
    }
  }
}

function readWindowSession({ opening = false } = {}) {
  if ((!sess().restore && !opening) || !sess().path) return null;
  // The window id first: within one tmux server it cannot belong to another window, while the
  // index may have been another window's before a renumber. Then the name, which a window opened
  // again or a server restart keeps; the index last.
  for (const candidate of [sess().stablePath, sess().namedPath, sess().path, sess().legacyPath]) {
    if (!candidate) continue;
    try {
      const session = normalizeWindowSession(
        JSON.parse(readFileSync(candidate, "utf8")),
        defaultZoomFactor()
      );
      if (!session) continue;
      if (candidate !== sess().stablePath) {
        // Found only under an older key: written under the current ones now.
        writeWindowSessionState({ version: 1, ...session });
        if (debugLogging) console.error(`tweb: window session restored from ${path.basename(candidate)}`);
      }
      return session;
    } catch (error) {
      if (error.code !== "ENOENT" && debugLogging) {
        console.error(`tweb: window session restore failed: ${error.message}`);
      }
    }
  }
  return null;
}

function writeWindowSession() {
  if (!sess().path || currentWindows().tabs.length === 0) return;
  const state = windowSessionForSave(currentWindows().tabs.flatMap((tab) => {
    if (tab.isDestroyed()) return [];
    return [{
      url: tabSessionUrls.get(tab) || tab.webContents.getURL(),
      zoom: tabZoomFactors.get(tab) ?? defaultZoomFactor(),
      engine: tabEngine(tab),
      popup: popupTabs.has(tab),
    }];
  }), currentWindows().activeTabIndex, defaultZoomFactor());
  // A bare startup used to replace the last useful session with about:blank
  // after 100 ms. Preserve the existing file until a real page commits.
  writeWindowSessionState(state);
}

// Per pane. One timer for the whole engine let pane B's save cancel pane A's, and the callback ran
// outside any pane's scope, so in a host it saved the first pane's tabs instead.
function scheduleWindowSessionSave() {
  if (!sess().path || quitting) return;
  const state = sess();
  if (state.saveTimer) clearTimeout(state.saveTimer);
  const scope = currentPane();
  state.saveTimer = setTimeout(() => {
    state.saveTimer = null;
    withPaneScope(scope, () => refreshWindowName(() => {
      if (!quitting) writeWindowSession();
    }));
  }, 100);
  state.saveTimer.unref();
}

// What a pane leaves behind when it goes: its tabs saved as they are now, not as of the last
// debounced save, and its slot handed back so the next tweb in that window gets this list.
function settleWindowSession() {
  const state = sess();
  if (state.saveTimer) {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
  }
  writeWindowSession();
  releaseWindowSessionClaim();
}

function updatePaneTitle() {
  if (!ownTmuxPane) return;
  // The pane title is the one place tmux itself shows what a pane is doing —
  // `tmux list-panes`, the status line, and `#{pane_title}` all read it. So it
  // carries the state the user needs to see without switching to the pane:
  //
  //   tweb              — a page is loaded
  //   tweb:blank        — about:blank, no page yet
  //   tweb:float        — floating mode, page in an OS window
  //   tweb:fullscreen   — floating + fullscreen on another monitor
  //
  // Tab state belongs to this pane's in-page badge. Putting it in tmux's pane
  // title makes one active pane look like the state of the whole window.
  let label = "tweb";
  const tab = currentWindows().win;
  if (tab && !tab.isDestroyed()) {
    const url = tab.webContents.getURL();
    if (!url || url === "about:blank") {
      label = "tweb:blank";
    } else if (fullscreenFloat) {
      label = "tweb:fullscreen";
    } else if (inputState().floating) {
      label = "tweb:float";
    }
  }
  execFile("tmux", ["select-pane", "-t", ownTmuxPane, "-T", label], () => {});
}

function restorePaneTitle() {
  if (!ownTmuxPane || originalPaneTitle === null) return;
  try {
    execFileSync(
      "tmux",
      ["select-pane", "-t", ownTmuxPane, "-T", originalPaneTitle],
      { timeout: 1000, stdio: "ignore" }
    );
  } catch (e) {}
}

// The single place a tab's offscreen window is reconciled against what the pane shows.
// Painting was already decided here; the surface size is decided here too, because the
// two answer the same question and splitting them is how they drift.
//
// Measured (Electron 43.2.0, 1440x900 @dsf2, gpu-process phys_footprint): a background
// window costs ~70MB of GPU surface and `stopPainting` gives back only ~7MB of it. The
// surface itself is what holds the memory, so a tab that cannot put a pixel on screen
// collapses its surface instead — see electron/surface-policy.cjs for why the collapsed
// size keeps the full width.
function updatePaintingState() {
  // A hidden pane keeps nothing to redraw with. The cached frame is a 20.7MB decoded
  // NativeImage (DETAIL.md 8.1) held in the main process, and DESIGN.md 6.5 gates on a
  // hidden page's buffers converging to zero — so it goes, and the reveal below repaints
  // instead of re-placing. `repaintActiveTab` already falls back to `invalidate()` when
  // the cache is empty, which is the same path a resize generation bump takes.
  if (!currentPane().visible) tabFrames.clear();
  const held = surfaceHeldForAgent();
  const isActiveTab = (tab) => tab === currentWindows().win;
  for (const tab of currentWindows().tabs) {
    if (tab.isDestroyed()) continue;
    // Floating applies to the active tab only — `inputState().floating` is a pane-level
    // toggle, and passing it for every tab opened a display window per tab. A non-active
    // tab has no viewer and no user looking at it, so it paints only when the pane is visible.
    const floating = isActiveTab(tab) && inputState().floating;
    // A float is laid out at its viewer's size, not the pane's: the watchdog runs every second
    // and would otherwise resize the tab back to the pane, and the viewer stretches whatever
    // frame it gets over its whole window. See `floatingLayoutSize`.
    const paneSize = logicalContentSize(currentViewport());
    const logical = floating ? floatingLayoutSize({
      fullscreen: fullscreenFloat ? fullscreenSize : null,
      viewer: viewerContentSize(tab),
      pane: paneSize,
    }) : paneSize;
    const plan = surfacePlan(isActiveTab(tab), currentPane().visible, logical, held, floating, keepsSizeInStandby(tab));
    tab.webContents.setBackgroundThrottling(plan.backgroundThrottling);
    const tabRate = plan.painting ? paintRate(currentWindows()) : 1;
    tab.webContents.setFrameRate(tabRate);
    if (tab === currentWindows().win) currentWindows().appliedPaintRate = tabRate;
    // A floating tab's audio should keep playing — the display window's viewer draws
    // frames on a canvas, but the page's audio comes from the same webContents,
    // and the user expects to hear it while watching the floating window. Do not
    // mute it here; the pane is not visible, so it does not emit sound on its own.
    applySurfacePlan(tab, plan);
    // Read before write, like the resize above: `startPainting()` on a tab that is
    // already painting *provokes a paint*, and this reconciler runs every second, so
    // re-issuing it billed a static idle page one whole frame per second — 5.18MB of
    // raw pixels written to disk each time. See `paintingTransition` for the numbers.
    const transition = paintingTransition(plan.painting, readIsPainting(tab.webContents));
    if (transition === "start") tab.webContents.startPainting();
    else if (transition === "stop") tab.webContents.stopPainting();
  }
}

// `isPainting` is Electron 43 API, but the engine also runs against whatever the user
// has cached, so an older runtime must degrade to the unconditional call rather than
// throw inside the watchdog.
// Only an engine that pays for a collapsed surface on the way back (Chrome); see `surfacePlan`.
function keepsSizeInStandby(tab) {
  return capability(tab.webContents, "keepsSizeInStandby");
}

function readIsPainting(contents) {
  try {
    return typeof contents.isPainting === "function" ? contents.isPainting() : null;
  } catch (error) {
    void error;
    return null;
  }
}

function currentViewport() {
  return currentFrames().viewport || queryViewportSize();
}

// Resizing re-lays out the page, so the size is read before it is written. A tab whose
// surface grows back is repainted from scratch: the collapsed frames are a different size
// and `queueFrame` drops them, so nothing stale can survive the restore.
function applySurfacePlan(tab, plan) {
  // A floating tab is shown on the OS desktop as well as in the pane. The window that
  // shows it is NOT this tab's own window: an offscreen webContents composites into its
  // `paint` stream or onto a native surface, never both, so showing this one produced a
  // window reading "No content under offscreen mode". See float-display.cjs for the three
  // measurements that close off every variant of attaching it directly. Instead the frames
  // it is already painting are relayed to a plain viewer window, and the tab stays hidden —
  // which is exactly what keeps them coming.
  if (plan.floating) {
    if (!floatingTabs.has(tab)) {
      // Added BEFORE the window exists: the hidden-window watchdog runs every second and
      // `browser-window-created` fires inside the constructor, so a tab that is not yet
      // marked would be reconciled as an ordinary offscreen one in between.
      floatingTabs.add(tab);
      openDisplayWindow(tab, plan);
    }
    // Deliberately no early return: the offscreen surface still has to be reconciled. It is
    // the source of the frames the viewer draws, so a floating tab needs it at full size
    // rather than collapsed — `surfacePlan` already returns `painting: true` for one.
  } else if (floatingTabs.has(tab)) {
    // A tab that was floating and is no longer: the viewer goes away and the page is back
    // to Kitty graphics only. The webContents never moved, so nothing about the page —
    // history, scroll, form state — is affected by either direction of this toggle.
    // Focus restoration is handled by the caller (toggleFloat / closed handler), not here:
    // updatePaintingState also runs from the watchdog and resize paths, which must not
    // steal or restore focus.
    floatingTabs.delete(tab);
    closeDisplayWindow(tab);
    keepWindowHidden(tab);
  }
  // A fullscreen float's surface is deliberately smaller than the size the page is laid out at,
  // so the plan's size is the LAYOUT and this is the surface it asks for. Compared this way the
  // once-a-second reconciler leaves the compensated surface alone; comparing against the plan
  // directly had it resize back to 4x the monitor every tick.
  const compensating = plan.floating && fullscreenScale !== 1 && plan.height > 1;
  const wanted = compensating ? scaledSurfaceSize(plan, fullscreenScale) : { width: plan.width, height: plan.height };
  const size = tab.getContentSize();
  const current = { width: size[0], height: size[1] };
  if (!surfaceResizeNeeded(wanted, current)) return;
  // Recorded before the resize, and only for the tab that is this pane's active one: the
  // record's `logical` is the size a restore goes back to, and reading it off a collapsed
  // surface is how the agent API came back with innerHeight=1. The plan's size, not the
  // surface's — what a restore goes back to is the layout.
  if (tab === currentWindows().win) {
    recordSurface(currentPane(), { collapsed: plan.height <= 1, logical: { width: plan.width, height: plan.height } });
  }
  tab.setContentSize(wanted.width, wanted.height);
  // Chromium resets the zoom factor on a content resize, and a collapsed tab would come
  // back at 100% however the user had zoomed it. Through `effectiveZoomFactor` so a fullscreen
  // float's surface compensation survives the reconciler, which runs every second.
  const zoomFactor = effectiveZoomFactor(tab);
  if (tab.webContents.getZoomFactor() !== zoomFactor) tab.webContents.setZoomFactor(zoomFactor);
}

// === The agent's surface hold =======================================================
//
// #22 collapses a hidden pane's surface to width x 1 to give the GPU bytes back. That is
// right for the human — nobody is looking at the pane — and wrong for an agent, which
// drives a pane precisely because it does not need a human watching. At innerHeight=1 the
// page lays out with everything below the fold, so `snapshot` returned no refs and
// `screenshot` returned a two-pixel strip. Both *succeeded*, which is why it was invisible.
//
// A hold restores the surface for the length of one agent call. It is a refcount rather
// than a flag because calls overlap: `wait` polls for up to ten seconds while another
// command runs against the same pane. And it has a deadline, because a hold leaked by an
// exception would pin the surface open for the life of the process — undoing #22's gate
// for anyone who ever ran one agent command.
const AGENT_SURFACE_HOLD_TTL_MS = 30_000;

function surfaceHeldForAgent(windows = currentWindows()) {
  const state = surfaceHeld(windows, Date.now());
  // The watchdog tick that notices the expiry is also the one that collapses the surface again,
  // so a leak costs bytes for a bounded window rather than forever. Reported once: the count is
  // dropped with the report, so the next tick does not repeat the complaint.
  if (state.expired) {
    console.error(`tweb: agent surface hold expired with ${state.outstanding} outstanding`);
  }
  return state.held;
}

// Restore was measured at about a millisecond in #22, but a page that is still loading can
// take longer to produce its first frame at the new size. Bounded so a page that never
// paints costs the call a beat rather than hanging it.
const SURFACE_RESTORE_TIMEOUT_MS = 1500;
// How long the page may take to present a frame at the restored size before the first correctly
// sized paint is taken as it is. Short of SURFACE_RESTORE_TIMEOUT_MS, which also has to cover the
// paint that follows.
const SURFACE_PRESENT_TIMEOUT_MS = 700;

// A restored surface is not a restored layout. The compositor delivers a correctly sized
// frame within a millisecond or two, and the renderer takes ~380ms longer to lay the page
// out at that size — measured on a hidden pane, 13 of 30 `eval innerHeight` calls answered
// 1 while `awaitRestoredFrame` had already accepted a full-height frame. Waiting for the
// layout as well is what makes the hold mean what it says.
//
// The page's own backstop cannot cover a renderer that is gone: the script never runs, so
// the promise never settles and the hold would sit open until its 30s TTL. Measured on a
// SIGKILLed renderer, that turned a screenshot that used to fail in 1.5s into one that
// failed in 62s. Hence the race here, in a process that is definitely alive.
function awaitRestoredLayout(contents) {
  return Promise.race([
    contents.executeJavaScript(restoredLayoutScript(SURFACE_RESTORE_TIMEOUT_MS), true)
      .catch(() => "unreachable"),
    new Promise((resolve) =>
      setTimeout(() => resolve("unreachable"), SURFACE_RESTORE_TIMEOUT_MS + 250)),
  ]);
}

// Waiting on layout is not enough: `capturePage` reads the compositor, and a window that
// has just been resized and told to start painting has no frame in it yet — measured, the
// first screenshots after a restore failed with UnknownVizError while `innerHeight`
// already reported the full height. So the wait is for a paint at the restored size.
//
// The paint hands over the rendered page as a NativeImage, which is what `capturePage`
// would have gone back to the compositor for. Keeping it is both cheaper and steadier:
// asking the compositor again during the restore kept failing intermittently (2 of 6 runs)
// even after the frame had arrived.
//
// Not every paint at the restored size is the page as it is now. The first one arrives in a
// millisecond and is the compositor's cached frame from before the collapse, so a change the
// page made while the pane was hidden (an `eval`, a click) is not in it — and the hold closing
// right after meant the renderer never got to draw it, call after call. Paints are therefore
// ignored until the renderer has presented a frame of its own, and the repaint that is asked for
// after that is the one kept.
function awaitRestoredFrame(contents) {
  return new Promise((resolve) => {
    const expected = renderedFrameSize(currentViewport());
    let done = false;
    let presented = false;
    const finish = (image) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { contents.off("paint", onPaint); } catch (error) { void error; }
      resolve(image || null);
    };
    const onPaint = (_event, _dirty, image) => {
      if (acceptsRestoredPaint(image.getSize(), expected, presented)) finish(image);
    };
    const timer = setTimeout(() => {
      if (debugLogging) console.error("tweb: surface restore produced no frame in time");
      finish(null);
    }, SURFACE_RESTORE_TIMEOUT_MS);
    contents.on("paint", onPaint);
    // The page's own backstop is shorter than the overall deadline, so a page that never runs
    // animation frames still leaves time for the repaint below. An unreachable renderer never
    // answers, which the overall deadline covers.
    contents.executeJavaScript(presentedFrameScript(SURFACE_PRESENT_TIMEOUT_MS), true)
      .catch(() => "unreachable")
      .then(() => {
        presented = true;
        // A hidden pane sits at 1fps and has just had `startPainting` called on it, so left
        // alone the first frame could be a second away.
        if (!done) { try { contents.invalidate(); } catch (error) { void error; } }
      });
  });
}

/// Runs `body` with the active tab laid out at its real size, whatever the pane shows.
///
/// A visible pane already has its full surface, so this is a straight pass-through there
/// — the cost is paid only by the case that was broken. The hold is on THIS pane: one pane's
/// agent call must not restore another's surface, which would undo the collapse for every pane
/// at once rather than for the one being driven.
async function withAgentSurface(method, body, windows = currentWindows(), record = currentPane()) {
  const tab = windows.win;
  if (record.visible || !agentNeedsGeometry(method) || !tab || tab.isDestroyed()) {
    return body();
  }
  holdSurface(windows, Date.now(), AGENT_SURFACE_HOLD_TTL_MS);
  const contents = tab.webContents;
  try {
    updatePaintingState();
    // Layout first, then the frame: the frame kept for `screenshot` has to come from the
    // page as the rest of the call will read it, not from the moment before it reflowed.
    await awaitRestoredLayout(contents);
    // The frame the hold restored, for a screenshot to use instead of re-asking the compositor.
    windows.agentSurfaceFrame = await awaitRestoredFrame(contents);
    return await body();
  } finally {
    // Collapse again immediately rather than waiting for the watchdog's next tick: the
    // gate #22 added is "a hidden page's surface bytes converge to 0", and converging a
    // second late is fine while converging only on the next visit is not.
    //
    // `releaseSurface` keeps the frame until the LAST hold closes, so an overlapping call —
    // `wait` polling for ten seconds while a screenshot runs — is not left holding null and
    // falling back to the capturePage that was unreliable here.
    //
    // Except after input: the events are still queued when the call returns, and collapsing now
    // would hand them a one-pixel page (see `agentSendsInput`). The release waits for them.
    const release = () => { if (releaseSurface(windows)) updatePaintingState(); };
    if (agentSendsInput(method)) setTimeout(release, INPUT_SETTLE_MS);
    else release();
  }
}


// === tweb watch =======================================================================
//
// A person on another machine looks at the page this pane's agent drives, and can take the input
// for a while. See electron/watch-stream.cjs for why a watcher gets PNG frames of the active tab
// instead of this pane's terminal output.
//
// A watch is a second consumer of the active tab's paints, like the floating viewer's relay. It
// holds the pane's surface open for as long as it is connected: an unattended pane is hidden, and
// a hidden pane's surface is one pixel. The pane's own terminal output is unchanged — a hidden pane
// still writes nothing to its tty (`queueFrame` gates on `visible`), so the hold paints for the
// watcher alone.

let watchEncoder = null;
let watchEncodeSeq = 0;
const watchEncodes = new Map();

function watchEncoderWorker() {
  if (watchEncoder) return watchEncoder;
  const worker = new Worker(path.join(__dirname, "watch-encode-worker.cjs"));
  worker.on("message", (message) => {
    const done = watchEncodes.get(message.id);
    watchEncodes.delete(message.id);
    if (done) done(message);
  });
  worker.on("error", (error) => {
    console.error(`tweb: watch encoder failed: ${error.message}`);
    for (const done of watchEncodes.values()) done({ error: error.message });
    watchEncodes.clear();
    if (watchEncoder === worker) watchEncoder = null;
  });
  worker.unref();
  watchEncoder = worker;
  return worker;
}

function encodeWatchFrame(bitmap, width, height) {
  return new Promise((resolve) => {
    const id = ++watchEncodeSeq;
    watchEncodes.set(id, resolve);
    const buffer = bitmap.buffer.slice(bitmap.byteOffset, bitmap.byteOffset + bitmap.byteLength);
    watchEncoderWorker().postMessage({ id, bitmap: buffer, width, height }, [buffer]);
  });
}

let watchViewSequence = 0;
function nextWatchViewAt() {
  watchViewSequence += 1;
  return watchViewSequence;
}

// Lays the page out for the person watching, or back for the pane once nobody is (see
// `watchStream.personViewport`). The pane's own size keeps arriving in RESIZE lines meanwhile and is
// kept in `record.paneViewport`, so the pane gets it back exactly.
function refreshWatchViewport(record = currentPane()) {
  const frames = currentFrames();
  // While a person's layout is applied, `frames.viewport` is theirs and the pane's waits aside.
  const pane = record.watchViewport ? record.paneViewport : frames.viewport;
  const scale = renderScaleFactor();
  const panePixels = pane?.cols > 0 ? layoutPixels(pane, scale).width / pane.cols : 0;
  const cellPixels = panePixels > 0 ? panePixels : 8 * scale;
  const person = watchStream.personViewport(record.watchers, record.watchControl, cellPixels);
  if (person) {
    if (!record.watchViewport) record.paneViewport = pane;
    const same = record.watchViewport
      && ["cols", "rows", "width", "height"].every((key) => record.watchViewport[key] === person[key]);
    if (same) return;
    record.watchViewport = person;
    console.error(`tweb: ${record.paneId} is laid out for the person watching: ${person.cols}x${person.rows} cells`);
    applyViewport(person);
  } else if (record.watchViewport) {
    record.watchViewport = null;
    console.error(`tweb: ${record.paneId} is laid out for its own pane again`);
    if (record.paneViewport) applyViewport(record.paneViewport);
  }
}

// What `status` tells an agent about people watching this pane: how many, who has the input, and
// the viewport the page has for them (null while it has the pane's own).
function watchSummary(record = currentPane()) {
  return {
    watchers: record.watchers?.size || 0,
    input: record.watchControl ? "person" : "agent",
    viewport: record.watchViewport ? { ...record.watchViewport, for: "person" } : null,
  };
}

function paneWatchers(record = currentPane()) {
  if (!record.watchers) record.watchers = new Set();
  return record.watchers;
}

function watcherFor(record, token) {
  for (const watcher of record.watchers || []) if (watcher.token === token) return watcher;
  return null;
}

function watchPageInfo(windows) {
  const tab = windows?.win;
  if (!tab || tab.isDestroyed()) return { url: "", title: "" };
  return { url: tab.webContents.getURL(), title: tab.webContents.getTitle() };
}

function startWatch(params) {
  const record = currentPane();
  const windows = currentWindows();
  const watcher = {
    token: require("node:crypto").randomUUID(),
    fps: watchStream.clampFps(params.fps),
    max: { maxWidth: Number(params.maxWidth) || 0, maxHeight: Number(params.maxHeight) || 0 },
    // The watcher's screen; while it is the person's, the page is laid out for it.
    view: watchStream.watchView(params.view),
    viewAt: nextWatchViewAt(),
    lastPng: null,
    // The viewer edits its image in place (`a=f`), so it can be sent patches (watch-stream.cjs).
    patches: params.patches === true,
    // The size of the whole frame the viewer holds, which patches edit; null until one is sent.
    base: null,
    // What changed since the last frame or patch went: a rectangle, or FULL_DAMAGE.
    damage: watchStream.FULL_DAMAGE,
    lastSentAt: 0,
    // For the timings each frame and patch carries (`ms`): when the oldest paint it holds came,
    // and when this watcher's last input did.
    pendingSince: 0,
    inputAt: 0,
    busy: false,
    pending: null,
    timer: null,
    emit: () => 0,
    backlog: () => 0,
  };
  return {
    initial: {
      token: watcher.token,
      fps: watcher.fps,
      pane: record.paneId,
      control: record.watchControl ? "person" : "agent",
      // Tells a viewer that asked for patches it gets them, and that `watch-refresh` exists.
      patches: watcher.patches,
      ...watchPageInfo(windows),
    },
    [STREAM]: (emit, backlog) => {
      watcher.emit = emit;
      watcher.backlog = backlog;
      withPaneScope(record, () => addWatcher(record, windows, watcher));
      return () => withPaneScope(record, () => removeWatcher(record, windows, watcher));
    },
  };
}

function addWatcher(record, windows, watcher) {
  const watchers = paneWatchers(record);
  watchers.add(watcher);
  if (watchers.size === 1) {
    holdSurface(windows, Date.now(), watchStream.HOLD_TTL_MS);
    // Renewed rather than re-taken: the hold is one, for however long the watch lasts.
    record.watchHoldTimer = setInterval(() => {
      windows.agentSurfaceHoldDeadline = Math.max(
        windows.agentSurfaceHoldDeadline || 0, Date.now() + watchStream.HOLD_TTL_MS);
    }, watchStream.HOLD_RENEW_MS);
    record.watchHoldTimer.unref?.();
    updatePaintingState();
  }
  console.error(`tweb: watch started on ${record.paneId} (${watchers.size} watching)`);
  refreshWatchViewport(record);
  // The first frame now, not at the page's next paint: a static page may never paint again.
  const tab = windows.win;
  if (tab && !tab.isDestroyed()) {
    try { tab.webContents.invalidate(); } catch (error) { void error; }
  }
}

function removeWatcher(record, windows, watcher) {
  const watchers = paneWatchers(record);
  if (!watchers.delete(watcher)) return;
  clearTimeout(watcher.timer);
  watcher.timer = null;
  watcher.pending = null;
  // A person who closed the viewer while holding control gives it back; the agent is not left
  // refused by a watch that is gone.
  if (record.watchControl === watcher.token) setWatchControl(record, null);
  if (watchers.size === 0) {
    clearInterval(record.watchHoldTimer);
    record.watchHoldTimer = null;
    if (releaseSurface(windows)) updatePaintingState();
  }
  console.error(`tweb: watch ended on ${record.paneId} (${watchers.size} watching)`);
  refreshWatchViewport(record);
}

function setWatchControl(record, token) {
  record.watchControl = token;
  for (const watcher of record.watchers || []) {
    watcher.emit({ event: "control", holder: token ? "person" : "agent", mine: Boolean(token) && watcher.token === token });
  }
  console.error(`tweb: ${record.paneId} input is now the ${token ? "person's (tweb watch)" : "agent's"}`);
  refreshWatchViewport(record);
}

// Called for every paint of the pane's active tab. Keeps the newest image per watcher, so a slow
// encode or a slow link drops the frames in between instead of queueing them. The dirty rectangles
// of the paints in between are kept, though: a patch has to cover all of them.
function offerWatchFrame(image, tab, dirty) {
  const record = currentPane();
  if (!record.watchers?.size || !image || image.isEmpty()) return;
  if (!watchStream.paintMatchesSurface(image.getSize(), tab.getContentSize())) {
    // Its change is not in any later paint's dirty rectangle, so the next one goes whole.
    for (const watcher of record.watchers) watcher.damage = watchStream.FULL_DAMAGE;
    return;
  }
  for (const watcher of record.watchers) {
    watcher.damage = watchStream.addDamage(watcher.damage, dirty);
    queueWatchFrame(record, watcher, image);
  }
}

// The rectangle the pending paint would go out as, or null for a whole frame. Only an unscaled
// frame is patched: the dirty rectangle is in the paint's pixels, which are the viewer's only then.
function watchPatchRect(watcher, image) {
  if (!watcher.patches || !watcher.base) return null;
  const source = image.getSize();
  const size = watchStream.fitWithin(source, watcher.max);
  if (size.width !== source.width || size.height !== source.height) return null;
  return watchStream.patchRect(watcher.damage, source, watcher.base);
}

function queueWatchFrame(record, watcher, image) {
  watcher.pending = image;
  if (!watcher.pendingSince) watcher.pendingSince = Date.now();
  if (watcher.busy || watcher.timer) return;
  // A patch is not paced (see DEFAULT_FPS in watch-stream.cjs).
  const delay = watchPatchRect(watcher, image)
    ? 0
    : watchStream.sendDelay(Date.now(), watcher.lastSentAt, watcher.fps);
  if (delay > 0) {
    watcher.timer = setTimeout(() => {
      watcher.timer = null;
      withPaneScope(record, () => { void flushWatchFrame(record, watcher); });
    }, delay);
    return;
  }
  void flushWatchFrame(record, watcher);
}

async function flushWatchFrame(record, watcher) {
  const image = watcher.pending;
  if (!image || watcher.busy || !record.watchers?.has(watcher)) return;
  // A link still carrying the last frame: try again shortly with whatever is newest then.
  if (watcher.backlog() > watchStream.BACKLOG_BYTES) {
    watcher.timer = setTimeout(() => {
      watcher.timer = null;
      withPaneScope(record, () => { void flushWatchFrame(record, watcher); });
    }, 100);
    return;
  }
  const patch = watchPatchRect(watcher, image);
  watcher.pending = null;
  watcher.damage = null;
  watcher.busy = true;
  const started = Date.now();
  const waited = watcher.pendingSince ? started - watcher.pendingSince : 0;
  watcher.pendingSince = 0;
  // Where a viewer's lag goes: the paint waiting for its turn, the encode, and the key before it.
  const timing = () => {
    const now = Date.now();
    const input = watcher.inputAt && now - watcher.inputAt < 5000 ? now - watcher.inputAt : null;
    return { wait: waited, encode: now - started, input, at: now };
  };
  if (!patch) watcher.lastSentAt = Date.now();
  // Read before the encode's await: the pane scope does not survive it.
  const windows = currentWindows();
  try {
    if (patch) {
      const encoded = await encodeWatchFrame(image.crop(patch).toBitmap(), patch.width, patch.height);
      if (encoded.error) throw new Error(encoded.error);
      if (record.watchers?.has(watcher)) {
        // The viewer's image is no longer the last whole frame, so that one may be sent again.
        watcher.lastPng = null;
        watcher.emit({
          event: "patch", x: patch.x, y: patch.y, width: patch.width, height: patch.height,
          frameWidth: watcher.base.width, frameHeight: watcher.base.height, png: encoded.png,
          ms: timing(),
        });
      }
    } else {
      const source = image.getSize();
      const size = watchStream.fitWithin(source, watcher.max);
      const scaled = size.width === source.width && size.height === source.height
        ? image
        : image.resize({ width: size.width, height: size.height, quality: "good" });
      const encoded = await encodeWatchFrame(scaled.toBitmap(), size.width, size.height);
      if (encoded.error) throw new Error(encoded.error);
      // A repaint that changed nothing (a caret, a timer) is not sent again: a 1.5MB PNG ten times a
      // second filled the link and made the viewer replace its image with itself.
      if (record.watchers?.has(watcher) && encoded.png !== watcher.lastPng) {
        watcher.lastPng = encoded.png;
        watcher.emit({ event: "frame", width: size.width, height: size.height, png: encoded.png, ms: timing(), ...watchPageInfo(windows) });
      }
      watcher.base = { width: size.width, height: size.height };
    }
  } catch (error) {
    // What this one would have carried is not known to be on screen: the next goes whole.
    watcher.damage = watchStream.FULL_DAMAGE;
    if (debugLogging) console.error(`tweb: watch frame failed: ${error.message}`);
  } finally {
    watcher.busy = false;
    if (watcher.pending && !watcher.timer && record.watchers?.has(watcher)) {
      withPaneScope(record, () => queueWatchFrame(record, watcher, watcher.pending));
    }
  }
}

// A viewer that dropped patches (its pane was off screen) or redraws from scratch asks for the
// whole page again.
function watchRefresh(params) {
  const record = currentPane();
  const watcher = watcherFor(record, params.token);
  if (!watcher) throw new Error("no such watch on this pane");
  watcher.base = null;
  watcher.lastPng = null;
  watcher.damage = watchStream.FULL_DAMAGE;
  const tab = currentWindows().win;
  if (tab && !tab.isDestroyed()) {
    try { tab.webContents.invalidate(); } catch (error) { void error; }
  }
  return { ok: true };
}

function watchControl(params) {
  const record = currentPane();
  const watcher = watcherFor(record, params.token);
  if (!watcher) throw new Error("no such watch on this pane");
  if (params.take) {
    if (record.watchControl && record.watchControl !== watcher.token) {
      throw new Error("another person already has control of this pane");
    }
    if (record.watchControl !== watcher.token) setWatchControl(record, watcher.token);
  } else if (record.watchControl === watcher.token) {
    setWatchControl(record, null);
  }
  return { control: record.watchControl === watcher.token };
}

// A watcher's screen changed size (its pane was resized or zoomed).
function watchView(params) {
  const record = currentPane();
  const watcher = watcherFor(record, params.token);
  if (!watcher) throw new Error("no such watch on this pane");
  watcher.view = watchStream.watchView(params.view);
  watcher.viewAt = nextWatchViewAt();
  if (Number(params.maxWidth) > 0 && Number(params.maxHeight) > 0) {
    watcher.max = { maxWidth: Number(params.maxWidth), maxHeight: Number(params.maxHeight) };
  }
  refreshWatchViewport(record);
  return { viewport: record.watchViewport };
}

// Input from a watcher that holds control. Points arrive as fractions of the frame (see
// `windowPoint`); keys and text go the way the agent's own `press` and `type` do.
function watchInput(params) {
  const record = currentPane();
  const watcher = watcherFor(record, params.token);
  if (!watcher) throw new Error("no such watch on this pane");
  if (record.watchControl !== watcher.token) throw new Error("this watch is view-only; take control first");
  watcher.inputAt = Date.now();
  const tab = agentTab();
  switch (params.kind) {
    case "key":
      agentPressKey(String(params.key || ""), params.modifiers || []);
      break;
    case "text":
      agentTypeText(String(params.text || ""));
      break;
    // The person's keys as their terminal sent them, into the same decoder as this pane's own
    // keyboard: `f`, `v`, the palette and every other pane key work as if they sat at this pane.
    // `key` and `text` above go to the page alone, which typed an `f` into it instead.
    case "raw":
      if (!/^(?:[0-9a-f]{2})+$/i.test(String(params.hex || ""))) throw new Error("watch raw input is not hex");
      feedPaneInput(String(params.hex));
      break;
    case "click": {
      const { x, y } = watchStream.windowPoint(params, tab.getContentSize());
      sendPointerEvent(tab, { type: "mouseMove", x, y });
      sendPointerEvent(tab, { type: "mouseDown", x, y, button: "left", clickCount: 1, held: true });
      sendPointerEvent(tab, { type: "mouseUp", x, y, button: "left", clickCount: 1 });
      break;
    }
    case "wheel": {
      const { x, y } = watchStream.windowPoint(params, tab.getContentSize());
      const deltaY = Number(params.deltaY) || 0;
      sendPointerEvent(tab, {
        type: "mouseWheel", x, y, deltaX: 0, deltaY, modifiers: [],
        wheel: {
          deltaX: 0, deltaY, wheelTicksX: 0, wheelTicksY: Math.sign(deltaY),
          accelerationRatioX: 0.5, accelerationRatioY: 0.5, hasPreciseScrollingDeltas: false,
        },
      });
      break;
    }
    default:
      throw new Error(`unknown watch input ${params.kind}`);
  }
  return { ok: true };
}

// === Audio ownership across panes ===================================================
//
// Every pane is its own Electron process, so only a shared file can arbitrate between
// them. See electron/audio-owner.cjs for why the claim is judged rather than trusted.

const audioClaimPath = path.join(runtimeDir(), "audio-owner.json");
// null while this instance is making noise; otherwise when the silence started.
let audioSilentSince = Date.now();
let audioMutedByOther = false;
// The claim file arbitrates between ENGINES (a hosted engine and any per-pane engine beside it);
// these three variables are this engine's side of it, for all of its panes at once. Between the
// tabs inside this engine — every pane a host serves — `audioFocus` decides (audio-focus.cjs): the
// tab the person is looking at that makes sound is the one heard.
let audioOwnerPane = null;
// `owner`: the tab holding the speakers; `muted`: tabs silenced for it; `viewed` and `audible`: the
// tabs that were watched and making sound on the last pass, so arriving at a tab, or one starting to
// play, can be told apart.
let audioFocus = { owner: null, muted: new Set(), viewed: new Set(), audible: new Set() };
// What each tab's indicator was last told, so it is sent only on a change.
const audioStateSent = new WeakMap();
let audioTimer = null;

function readAudioClaim() {
  try {
    return parseClaim(readFileSync(audioClaimPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" && debugLogging) {
      console.error(`tweb: audio claim read failed: ${error.message}`);
    }
    return null;
  }
}

// Signal 0 only checks that the pid exists, which is what separates "the owner crashed"
// from "the owner is quiet right now". Not being able to signal it (EPERM) still means
// something is there, so only ESRCH counts as gone.
function processAlive(pid) {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function writeAudioClaim() {
  const claim = { pane: ownTmuxPane, pid: process.pid, at: Date.now() };
  const temporary = `${audioClaimPath}.${process.pid}.tmp`;
  try {
    mkdirSync(path.dirname(audioClaimPath), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, `${JSON.stringify(claim)}\n`, { mode: 0o600 });
    // Rename so a reader never sees a half-written claim and treats a live owner as gone.
    renameSync(temporary, audioClaimPath);
  } catch (error) {
    if (debugLogging) console.error(`tweb: audio claim write failed: ${error.message}`);
    try { unlinkSync(temporary); } catch (_) {}
  }
  return claim;
}

function clearAudioClaim() {
  const claim = readAudioClaim();
  // Only our own claim is ours to delete: another pane may have taken over between the
  // decision to release and this call.
  if (!heartbeatOwns(claim, process.pid)) return;
  try {
    unlinkSync(audioClaimPath);
  } catch (error) {
    if (error.code !== "ENOENT" && debugLogging) {
      console.error(`tweb: audio claim clear failed: ${error.message}`);
    }
  }
}

// Whether a tab would be heard if nothing muted it. Electron keeps `isCurrentlyAudible()` true under
// `setAudioMuted` (measured on Electron 43), and the Chrome and WebKit probes count the media TWeb
// muted, so a silenced tab still says it is playing — which is what lets going back to it give it
// the speakers.
function tabMakesSound(tab) {
  try {
    return !tab.isDestroyed() && Boolean(tab.webContents.isCurrentlyAudible());
  } catch (_) {
    return false;
  }
}

// Every live tab of every pane this engine serves, with the pane it is in and whether the person
// is looking at it: the active tab of a visible (or floating) pane.
function audioTabs() {
  const out = [];
  forEachPane((record) => {
    const windows = currentWindows();
    const shown = record?.visible !== false || Boolean(inputState().floating);
    for (const tab of windows.tabs) {
      if (tab.isDestroyed()) continue;
      out.push({ tab, record, viewed: shown && tab === windows.win, audible: tabMakesSound(tab) });
    }
  });
  return out;
}

// One audio-focus pass over every tab. `force` is a tab given the speakers by `ga`.
function settleFocus(tabs, force = null) {
  const next = settleAudioFocus({
    entries: tabs.map(({ tab, viewed, audible }) => ({ key: tab, viewed, audible })),
    ...audioFocus,
    force,
  });
  audioFocus = { owner: next.owner, muted: next.muted, viewed: next.viewed, audible: next.audible };
  if (next.took && debugLogging) {
    const taker = tabs.find((entry) => entry.tab === next.took);
    console.error(`tweb: audio focus to ${taker?.record?.paneId ?? "?"} (${next.muted.size} muted)`);
  }
  return next.took;
}

// Whether this engine is making sound anyone hears, for the claim between engines.
function anyTabAudible(tabs) {
  return tabs.some(({ tab, audible }) => audible && !audioFocus.muted.has(tab));
}

// Mute, never pause: the page keeps playing and keeps its position, so taking audio
// back is one keypress rather than a re-seek. Muted when another engine owns the speakers, or when
// audio focus silenced the tab for the one being watched.
function applyAudioMute(tabs, mutedByOther) {
  for (const { tab } of tabs) {
    const muted = mutedByOther || audioFocus.muted.has(tab);
    try {
      if (tab.webContents.audioMuted !== muted) tab.webContents.setAudioMuted(muted);
    } catch (_) {}
  }
}

function broadcastAudioState(tabs) {
  const owner = tabs.find((entry) => entry.tab === audioFocus.owner);
  const ownerName = owner ? `${owner.record?.paneId ?? "another pane"} tab ${owner.record ? windowsFor(owner.record).tabs.indexOf(owner.tab) : "?"}` : null;
  for (const { tab } of tabs) {
    const state = audioMutedByOther
      ? { muted: true, owner: audioOwnerPane }
      : { muted: audioFocus.muted.has(tab), owner: audioFocus.muted.has(tab) ? ownerName : null };
    const text = JSON.stringify(state);
    if (audioStateSent.get(tab) === text) continue;
    audioStateSent.set(tab, text);
    sendToTabFrames(tab, "tweb-audio-state", state);
  }
}

/**
 * Re-read the claim and settle this instance's audio against it.
 *
 * Runs on a timer in every instance whatever its state, not only while muted. The socket
 * nudge is best-effort, so a missed one would otherwise leave two panes playing forever;
 * with an unconditional poll, a missed nudge and a crashed owner recover the same way.
 */
function reconcileAudio({ claiming = false, force = null } = {}) {
  const now = Date.now();
  const tabs = audioTabs();
  // The watched tab taking the speakers inside this engine takes them from other engines too.
  if (settleFocus(tabs, force)) claiming = true;
  // Only the sound this engine is allowed to make: a tab audio focus muted does not count.
  const audible = anyTabAudible(tabs);
  for (const record of new Set(tabs.map((entry) => entry.record))) {
    if (record) {
      recordAudio(record, {
        audible: tabs.some((entry) => entry.record === record && entry.audible && !audioFocus.muted.has(entry.tab)),
      });
    }
  }
  if (audible) audioSilentSince = null;
  else if (audioSilentSince === null) audioSilentSince = now;

  let claim = readAudioClaim();
  const weHoldIt = heartbeatOwns(claim, process.pid);
  const vacant = !claim || claimExpired(claim, now) || !processAlive(claim.pid);

  if (claiming || (weHoldIt && audible) || (vacant && audible)) {
    // Refresh only a claim that is still ours, or take one nobody live holds. A blind
    // rewrite would stamp over another pane's reclaim and both panes would play. Two
    // panes starting together can still both write; last-write-wins and the loser learns
    // it lost on its next poll, which is the same path a missed nudge takes.
    claim = writeAudioClaim();
  } else if (weHoldIt && shouldReleaseClaim({ silentSince: audioSilentSince, now })) {
    clearAudioClaim();
    claim = null;
  }

  const decision = audioDecision({
    claim,
    selfPid: process.pid,
    now: Date.now(),
    ownerAlive: claim ? processAlive(claim.pid) : false,
  });
  if (decision.stale && claim && !decision.mine) {
    // Whoever notices first cleans up, so a crashed owner's file does not sit there
    // being re-judged by every instance on every tick.
    try { unlinkSync(audioClaimPath); } catch (_) {}
    console.error(`tweb: audio claim from pid ${claim.pid} was stale, cleared`);
  }

  const changed = decision.muted !== audioMutedByOther || decision.owner !== audioOwnerPane;
  const tookOver = decision.mine && !weHoldIt;
  audioMutedByOther = decision.muted;
  audioOwnerPane = decision.owner;
  applyAudioMute(tabs, decision.muted);
  broadcastAudioState(tabs);
  if (changed) {
    console.error(`tweb: audio ${decision.muted ? "muted" : "free"}`
      + ` (owner ${decision.owner || "none"})`);
  }
  // Only on the transition: a nudge every tick would be a poll by another name.
  if (tookOver) nudgeOtherPanes();
  return decision;
}

// A settle soon after a tab switch or a pane being shown, outside the handler that noticed it:
// reconcileAudio walks every pane, and the switch has not finished settling its own state yet.
let audioSettleTimer = null;
function scheduleAudioSettle() {
  if (audioSettleTimer) return;
  audioSettleTimer = setTimeout(() => {
    audioSettleTimer = null;
    reconcileAudio();
  }, 50);
  audioSettleTimer.unref?.();
}

// Take the speakers for this pane's tab on screen, silencing whoever holds them.
function claimAudio() {
  audioSilentSince = null;
  const tab = currentWindows().win;
  return reconcileAudio({ claiming: true, force: tab && !tab.isDestroyed() ? tab : null });
}

// Tell the other panes to re-read the claim now rather than on their next tick. Purely a
// latency optimisation — nothing is retried and no failure is reported, because the poll
// already covers every case this could miss.
function nudgeOtherPanes() {
  let entries;
  try {
    entries = readdirSync(runtimeDir());
  } catch (_) {
    return;
  }
  const ours = path.basename(agentServer?.path || "");
  for (const entry of entries) {
    if (!entry.startsWith("agent-") || !entry.endsWith(".sock") || entry === ours) continue;
    const socket = net.connect(path.join(runtimeDir(), entry), () => {
      socket.end(`${JSON.stringify({ id: 0, method: "audio-sync", params: {} })}\n`);
    });
    socket.setTimeout(500, () => socket.destroy());
    socket.on("error", () => socket.destroy());
  }
}

function startAudioCoordination() {
  reconcileAudio();
  audioTimer = setInterval(() => reconcileAudio(), AUDIO_HEARTBEAT_MS);
  audioTimer.unref();
}

function installPageEnhancements(tab = currentWindows().win) {
  if (!tab || tab.isDestroyed()) return;
  void tab.webContents.executeJavaScript(`(() => {
    document.getElementById('__tweb_status__')?.remove();
    let style = document.getElementById('__tweb_caret_style__');
    if (!style) {
      style = document.createElement('style');
      style.id = '__tweb_caret_style__';
      // Native scrollbars are drawn by the OS widget, not by the page, so a dark
      // page (dogdrip, most dashboards) gets a white scrollbar from Chromium's
      // light-mode default — a bright strip over dark content. This keeps the
      // track transparent so the page shows through, and draws a thin thumb in a
      // muted tone that reads on both light and dark pages. scrollbar-width:thin
      // is the standards path; the webkit-* rules cover Chromium, which is
      // what this engine is.
      //
      // No caret rules. The page's own caret is the one shown (#264): it blinks, sits on the
      // exact pixel and has the page's colour. tweb used to force it cyan and draw a second
      // steady cyan bar (__tweb_caret__) over it, which was only hidden while the page caret
      // was made transparent — with that gone the two showed side by side.
      style.textContent = [
        '::-webkit-scrollbar{width:8px;height:8px;background:transparent}',
        '::-webkit-scrollbar-track{background:transparent}',
        '::-webkit-scrollbar-thumb{background:rgba(130,130,140,.4);border-radius:4px;border:2px solid transparent;background-clip:padding-box}',
        '::-webkit-scrollbar-thumb:hover{background:rgba(130,130,140,.6);background-clip:padding-box}',
        '::-webkit-scrollbar-corner{background:transparent}',
        '*{scrollbar-width:thin;scrollbar-color:rgba(130,130,140,.4) transparent}',
      ].join('');
      (document.head || document.documentElement).append(style);
    }

  })()`, true).catch((error) => {
    if (debugLogging) console.error(`tweb: page enhancements failed: ${error.message}`);
  });
}

function frameKey(frame) {
  return `${frame.processId}:${frame.frameToken}`;
}

function readyFrameKeys(tab) {
  let keys = readyFrameKeysByTab.get(tab);
  if (!keys) {
    keys = new Set();
    readyFrameKeysByTab.set(tab, keys);
  }
  return keys;
}

// Frames whose preload actually handles shortcuts. Cross-origin subframes load
// the preload but bail out of every handler, so keys sent there disappear.
const shortcutFrameKeysByTab = new WeakMap();

function shortcutFrameKeys(tab) {
  let keys = shortcutFrameKeysByTab.get(tab);
  if (!keys) {
    keys = new Set();
    shortcutFrameKeysByTab.set(tab, keys);
  }
  return keys;
}

function sendToTabFrames(tab, channel, ...args) {
  if (!tab || tab.isDestroyed()) return;
  const readyKeys = readyFrameKeys(tab);
  try {
    const mainFrame = tab.webContents.mainFrame;
    const frames = new Set([mainFrame, ...(mainFrame?.framesInSubtree || [])].filter(Boolean));
    const liveKeys = new Set();
    for (const frame of frames) {
      if (frame.isDestroyed() || frame.detached) continue;
      const key = frameKey(frame);
      liveKeys.add(key);
      if (readyKeys.has(key)) frame.send(channel, ...args);
    }
    // Both maps are keyed by frame, so both go stale the same way — but only the ready set
    // was ever pruned. A tab whose ad or embed iframes reload keeps one dead
    // "processId:frameToken" per navigation forever, and `diag` reports that count as
    // `shortcutFrames`, so the diagnostic reads high for a tab with one live frame.
    const shortcutKeys = shortcutFrameKeys(tab);
    for (const key of readyKeys) {
      if (!liveKeys.has(key)) readyKeys.delete(key);
    }
    for (const key of shortcutKeys) {
      if (!liveKeys.has(key)) shortcutKeys.delete(key);
    }
  } catch (error) {
    if (debugLogging) console.error(`tweb: frame broadcast failed: ${error.message}`);
  }
}

// Hand a URL to the user's real Chrome window via $BROWSER, which is `tmux-chrome-open` — the same
// wrapper `tweb chrome open` uses. It tries tmux-chrome first and falls back to
// `open -a "Google Chrome"`, so the palette and the CLI take the same path. `$BROWSER` is a shell
// variable the engine process may not inherit, so the absolute path is the default.
function handOffToChrome(url) {
  const browser = process.env.BROWSER || path.join(os.homedir(), ".local", "bin", "tmux-chrome-open");
  execFile(browser, [url], { stdio: "ignore" }, (error) => {
    if (error && debugLogging) console.error(`tweb: chrome handoff failed: ${error.message}`);
  });
}

// Page engines per tab (engine-routing.cjs, cdp/backend.cjs). A site pinned with
// engine.<engine>_sites renders on that engine: a typed URL, a followed link or a new tab for it
// replaces the tab with one on the pinned engine at the same place. A redirect does not move the
// tab — an SSO chain moved mid-way fails — and the engine badge shows the mismatch instead. A tab
// a pin moved goes back to the pane's engine when the user leaves for an unpinned page.

function tabEngine(tab) {
  return pageBackend.kindOf(tab);
}

// Whether an engine can run here is a file lookup (the Chrome binary, the tweb-webkit host), and
// tab state is sent on every navigation; a few seconds of memory is enough.
const engineAvailabilityCache = new Map();
function engineAvailability(engine) {
  const cached = engineAvailabilityCache.get(engine);
  if (cached && Date.now() - cached.at < 5000) return cached.value;
  const value = pageBackend.availability(engine);
  engineAvailabilityCache.set(engine, { at: Date.now(), value });
  return value;
}

function navigationRoute(tab, url, cause, fromEngine = tabEngine(tab)) {
  const fromUrl = tab && !tab.isDestroyed() ? tab.webContents.getURL() || tabSessionUrls.get(tab) || null : null;
  return routeNavigation({
    url, tabEngine: fromEngine, lists: pinLists(settings), cause, availability: engineAvailability, remote: Boolean(remote),
    fromUrl, paneEngine: pageBackend.kind,
  });
}

// A typed URL or a followed link: moves the tab when the URL is pinned elsewhere. Returns whether
// the navigation was taken, so the caller loads it in place otherwise.
function followPin(tab, url, cause) {
  const route = navigationRoute(tab, url, cause);
  if (route.action === "switch") {
    void switchTabEngine(tab, route.engine, url, route.site);
    return true;
  }
  if (route.action === "notice") noticePin(tab, route);
  return false;
}

// A new tab for `url`, on the engine it is pinned to, or else on the engine of the tab it came
// from. An opener's popup is not this: it must share its opener's engine to keep `window.opener`.
function openTabRouted(fromTab, url, activate = true) {
  const fromEngine = fromTab && !fromTab.isDestroyed() ? tabEngine(fromTab) : pageBackend.kind;
  const route = navigationRoute(fromTab, url, "new-tab", fromEngine);
  if (route.action !== "switch") {
    if (route.action === "notice" && fromTab) noticePin(fromTab, route);
    return createTab(url, activate, undefined, undefined, { engine: fromEngine });
  }
  const record = currentPane();
  pageBackend.ensureEngine(route.engine).then(
    bindPane(() => record, () => createTab(url, activate, undefined, undefined, { engine: route.engine })),
    bindPane(() => record, (error) => {
      console.error(`tweb: ${route.engine} engine failed to start (${error.message}); opening ${url} on ${fromEngine}`);
      createTab(url, activate, undefined, undefined, { engine: fromEngine });
    }),
  );
  return null;
}

// The tab replaced by one on `engine`, at the same place, showing `url` (the tab's own when not
// given). History does not come along: it belongs to the old engine's page. Neither do cookies.
// Resolves to the tab now showing the page (the same one when it was already on `engine`), or
// null when it could not move — and then the old tab is still there, on screen, and says why.
//
// `rebuild` replaces the tab even when it is already on `engine`: its engine was lost and
// restarted, so the page under the tab is gone (see `rebuildLostTabs`).
async function switchTabEngine(tab, engine, url = null, site = null, { rebuild = false } = {}) {
  if (!tab || tab.isDestroyed()) return null;
  const record = tabPanes.get(tab);
  const flash = bindPane(() => record, (text) => sendToMainTabFrame(tab, "tweb-flash", text));
  const from = tabEngine(tab);
  const target = url || tab.webContents.getURL() || tabSessionUrls.get(tab) || "about:blank";
  if (from === engine && !rebuild) {
    if (url) void tab.loadURL(url).catch(() => {});
    else if (!site) flash(`Already on ${ENGINE_LABELS[engine]}`);
    return tab;
  }
  const available = remote && engine !== "electron"
    ? { ok: false, reason: "--ssh panes stay on Electron" }
    : engineAvailability(engine);
  if (!available.ok) {
    flash(`${ENGINE_LABELS[engine]} unavailable: ${available.reason}`);
    return null;
  }
  // Said at once: the old page stays on screen until the new engine has loaded it, which can take
  // seconds on a cold Chrome, and with nothing said the switch looked like it had been ignored.
  // Cookies and history are the engine's own, so they are named before the user finds out.
  flash(`Moving to ${ENGINE_LABELS[engine]}… cookies and history stay on ${ENGINE_LABELS[from]}`);
  try {
    await pageBackend.ensureEngine(engine);
  } catch (error) {
    console.error(`tweb: ${engine} engine failed to start: ${error.message}`);
    flash(`${ENGINE_LABELS[engine]} failed to start: ${error.message}`);
    return null;
  }
  // Made in the background beside the tab it replaces, and the old tab closed only once the new
  // engine has the page. Closing first left a pane with no tab at all when the new one then
  // failed — measured: a badge switch to Chrome over a dead CDP link closed the Electron tab,
  // `Target.createTarget` failed, and the pane went black with `tabs: []`.
  let next = null;
  try {
    next = bindPane(() => record, () => {
      if (tab.isDestroyed()) return null;
      const index = currentWindows().tabs.indexOf(tab);
      if (index < 0) return null;
      const zoom = tabZoomFactors.get(tab) ?? defaultZoomFactor();
      return createTab(target, false, zoom, false, { engine, insertAt: index });
    })();
    if (!next) return null;
    await withTimeout(pageBackend.whenReady(next), ENGINE_TAB_READY_MS, `no ${engine} tab after ${ENGINE_TAB_READY_MS}ms`);
  } catch (error) {
    console.error(`tweb: tab move ${from} -> ${engine} failed: ${error.message}`);
    if (next && !next.isDestroyed()) next.close();
    flash(`${ENGINE_LABELS[engine]} failed: ${error.message} · still on ${ENGINE_LABELS[from]}`);
    return null;
  }
  return bindPane(() => record, () => {
    if (next.isDestroyed()) return null;
    const windows = currentWindows();
    // The user may have closed the old tab while the new one was being made; the page they asked
    // for is still wanted, so it stays.
    const index = windows.tabs.indexOf(next);
    if (!tab.isDestroyed()) {
      if (tab === windows.win) activateTab(index);
      tab.close();
    }
    console.error(`tweb: tab ${windows.tabs.indexOf(next) + 1} ${from} -> ${engine}${site ? ` (pinned for ${site})` : ""}${rebuild ? " (rebuilt)" : ""}`);
    next.webContents.once("did-finish-load", () => {
      sendToMainTabFrame(next, "tweb-flash", `${ENGINE_LABELS[engine]}${site ? ` · pinned for ${site}` : ""}`);
    });
    scheduleWindowSessionSave();
    return next;
  })();
}

// Long enough for a cold Chrome target (about a second when measured), short enough that a link
// that hangs instead of failing does not keep a half-made tab around.
const ENGINE_TAB_READY_MS = 15_000;

function withTimeout(promise, ms, message) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Every tab on an engine whose link died is rebuilt on a fresh one at the same place and url, and
// moved to Electron when the engine cannot come back. Left alone, such a tab is a frozen frame
// whose every capture and click fails (`CDP connection closed`), and nothing ever repairs it.
//
// An engine that is lost again within a minute of the last loss is not restarted for these tabs: a
// link that keeps dying would otherwise rebuild every tab in a loop. They go to Electron at once.
const ENGINE_LOSS_WINDOW_MS = 60_000;
const lastEngineLoss = new Map();
function rebuildLostTabs(kind) {
  const now = Date.now();
  const flapping = now - (lastEngineLoss.get(kind) ?? -Infinity) < ENGINE_LOSS_WINDOW_MS;
  lastEngineLoss.set(kind, now);
  forEachPane(() => {
    for (const tab of [...currentWindows().tabs]) {
      if (tab.isDestroyed() || tabEngine(tab) !== kind) continue;
      const rebuilt = flapping ? Promise.resolve(null) : switchTabEngine(tab, kind, null, null, { rebuild: true });
      void rebuilt.then((next) => {
        if (next || tab.isDestroyed()) return;
        console.error(`tweb: ${kind} engine ${flapping ? "lost twice within a minute" : "did not come back"}; moving the tab to electron`);
        return switchTabEngine(tab, "electron");
      });
    }
  });
}
pageBackend.onEngineLost(rebuildLostTabs);

// Until `tab`'s page has loaded or failed, at most `timeout` ms: an agent asking for a switch
// wants the list it gets back to show the page, not the blank document it starts from. Called
// right after `switchTabEngine` made the tab, whose load has therefore not finished yet.
function settledLoad(tab, timeout = 15_000) {
  return new Promise((resolve) => {
    if (!tab || tab.isDestroyed()) return resolve();
    const contents = tab.webContents;
    let timer = null;
    const done = () => {
      clearTimeout(timer);
      contents.removeListener("did-finish-load", done);
      contents.removeListener("did-fail-load", done);
      resolve();
    };
    timer = setTimeout(done, timeout);
    contents.once("did-finish-load", done);
    contents.once("did-fail-load", done);
  });
}

// A navigation the tab did not move for — a redirect onto a pinned site, or one whose engine
// cannot run here — is told once per tab and site; the badge keeps showing it.
const pinNotices = new WeakMap();
function noticePin(tab, route) {
  if (!tab || tab.isDestroyed()) return;
  const seen = pinNotices.get(tab) || new Set();
  pinNotices.set(tab, seen);
  const key = `${route.site}:${route.engine}`;
  if (seen.has(key)) return;
  seen.add(key);
  const label = ENGINE_LABELS[route.engine];
  sendToMainTabFrame(tab, "tweb-flash", route.reason
    ? `${route.site} is pinned to ${label} (${route.reason})`
    : `${route.site} is pinned to ${label}: engine badge → switch`);
}

function noticePinnedNavigation(tab, url) {
  const route = navigationRoute(tab, url, "redirect");
  if (route.action === "notice") noticePin(tab, route);
}

// `tweb devtools --pane <this pane>`: the CLI owns the split and the inspector pane, so the palette
// reuses it rather than growing a second copy. Refused here with the same reasons the CLI gives,
// said on the page, because the CLI's own error would go nowhere the user can see.
function openDevToolsPane(tab) {
  const paneId = currentPane()?.paneId;
  const inspector = capability(tab.webContents, "inspectorName");
  const say = (text) => sendToMainTabFrame(tab, "tweb-flash", text);
  if (!inspector) {
    say("DevTools needs a Chrome or WebKit tab: engine badge → Chrome, then try again");
    return;
  }
  if (!paneId || String(paneId).startsWith("pid-")) {
    say("DevTools opens in a tmux pane beside this one; this pane is not in tmux");
    return;
  }
  const tweb = process.env.TWEB_BIN || path.join(os.homedir(), ".local", "bin", "tweb");
  say(`Opening ${inspector}…`);
  execFile(tweb, ["devtools", "--pane", paneId], {
    stdio: "ignore", env: { ...process.env, TMUX_PANE: paneId },
  }, (error) => {
    if (!error) return;
    console.error(`tweb: devtools for ${paneId} failed: ${error.message}`);
    if (!tab.isDestroyed()) say(`DevTools failed: ${error.message.split("\n")[0]}`);
  });
}

// `tweb split --engine chrome URL` beside this pane: the CLI that started this engine, told which
// pane to split. A pane outside tmux has nothing to split, so the URL goes to the user's own Chrome.
function openInChromePane(tab, url, site) {
  const paneId = currentPane()?.paneId;
  const label = site || "this page";
  if (!paneId || String(paneId).startsWith("pid-")) {
    handOffToChrome(url);
    if (tab) sendToMainTabFrame(tab, "tweb-flash", `${label} → Chrome`);
    return;
  }
  const tweb = process.env.TWEB_BIN || path.join(os.homedir(), ".local", "bin", "tweb");
  execFile(tweb, ["split", "--engine", "chrome", url], {
    stdio: "ignore", env: { ...process.env, TMUX_PANE: paneId },
  }, (error) => {
    if (!error) return;
    console.error(`tweb: chrome pane for ${url} failed (${error.message}); handing it to Chrome instead`);
    handOffToChrome(url);
  });
  if (debugLogging) console.error(`tweb: ${label} → chrome pane beside ${paneId}`);
  if (tab) sendToMainTabFrame(tab, "tweb-flash", `${label} → Chrome pane`);
}

function sendToMainTabFrame(tab, channel, ...args) {
  if (!tab || tab.isDestroyed()) return;
  try {
    const frame = tab.webContents.mainFrame;
    if (frame && !frame.isDestroyed() && !frame.detached
      && readyFrameKeys(tab).has(frameKey(frame))) frame.send(channel, ...args);
  } catch (error) {
    if (debugLogging) console.error(`tweb: main frame send failed: ${error.message}`);
  }
}

// Bringing a tab's main frame back into the ready set after it fell out of it.
//
// A renderer crash is recoverable — `render-process-gone` reloads the page and it paints
// again — but the reload's preload sometimes never registers, and then every key is dropped
// while the page looks perfectly fine. Observed on a real pane: `shortcut frames=0 ready=0`
// for minutes after `loaded`, with the user's only recourse being to reload by hand.
//
// The ready set is this file's own bookkeeping, not an Electron restriction: `frame.send()`
// is always allowed and a send with no listener on the other end is harmless. So the repair
// is a ping. A preload that is alive answers it and re-registers itself, which fixes the case
// where only the bookkeeping was lost. Silence past the deadline means there is no preload
// there at all, and the page has to be reloaded to get one.
const RECOVERY_PING_MS = 1200;
// Reloading in a loop would be worse than the defect it repairs: a page that crashes its
// renderer on load would reload forever. `render-process-gone` already has a limiter for
// exactly this; this is the same idea for the path that never raised an event.
const MAX_SHORTCUT_RELOADS = 2;
const shortcutRecoveryByTab = new WeakMap();

function shortcutRecoveryState(tab) {
  let state = shortcutRecoveryByTab.get(tab);
  if (!state) {
    state = { pinging: false, reloads: 0 };
    shortcutRecoveryByTab.set(tab, state);
  }
  return state;
}

// Asks the main frame's preload to register again when the bookkeeping has lost it. Harmless
// when nothing was lost: the check skips a registered frame, and a ping with no preload
// listening goes nowhere.
function reregisterMainFrame(tab) {
  if (!tab || tab.isDestroyed()) return;
  const frame = tab.webContents.mainFrame;
  if (!frame || frame.isDestroyed() || frame.detached) return;
  if (readyFrameKeys(tab).has(frameKey(frame))) return;
  try {
    frame.send("tweb-are-you-there");
  } catch (error) {
    if (debugLogging) console.error(`tweb: re-register ping failed: ${error.message}`);
  }
}

// Called from the drop path, so a dropped key is what starts the repair.
function repairShortcutDelivery(tab) {
  const state = shortcutRecoveryState(tab);
  if (state.pinging) return;
  const contents = tab.webContents;
  const frame = contents.mainFrame;
  if (!frame || frame.isDestroyed() || frame.detached) return;
  // The ping goes out even while the page is loading. It used to wait for the load to end, on
  // the theory that the page's own registration was on the way — but a page like YouTube is
  // "loading" for as long as it streams, and a main frame that had lost its registration (a
  // navigation that started, pruned the frame, and never committed) dropped every key for the
  // whole session: observed with `shortcut frames=1 ready=1`, the one ready frame a hidden
  // iframe, mouse working and no shortcut at all until a full reload. A ping costs nothing and
  // only a live preload answers it; what loading still rules out is the reload below.
  state.pinging = true;
  try {
    frame.send("tweb-are-you-there");
  } catch (error) {
    if (debugLogging) console.error(`tweb: shortcut ping failed: ${error.message}`);
  }
  setTimeout(() => {
    state.pinging = false;
    if (tab.isDestroyed()) return;
    // Answered, and the reply path re-registered the frame. Nothing more to do.
    if (readyFrameKeys(tab).has(frameKey(tab.webContents.mainFrame))) {
      state.reloads = 0;
      return;
    }
    // A page that is still loading has not had the chance to register yet, and its
    // `tweb-preload-ready` is on the way. Reloading it here would cancel the very navigation
    // that is about to fix things; the next dropped key pings again.
    if (tab.webContents.isLoading()) return;
    if (state.reloads >= MAX_SHORTCUT_RELOADS) {
      console.error("tweb: shortcuts still undeliverable after"
        + ` ${state.reloads} reload(s); not reloading again`);
      return;
    }
    state.reloads += 1;
    console.error(`tweb: no preload answered; reloading to restore shortcuts (${state.reloads})`);
    tab.webContents.reload();
  }, RECOVERY_PING_MS);
}

// Telling the pane that a page is on its way.
//
// Three things shape this, and together they rule out the ordinary answer of an indeterminate
// animated bar:
//
//   1. Every pixel change here is a frame to the terminal — megabytes of it. A bar that
//      animates would push whole frames continuously for the length of every page load, which
//      is precisely the cost the playback budget exists to bound.
//   2. Continuous painting is also how `settleFrameRate` decides a page is playing video, so
//      an animated indicator would hold the pane at its playback rate while nothing plays.
//   3. A load that finishes in under a second does not need announcing. An indicator that
//      appears and vanishes is noise, and it costs two frames to say nothing.
//
// So: nothing is drawn for the first `LOADING_INDICATOR_DELAY_MS`, and after that the state
// changes only on lifecycle events — two or three paints for a whole load, and a bar that
// grows in steps a person can read as progress.
const LOADING_INDICATOR_DELAY_MS = 250;
const loadingTimersByTab = new WeakMap();

function clearLoadingTimer(tab) {
  const timer = loadingTimersByTab.get(tab);
  if (timer) clearTimeout(timer);
  loadingTimersByTab.delete(tab);
}

// `progress` is 0..1, or null to take the indicator away.
function sendLoadingProgress(tab, progress) {
  clearLoadingTimer(tab);
  if (progress === null) {
    sendToMainTabFrame(tab, "tweb-loading", null);
    return;
  }
  sendToMainTabFrame(tab, "tweb-loading", { progress });
}

// The first step waits, so a fast page never shows anything at all.
function scheduleLoadingProgress(tab, progress) {
  clearLoadingTimer(tab);
  const timer = setTimeout(() => {
    loadingTimersByTab.delete(tab);
    if (tab.isDestroyed()) return;
    sendToMainTabFrame(tab, "tweb-loading", { progress });
  }, LOADING_INDICATOR_DELAY_MS);
  loadingTimersByTab.set(tab, timer);
}

function mainFrameTakesShortcuts(tab) {
  if (!tab || tab.isDestroyed()) return false;
  const frame = tab.webContents.mainFrame;
  return Boolean(frame && !frame.isDestroyed() && !frame.detached
    && readyFrameKeys(tab).has(frameKey(frame)));
}

function sendToFocusedTabFrame(tab, channel, ...args) {
  if (!tab || tab.isDestroyed()) return;
  try {
    const contents = tab.webContents;
    const focused = contents.focusedFrame;
    let frame = focused && !focused.isDestroyed() && !focused.detached
      ? focused
      : contents.mainFrame;
    // A frame that has not registered yet cannot be handed a key — it would drop it in
    // silence. Every frame registers as a shortcut frame now, cross-origin ones included
    // (see the preload's `shortcutFrame`), so this catches a frame mid-navigation rather
    // than a whole class of frame as it once did.
    if (frame && !shortcutFrameKeys(tab).has(frameKey(frame))) frame = contents.mainFrame;
    const deliverable = frame && readyFrameKeys(tab).has(frameKey(frame));
    if (!deliverable) {
      if (debugLogging) {
        console.error(`tweb: dropped ${channel}; shortcut frames=${shortcutFrameKeys(tab).size}`
          + ` ready=${readyFrameKeys(tab).size}`);
      }
      // A dropped key is the signal that delivery is broken — nothing else notices, which
      // is why this went unrepaired until a user reported it.
      repairShortcutDelivery(tab);
      return;
    }
    frame.send(channel, ...args);
  } catch (error) {
    if (debugLogging) console.error(`tweb: focused frame send failed: ${error.message}`);
  }
}

// The preload receives the two flags separately and drives the mode indicator and
// each gate independently.
function broadcastShortcutMode() {
  for (const tab of currentWindows().tabs) {
    sendToTabFrames(tab, "tweb-shortcuts-mode", shortcutModeMessage());
  }
}

// What the preloads are told. `bypass` is edit mode, and in edit mode no frame may act on a key —
// Escape must not blur the editor, `i` must not be a command — so it also reads as shortcuts off.
function shortcutModeMessage() {
  return { vimium: inputState().vimium && !inputState().bypass, bypass: inputState().bypass };
}

// Applies the correct combination of the two flags and runs the follow-up work once.
function applyShortcutMode() {
  inputState().insertMode = false;
  if (currentWindows().win) insertModeOwners.delete(currentWindows().win);
  broadcastShortcutMode();
  // Once passthrough is armed (vimium off), focus so the page can receive keys.
  if (!inputState().vimium && currentWindows().win && !currentWindows().win.isDestroyed()) currentWindows().win.webContents.focus();
  // A Ghostty config reload or a pane restart can reset one side only, so reconcile
  // always runs even when the value already matches.
  reconcileTmuxPassthrough();
  syncInputSource();
  updatePaneTitle();
  // The mode belongs to this pane, so it is reported by this pane's in-page indicator.
  // It used to also flash `tmux display-message`, which writes to the status line the
  // whole session shares — one pane's mode change interrupting every other pane.
  if (debugLogging) {
    console.error(`tweb: mode ${modeLabel()}`
      + ` (vimium=${inputState().vimium} bypass=${inputState().bypass})`);
  }
}

function modeLabel() {
  const v = inputState().vimium;
  const b = inputState().bypass;
  if (v && !b) return "bypass OFF";
  if (!v && b) return "web bypass ON";
  if (v && b) return "shortcuts and bypass ON";
  return "web only ON";
}

function setCmdBypassEnabled(enabled) {
  // Keys go a different way after the switch; one still held from before would never be let go.
  heldKeys.releaseAll();
  inputState().bypass = enabled;
  setEditFlagFile(enabled);
  applyShortcutMode();
}

function setVimiumShortcutsEnabled(enabled) {
  inputState().vimium = enabled;
  applyShortcutMode();
}

// 5001 (Ctrl-;) and the legacy forcing sequences toggle or set bypass only.
function setBrowserShortcutsEnabled(enabled) {
  setCmdBypassEnabled(enabled);
}

function toggleBrowserShortcuts() {
  // Ctrl-; is the user's own choice from here on: leaving the page must not undo it.
  if (currentWindows().win) pageKeyTabs.delete(currentWindows().win);
  setCmdBypassEnabled(!inputState().bypass);
}

// A page that drives the keyboard itself (a game, a canvas editor) can ask for every key with
// <meta name="tweb:keys" content="page">: the pane goes to edit mode while that page is the
// active tab, and back when the tab navigates away or another tab is activated. Ctrl-; still
// leaves it, so a page cannot keep the keys against the user — the tmux side owns that key.
// `pageKeyWants`: tabs whose current document asked. `pageKeyTabs`: tabs whose edit mode was
// turned on by that ask, so only those are turned off again (a Ctrl-; the user pressed is kept).
const pageKeyWants = new WeakSet();
const pageKeyTabs = new WeakSet();

function pageKeysWanted(tab, wants) {
  if (wants) pageKeyWants.add(tab);
  else pageKeyWants.delete(tab);
  if (tab === currentWindows().win) applyPageKeys(tab);
}

function applyPageKeys(tab) {
  const wants = pageKeyWants.has(tab);
  if (wants && !inputState().bypass) {
    pageKeyTabs.add(tab);
    setCmdBypassEnabled(true);
  } else if (!wants && pageKeyTabs.has(tab)) {
    pageKeyTabs.delete(tab);
    if (inputState().bypass) setCmdBypassEnabled(false);
  }
}

/// Drops this pane's tabs that are already destroyed, and moves `win` off one.
///
/// A destroyed tab left in a pane is a trap for every input path: `win.webContents` on it throws
/// "Object has been destroyed". It happened: a pane kept a destroyed active tab, and each mouse
/// report on that pane threw in `dispatchMouse`. The `closed` handler is what normally removes a
/// tab, but it finds the tab's pane through `tabPanes`, and a tab whose pane it does not find there
/// stays in that pane's list. So the pane checks for itself: on every input, and every pane when
/// any tab closes. Returns whether anything was dropped.
function reconcileDestroyedTabs() {
  const windows = currentWindows();
  const alive = windows.tabs.filter((tab) => !tab.isDestroyed());
  const winGone = Boolean(windows.win) && windows.win.isDestroyed();
  if (alive.length === windows.tabs.length && !winGone) return false;
  const dropped = windows.tabs.length - alive.length;
  console.error(`tweb: dropped ${dropped} destroyed tab(s)${winGone ? ", the active one among them" : ""}`);
  const wasActive = windows.activeTabIndex;
  windows.tabs.splice(0, windows.tabs.length, ...alive);
  if (windows.previousTab?.isDestroyed()) windows.previousTab = null;
  if (alive.length === 0) {
    windows.win = null;
    windows.activeTabIndex = -1;
    return true;
  }
  if (winGone || !alive.includes(windows.win)) {
    // Cleared first: `activateTab` treats the tab it leaves as alive (it asks its webContents
    // whether it keeps its size) and would remember it as the tab to go back to.
    windows.win = null;
    activateTab(Math.min(Math.max(0, wasActive), alive.length - 1));
  } else {
    windows.activeTabIndex = alive.indexOf(windows.win);
    sendTabState();
  }
  return true;
}

function activateTab(index) {
  if (currentWindows().tabs.length === 0) {
    currentWindows().win = null;
    currentWindows().activeTabIndex = -1;
    return;
  }
  const normalized = ((index % currentWindows().tabs.length) + currentWindows().tabs.length) % currentWindows().tabs.length;
  // The tab being left keeps its last frame only if it is drawn from it on the way back.
  //
  // Only a live one. When the active tab closes, this runs from its `closed` handler with that tab
  // still in `win`, destroyed; `keepsSizeInStandby` then asked its webContents and threw "Object has
  // been destroyed", the handler stopped half way, and the pane kept the dead tab as its active one
  // with an index past the end of its list — every later agent call answered "no active tab" and
  // every mouse report threw again. That throw was the stream of "Uncaught Exception" dialogs.
  const current = currentWindows().win;
  const leaving = current && !current.isDestroyed() ? current : null;
  if (leaving && leaving !== currentWindows().tabs[normalized] && !keepsSizeInStandby(leaving)) tabFrames.delete(leaving);
  // Edit mode a page asked for belongs to that page's tab, not to whichever tab comes next.
  if (leaving && leaving !== currentWindows().tabs[normalized] && pageKeyTabs.has(leaving)) {
    pageKeyTabs.delete(leaving);
    if (inputState().bypass) setCmdBypassEnabled(false);
  }
  // Vimium's `^` goes back to the tab you came from, so the one being left is remembered.
  if (leaving && leaving !== currentWindows().tabs[normalized]) currentWindows().previousTab = leaving;
  currentWindows().activeTabIndex = normalized;
  currentWindows().win = currentWindows().tabs[normalized];
  inputTrace.mark("tab", { index: normalized });
  inputState().clicks.reset();
  inputState().insertMode = false;
  if (currentWindows().win) insertModeOwners.delete(currentWindows().win);
  // The preload mirrors this flag and skips redundant IPC, so tell the tab we
  // just cleared it. Without this its focused input keeps thinking native
  // delivery is armed and its keys go back through the renderer, where they
  // arrive with keyCode 0.
  sendToTabFrames(currentWindows().win, "tweb-shortcuts-mode", shortcutModeMessage());
  // The new tab's overlay state is its own; its preload reports it again on its next mode change.
  inputState().textMode = false;
  syncInputSource();
  // The other tab's caret says nothing about this one, and its preload only
  // reports on focus — which switching soleWindows.tabs does not fire.
  moveTerminalCaret(null);
  // Zoom is shared per origin in Chromium, so a sibling tab on the same host can
  // have moved it, and a zoom step made on another tab was only applied there.
  // Only the active tab is ever painted, so applying the pane's factor on
  // activation is what keeps every tab at it — see `paneZoomFactor`.
  const zoomFactor = effectiveZoomFactor(currentWindows().win);
  if (!currentWindows().win.isDestroyed() && currentWindows().win.webContents.getZoomFactor() !== zoomFactor) {
    currentWindows().win.webContents.setZoomFactor(zoomFactor);
  }
  // Cell size in CSS pixels depends on the zoom just restored.
  broadcastCellMetrics();
  // Do not delete the current image first: the next frame reuses the same image
  // id and replaces it in place. Deleting would uncover the bare terminal until
  // the new tab paints, which reads as a flicker on every switch.
  updatePaintingState();
  // A Chrome-engine tab's first fresh frame is a device-pixel capture, ~70ms away, so the frame it
  // last showed goes up at once and the capture replaces it. An Electron tab repaints in a few ms
  // and keeps no frame while in the background.
  const kept = tabFrames.get(currentWindows().win);
  if (kept && kept.generation === currentFrames().generation && !kept.image.isEmpty() && currentPane().visible
    && !inputState().floating) {
    queueFrame(currentWindows().win, kept.image, true);
  }
  currentWindows().win.webContents.invalidate();
  updatePaneTitle();
  sendTabState();
  scheduleWindowSessionSave();
  if (debugLogging) console.error(`tweb: tab active ${tabLabel(currentWindows().win, normalized)}`);
  // Going to a tab gives it its sound back (audio-focus.cjs); without this it waited for the poll.
  scheduleAudioSettle();
}

function cycleTab(direction) {
  if (currentWindows().tabs.length > 1) activateTab(currentWindows().activeTabIndex + direction);
}

function closeTab(index = currentWindows().activeTabIndex) {
  const tab = currentWindows().tabs[index];
  if (!tab || tab.isDestroyed()) return;
  const url = tab.webContents.getURL();
  if (isRestorableUrl(url)) {
    currentWindows().closedTabs.push({ url, engine: tabEngine(tab) });
    if (currentWindows().closedTabs.length > 25) currentWindows().closedTabs.shift();
  }
  if (currentWindows().tabs.length === 1) {
    // A per-pane engine serves exactly one pane, so its last tab IS the last tab and quitting
    // is right. A host serving several panes must NOT quit the process — that takes every
    // other pane down too. Close just this pane instead; the `closed` handler's "last tab"
    // branch already does the same, but this path reaches app.quit() first.
    if (hostedRuntime && paneRegistry.size > 1) closePane(currentPane(), "last tab closed");
    else app.quit();
    return;
  }
  tab.close();
}

function restoreClosedTab() {
  const closed = currentWindows().closedTabs.pop();
  if (!closed) return;
  // String entries are from a pane process started before per-tab engines existed.
  const { url, engine } = typeof closed === "string" ? { url: closed, engine: null } : closed;
  if (!engine || engine === pageBackend.kind) {
    openTabRouted(currentWindows().win, url, true);
    return;
  }
  const record = currentPane();
  pageBackend.ensureEngine(engine).then(
    bindPane(() => record, () => createTab(url, true, undefined, undefined, { engine })),
    bindPane(() => record, () => openTabRouted(currentWindows().win, url, true)),
  );
}

function normalizeOmniboxInput(input) {
  const value = String(input || "").trim();
  if (!value) return null;
  if (/^(?:[a-z][a-z0-9+.-]*:\/\/|about:|data:|file:)/i.test(value)) return value;
  // A port this machine is listening on: `3000` is the dev server, not a search for the number.
  // Only a listening one, so a number nobody serves still searches.
  if (/^:?\d{2,5}$/.test(value)) {
    const port = Number(value.replace(":", ""));
    const listening = listeningPorts.find((entry) => entry.port === port);
    if (listening) return listening.url;
  }
  // Ahead of the host check: `w example.com` is a Wikipedia search, not a typo for a URL.
  const keyword = keywordSearch(value, keywordTable(settings.get("search.keywords")));
  if (keyword) return keyword.url;
  if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(value)) return `http://${value}`;
  if (!/\s/.test(value) && (/^[^/]+\.[^/]+(?:\/|$)/.test(value) || /^[^/]+:\d+(?:\/|$)/.test(value))) {
    return `https://${value}`;
  }
  return searchUrl(value, settings.get("search.engine"));
}

// Suggestions for what is typed in the omnibox, from `search.suggest` (off by default — see
// search-engines.cjs for why). Fetched here rather than in the page: the omnibox lives inside the
// page's own document, and a request from there would carry that site's origin and be subject to its
// CSP. A slow or failing provider just yields no rows; the omnibox never waits on it.
const SUGGEST_TIMEOUT_MS = 1500;

async function omniboxSuggestions(query) {
  const url = suggestUrl(query, settings.get("search.suggest"));
  if (!url) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUGGEST_TIMEOUT_MS);
  try {
    const response = await electron.net.fetch(url, { signal: controller.signal, credentials: "omit" });
    if (!response.ok) return [];
    const engine = settings.get("search.engine");
    return parseSuggestions(await response.text())
      .map((text) => ({ kind: "search", title: text, url: searchUrl(text, engine) }));
  } catch (error) {
    if (debugLogging) console.error(`tweb: omnibox suggestions failed: ${error.message}`);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

// History is shared by every pane and survives restarts, so the omnibox offers
// what the user visited anywhere — not just what this process happened to see.
// Append-only keeps concurrent panes from clobbering each other's writes.
const historyLimit = 200;
let lastHistoryAppend = { url: "", title: "" };
// Compaction reads and rewrites the whole file, so it is not free — but it is cheap next to
// how often visits happen, and letting the file grow all session was the actual bug.
const COMPACT_EVERY_APPENDS = 50;
let appendsSinceCompaction = 0;

function historyPath() {
  return path.join(app.getPath("userData"), "history.jsonl");
}

// Every pane shares this file, so appends and rewrites take the same lock. See
// history-lock.cjs for why carrying arrivals across the rewrite is not enough on its own.
function historyLockPath() {
  return `${historyPath()}.lock`;
}

function recordNavigationHistory(url, title = "") {
  if (!isRestorableUrl(url) || url.startsWith("tweb-action:")) return;
  const existing = navigationHistory.findIndex((entry) => entry.url === url);
  if (existing >= 0) navigationHistory.splice(existing, 1);
  navigationHistory.unshift({ url, title: String(title || url), recency: ++navigationSerial });
  if (navigationHistory.length > historyLimit) navigationHistory.length = historyLimit;

  // Pages retitle themselves constantly (counters, players, SPA routes). Append
  // once per visit, plus once more when a real title replaces the placeholder.
  const entryTitle = String(title || url);
  const repeat = url === lastHistoryAppend.url;
  const titleArrived = repeat
    && entryTitle !== lastHistoryAppend.title
    && lastHistoryAppend.title === lastHistoryAppend.url;
  if (repeat && !titleArrived) return;
  lastHistoryAppend = { url, title: entryTitle };

  try {
    const line = `${JSON.stringify({ url, title: entryTitle, at: Date.now() })}\n`;
    mkdirSync(path.dirname(historyPath()), { recursive: true });
    // Under the lock, so an append cannot resolve the pre-rename inode of a concurrent
    // compaction or delete and vanish with it.
    withHistoryLock(historyLockPath(), () => {
      appendFileSync(historyPath(), line, { encoding: "utf8", mode: 0o600 });
    });
  } catch (error) {
    if (debugLogging) console.error(`tweb: history append failed: ${error.message}`);
  }
  appendsSinceCompaction += 1;
  // Compaction used to run only at startup, so a long-lived pane grew its history file for
  // as long as it stayed open and only ever shrank it on the next launch. Checking here
  // costs one counter until the threshold, and the check inside compactHistory is what
  // decides whether a rewrite is actually warranted.
  if (appendsSinceCompaction >= COMPACT_EVERY_APPENDS) {
    appendsSinceCompaction = 0;
    compactHistory();
  }
}

/// Most recent first, one entry per URL.
function readGlobalHistory(limit = historyLimit) {
  let lines;
  try {
    lines = readFileSync(historyPath(), "utf8").split("\n");
  } catch (error) {
    if (error.code !== "ENOENT" && debugLogging) {
      console.error(`tweb: history read failed: ${error.message}`);
    }
    // Fall back to what this process has seen.
    return navigationHistory.map((entry) => ({ url: entry.url, title: entry.title }));
  }
  const seen = new Map();
  for (let index = lines.length - 1; index >= 0 && seen.size < limit; index -= 1) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (isRestorableUrl(entry?.url) && !seen.has(entry.url)) {
        seen.set(entry.url, { url: entry.url, title: entry.title || entry.url });
      }
    } catch (_) {
      // A torn line from a concurrent append; skip it.
    }
  }
  return [...seen.values()];
}

/// Every line, timestamps intact — what the history page needs and readGlobalHistory drops.
function readHistoryEntries() {
  try {
    return parseHistoryLines(readFileSync(historyPath(), "utf8").split("\n"));
  } catch (error) {
    if (error.code !== "ENOENT" && debugLogging) {
      console.error(`tweb: history read failed: ${error.message}`);
    }
    return [];
  }
}

// The file is small enough (hundreds of lines) that re-reading it per keystroke costs
// nothing, and skipping a cache means a delete can never leave a stale view behind.
function historyPageModel(query = "") {
  const model = historyDays(readHistoryEntries(), { query: String(query || "") });
  return { ...model, query: String(query || "") };
}

// Deleting rewrites the file, which races every other pane's appendFileSync: a visit
// recorded between the read and the rename would be silently lost. compactHistory has the
// same shape but fires once at startup; this fires whenever the user presses a key, so the
// window is far easier to hit. Re-read just before the rename and carry across whatever
// arrived, and back out entirely if another pane rewrote the file underneath us.
function deleteHistoryEntries(targets, query = "") {
  const rows = (Array.isArray(targets) ? targets : []).filter(
    (target) => target?.url && Number.isFinite(Number(target.dayStart)),
  );
  if (rows.length === 0) return historyPageModel(query);
  try {
    withHistoryLock(historyLockPath(), () => {
      const before = readFileSync(historyPath(), "utf8");
      const { lines: kept, removed } = removeEntries(before.split("\n"), rows);
      if (removed === 0) return;
      const { diverged, lines: arrived } = appendedSince(before, readFileSync(historyPath(), "utf8"));
      if (diverged) {
        if (debugLogging) console.error("tweb: history delete skipped; the file was rewritten underneath");
        return;
      }
      // A concurrent append can land on a row being deleted, so it is filtered too —
      // otherwise the row would reappear the moment the model was rebuilt.
      const carried = removeEntries(arrived, rows).lines;
      const final = [...kept, ...carried];
      const temporary = `${historyPath()}.${process.pid}.tmp`;
      writeFileSync(temporary, final.length ? `${final.join("\n")}\n` : "", { encoding: "utf8", mode: 0o600 });
      renameSync(temporary, historyPath());
      // The in-process omnibox list mirrors the file; leaving it would offer a URL the
      // user just deleted for the rest of this session.
      for (const row of rows) {
        const stale = navigationHistory.findIndex((entry) => entry.url === row.url);
        if (stale >= 0) navigationHistory.splice(stale, 1);
      }
      if (rows.some((row) => row.url === lastHistoryAppend.url)) lastHistoryAppend = { url: "", title: "" };
    });
  } catch (error) {
    if (error.code !== "ENOENT" && debugLogging) {
      console.error(`tweb: history delete failed: ${error.message}`);
    }
  }
  return historyPageModel(query);
}

// Compaction used to keep "the last N lines", which is the wrong unit: the file is
// append-per-visit, so a user who revisits the same pages loses history fastest. Measured
// on a real file, 824 lines held 267 distinct URLs and a 600-line trim would have kept 182
// of them. `compactLines` keeps the newest visit per URL instead.
//
// The rewrite races every other pane's appendFileSync — anything landing between the read
// and the rename goes to the old inode and dies there. So the file is re-read immediately
// before the rename and any arrivals are carried across, and if another pane rewrote it in
// the meantime this backs out entirely rather than clobbering that pane's work. Same shape
// as `deleteHistoryEntries`, which faces the identical race on a much shorter fuse.
function compactHistory() {
  try {
    withHistoryLock(historyLockPath(), () => {
      const before = readFileSync(historyPath(), "utf8");
      const compacted = compactLines(before.split("\n"));
      if (!compacted) return;
      const arrived = appendedSince(before, readFileSync(historyPath(), "utf8"));
      if (arrived.diverged) return;
      const body = [...compacted, ...arrived.lines];
      const temporary = `${historyPath()}.${process.pid}.tmp`;
      writeFileSync(temporary, `${body.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(temporary, historyPath());
      if (debugLogging) {
        const was = before.split("\n").filter((line) => line.trim()).length;
        console.error(`tweb: history compacted ${was} -> ${body.length} lines`);
      }
    });
  } catch (error) {
    if (error.code !== "ENOENT" && debugLogging) {
      console.error(`tweb: history compaction failed: ${error.message}`);
    }
  }
}

// Bookmarks (`b` / `B`, `:bookmark`). tweb's own live in bookmarks.jsonl beside history.jsonl and
// take the same lock, for the same reason: every pane appends from its own process. The user's
// Chrome bookmarks are read as a second, read-only source (bookmarks.cjs has the why).
function bookmarksPath() {
  return path.join(app.getPath("userData"), "bookmarks.jsonl");
}

// Chrome's own profile file. Overridable so a test or a non-Default profile can point elsewhere.
function chromeBookmarksPath() {
  return process.env.TWEB_CHROME_BOOKMARKS
    || path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome", "Default", "Bookmarks");
}

function readTwebBookmarks() {
  try {
    return foldBookmarkLines(readFileSync(bookmarksPath(), "utf8").split("\n"));
  } catch (error) {
    if (error.code !== "ENOENT" && debugLogging) console.error(`tweb: bookmarks read failed: ${error.message}`);
    return [];
  }
}

// `{entries, note}`: `note` says why Chrome's rows are missing, so an empty Chrome half is never
// mistaken for "you have no Chrome bookmarks". Missing file → no note (no Chrome, nothing to say).
function readChromeBookmarks() {
  let text;
  try {
    text = readFileSync(chromeBookmarksPath(), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { entries: [], note: "" };
    return { entries: [], note: `Chrome bookmarks unreadable (${error.code || error.message})` };
  }
  const entries = parseChromeBookmarks(text);
  return entries ? { entries, note: "" } : { entries: [], note: "Chrome bookmarks file is not in the expected format" };
}

function appendBookmarkLine(line) {
  mkdirSync(path.dirname(bookmarksPath()), { recursive: true });
  withHistoryLock(`${bookmarksPath()}.lock`, () => {
    appendFileSync(bookmarksPath(), line, { encoding: "utf8", mode: 0o600 });
  });
}

function bookmarksModel(query = "") {
  const tweb = readTwebBookmarks();
  const chrome = readChromeBookmarks();
  const all = mergeBookmarks(tweb, chrome.entries);
  const rows = filterBookmarks(all, query);
  return {
    query: String(query || ""),
    rows: rows.map((entry) => ({ url: entry.url, name: entry.name, folder: entry.folder || "", source: entry.source })),
    total: all.length,
    tweb: tweb.length,
    chrome: chrome.entries.length,
    note: chrome.note,
  };
}

// `:bookmark [name]`: this page, named as given or by its title. A URL already bookmarked is
// renamed rather than listed twice — the fold keeps the last line per URL.
function addBookmark(tab, name) {
  const url = tabUrl(tab);
  if (!url || isStartPage(url) || !isRestorableUrl(url)) return { ok: false, message: "nothing to bookmark on this page" };
  const existed = readTwebBookmarks().some((entry) => entry.url === url);
  const label = String(name || "").trim() || tabTitle(tab) || url;
  try {
    appendBookmarkLine(bookmarkLine(url, label));
  } catch (error) {
    return { ok: false, message: `bookmark failed: ${error.message}` };
  }
  return { ok: true, message: `${existed ? "renamed" : "bookmarked"}: ${label}` };
}

// Only tweb's own rows delete; a Chrome row is read-only and the model says so per row.
function deleteBookmark(url, query = "") {
  const target = String(url || "").trim();
  if (target && readTwebBookmarks().some((entry) => entry.url === target)) {
    try {
      appendBookmarkLine(tombstoneLine(target));
    } catch (error) {
      if (debugLogging) console.error(`tweb: bookmark delete failed: ${error.message}`);
    }
  }
  return bookmarksModel(query);
}

function omniboxModel() {
  const history = readGlobalHistory();
  // Open soleWindows.tabs always outrank history entries.
  const bookmarkCount = mergeBookmarks(readTwebBookmarks(), readChromeBookmarks().entries).length;
  const base = history.length;
  const tabEntries = currentWindows().tabs.flatMap((candidate, index) => {
    const url = tabUrl(candidate);
    // A start page is not somewhere to go back to; listed, its data URL filled a row.
    if (candidate.isDestroyed() || !url || isStartPage(url)) return [];
    return [{
      kind: "tab",
      index,
      url,
      title: tabTitle(candidate),
      recency: base + bookmarkCount + currentWindows().tabs.length - index,
    }];
  });
  // Bookmarks rank above history and below open tabs: something kept on purpose is a likelier
  // destination than something merely visited. Above history by recency when nothing is typed; once
  // something is, the fuzzy score decides, as it does for every row.
  const bookmarks = mergeBookmarks(readTwebBookmarks(), readChromeBookmarks().entries);
  // History rows sit at recency 1..base; bookmarks go above them, open tabs above both.
  const bookmarkEntries = bookmarks.map((entry, index) => ({
    kind: "bookmark", url: entry.url, title: entry.name, recency: base + bookmarks.length - index,
  }));
  return {
    // Empty on a start page, so `o` there opens on a blank line rather than a data: URL.
    current: isStartPage(tabUrl(currentWindows().win)) ? "" : tabUrl(currentWindows().win),
    entries: [
      ...tabEntries,
      ...bookmarkEntries,
      ...history.map((entry, index) => ({ ...entry, kind: "history", recency: base - index })),
      // Below history when nothing is typed (recency 0), matched like any row once something is:
      // `3000` finds the dev server without `localhost:`.
      ...listeningPorts.map((entry) => ({ kind: "port", url: entry.url, title: `localhost:${entry.port} · ${entry.command}`, recency: 0 })),
    ],
    // For the row that names the keyword search before Enter; the URL main opens is built the same way.
    keywords: keywordTable(settings.get("search.keywords")),
  };
}

// The original image file, fetched through the tab's own session so a signed-in image comes as
// the page sees it. Null when there is no fetchable URL (a canvas, a blob), the engine has no
// Electron session (Chrome, WebKit), or the bytes are not a format nativeImage decodes.
async function fetchOriginalImage(contents, src) {
  if (typeof src !== "string" || !/^(https?|data):/i.test(src)) return null;
  const session = contents?.session;
  if (!session || typeof session.fetch !== "function") return null;
  try {
    const response = await session.fetch(src);
    if (!response.ok) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length === 0 || buffer.length > 64 * 1024 * 1024) return null;
    const image = nativeImage.createFromBuffer(buffer);
    return image.isEmpty() ? null : image;
  } catch (error) {
    if (debugLogging) console.error(`tweb: image fetch failed: ${error.message}`);
    return null;
  }
}

// Copies an image and says which copy it made. The original keeps its full resolution and
// whatever is scrolled off screen; the fallback is the region as drawn, which is all a canvas or a
// video frame has. The capture waits a tick so the renderer can drop its visual outline first —
// it works for img, canvas, SVG and video in offscreen Chromium, where copyImageAt may not
// update the pasteboard.
async function copyImageToClipboard(tab, contents, value) {
  const say = (text) => sendToMainTabFrame(tab, "tweb-flash", text);
  const original = await fetchOriginalImage(contents, value?.src);
  if (original) {
    clipboard.writeImage(original);
    const { width, height } = original.getSize();
    say(`image ${width}×${height}`);
    return;
  }
  if (![value?.x, value?.y, value?.width, value?.height].every(Number.isFinite)) {
    say("image copy failed");
    return;
  }
  const rect = {
    x: Math.max(0, Math.round(value.x)),
    y: Math.max(0, Math.round(value.y)),
    width: Math.max(1, Math.round(value.width)),
    height: Math.max(1, Math.round(value.height)),
  };
  await new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const image = await contents.capturePage(rect);
    if (image.isEmpty()) {
      say("image copy failed");
      return;
    }
    clipboard.writeImage(nativeImage.createFromBuffer(image.toPNG()));
    const { width, height } = image.getSize();
    say(`image ${width}×${height} · as shown`);
  } catch (error) {
    if (debugLogging) console.error(`tweb: image copy failed: ${error.message}`);
    say("image copy failed");
  }
}

function tabListModel() {
  return {
    activeIndex: currentWindows().activeTabIndex,
    tabs: currentWindows().tabs.map((candidate, index) => ({
      index,
      title: tabTitle(candidate),
      url: tabDisplayUrl(candidate),
      // Tabs in one pane can sit on different engines (a Chrome tab for Okta beside Electron
      // ones), and the list is where the user picks one — so it says which.
      engine: candidate.isDestroyed() ? null : tabEngine(candidate),
    })),
  };
}

function tabStateModel() {
  const active = currentWindows().win;
  const lists = pinLists(settings);
  return {
    activeIndex: currentWindows().activeTabIndex,
    count: currentWindows().tabs.length,
    tabs: currentWindows().tabs.flatMap((candidate, index) => candidate.isDestroyed() ? [] : [{
      index,
      title: tabTitle(candidate),
      engine: tabEngine(candidate),
    }]),
    // The engine badge (preload `renderEngineBadge`) and the pin table its link check uses.
    engine: active && !active.isDestroyed() ? engineBadgeModel({
      url: active.webContents.getURL(),
      tabEngine: tabEngine(active),
      paneEngine: pageBackend.kind,
      lists,
      availability: engineAvailability,
      remote: Boolean(remote),
    }) : null,
    pins: pinTable(lists),
    // The agent badge: driving, or the controller linked to the pane.
    presence: presenceLib.presenceModel(panePresence(), Date.now()),
  };
}

function sendTabState(tab = currentWindows().win) {
  sendToMainTabFrame(tab, "tweb-tab-state", tabStateModel());
}

// Toggles the active pane's page between the tmux pane and an OS desktop window.
// Sends the `float` or `pin` agent RPC, which flips `inputState().floating` and
// re-runs `updatePaintingState`. The same webContents is redirected, so the
// page state carries over — this is a view toggle, not a session toggle.
//
// `fullscreen` opens the viewer in OS fullscreen instead of a centered window.
// It only applies when turning floating ON; turning OFF clears it regardless.
let fullscreenFloat = false;
// The fullscreen display's content size, captured once the macOS fullscreen animation
// finishes. `updatePaintingState` runs every second from the watchdog and would
// otherwise resize the offscreen tab back to the pane's size, clobbering the
// fullscreen resolution.
let fullscreenSize = null;
// How much the fullscreen tab's surface is shrunk below the size the viewer reports, and the
// zoom that compensates. 1 whenever nothing is being compensated for.
//
// WHY. An offscreen window's `deviceScaleFactor` is fixed when the window is constructed
// (`browserWindowOptions`), from the PRIMARY display — and there is no runtime setter, verified
// under Electron 43.2.0: `setDeviceScaleFactor` is undefined on both webContents and
// BrowserWindow. Fullscreen float deliberately opens on a DIFFERENT monitor so the terminal
// stays visible, and that monitor need not have the primary's scale factor. Here, primary is
// 1728x1117 @2x and the external is 2560x1440 @1x, so `setContentSize(2560, 1440)` rendered
// 5120x2880 — four times the pixels the monitor can show, every one of them thrown away by the
// viewer's canvas. Measured, that alone set the ceiling:
//
//   5120x2880  q92  87.4ms  8.51MB   11fps
//   2560x1440  q92  ~20ms   2.13MB   ~48fps
//
// The fix without recreating the window: ask for proportionally fewer DIPs so the fixed dsf
// lands the frame at the monitor's real pixel count, and divide the zoom by the same factor so
// the CSS viewport is unchanged. Verified the layout is identical — at contentSize 2560x1440
// zoom 0.8 the page saw CSS 3200x1800, and at contentSize 1280x720 zoom 0.4 it saw CSS 3200x1800
// again, with the frame down from 5120x2880 to 2560x1440.
let fullscreenScale = 1;

/// The surface scale for a fullscreen float shown on `display`.
function fullscreenScaleFor(display) {
  return fullscreenSurfaceScale(display?.scaleFactor, renderScaleFactor());
}

/// The zoom a tab should be at, including any fullscreen surface compensation.
///
/// Every site that restores zoom goes through here, so the compensation cannot be undone by the
/// watchdog, a navigation, or a tab switch putting the user's own factor back.
function effectiveZoomFactor(tab) {
  const base = tabZoomFactors.get(tab) ?? defaultZoomFactor();
  if (fullscreenScale === 1) return base;
  // Only the tab that is actually floating fullscreen is compensated.
  if (!floatingTabs.has(tab)) return base;
  return base * fullscreenScale;
}

/// Draws the pane's float status line, centred.
///
/// Written from three places, not one: `toggleFloat` puts it up, and both fullscreen
/// transitions change which label is CORRECT — `toggle-fullscreen` on an already-floating
/// viewer used to leave "FLOATING" on screen while the page was fullscreen on another monitor.
function writeFloatStatus() {
  if (!inputState().floating || quitting) return;
  // The Kitty placement goes first: it is the last frame the pane was showing and it sits on
  // top of the terminal text, so the status line would be drawn behind it.
  deletePlacement();
  const label = fullscreenFloat ? "FULLSCREEN\npage on another monitor, press w to pin"
    : "FLOATING\npage in an OS window, press w to pin";
  const cells = currentFrames().cells;
  writerFor(currentPane()).write(centeredStatusSequence(label, cells.cols, cells.rows));
}

// No display server: Linux reached over SSH, where the engine runs on Ozone headless (see
// crates/twebd/src/chromium_platform.rs). Anything that needs a real OS window has nowhere to go.
const headlessEngine = process.platform === "linux"
  && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;

function toggleFloat(fullscreen = false, { restoreFocus = true } = {}) {
  const state = inputState();
  // Floating moves the page into an OS window on the machine the ENGINE runs on. Headless, that
  // window exists and is drawn into nothing, so the pane would show "FLOATING" over a page no one
  // can see or reach — said instead, and the page stays in the pane.
  if (!state.floating && headlessEngine) {
    sendToMainTabFrame(currentWindows().win, "tweb-flash",
      "Floating needs a display; this engine runs headless");
    return;
  }
  const wasFullscreen = fullscreenFloat;
  state.floating = !state.floating;
  fullscreenFloat = state.floating ? fullscreen : false;
  if (!state.floating) fullscreenSize = null;
  // Cleared BEFORE `updatePaintingState`, which reconciles every tab's surface and reads the
  // scale through `effectiveZoomFactor`. Left set, a pinned tab would go back to the pane at a
  // zoom divided for a monitor it is no longer on. `enter-full-screen` sets it again.
  if (!fullscreenFloat) fullscreenScale = 1;
  updatePaintingState();
  updatePaneTitle();
  // When floating, the page leaves the terminal pane — the user sees bare terminal,
  // not the page. Write a centered status line directly to the pane writer (ANSI to
  // the pane's stdout), so it shows in the terminal itself, not in the page's preload.
  // This is tmux-independent and per-pane: it goes to the pane's own tty/fd.
  if (state.floating && !quitting) {
    // Delete the Kitty graphics placement first — it is the last frame the pane was
    // showing, and it sits on top of the terminal text. Without deleting it the
    // status line would be hidden behind the placement.
    writeFloatStatus();
  }
  // On pin: restore focus. Fullscreen never took it (showInactive), so app.hide
  // would only withdraw the terminal that already has it. tmux selection still
  // needs restoring — the client may have wandered to another window.
  if (!state.floating) {
    showPageBackInPane();
    if (restoreFocus) restoreFocusFromFloat({ skipHide: wasFullscreen });
  }
}

// The pane taking the page back from the OS window: on a pin, and on the window being closed. The
// close used to do only half of it — it cleared the floating flag and sent a frame, but never the
// screen clear, so "FLOATING · page in a window" stayed in the pane as terminal text under the page,
// and on a pane that was not repainting the page did not come back at all.
function showPageBackInPane() {
  // Clear the status text so the returning page is not obscured by it.
  // ESC[2J clears the screen; the next frame replaces the placement.
  writerFor(currentPane()).write(`\x1b[2J`);
  // Floating deleted the placement (`writeFloatStatus`), and nothing put it back: the next
  // frame was trusted to, but a still page paints no next frame, and a small one goes out as a
  // patch placed over a base that is no longer there. The pane stayed black until a key or a
  // click made the page paint. The terminal still holds the image, so re-placing it covers the
  // pane at once, and a whole frame from the cache (or a forced paint) brings it up to date.
  //
  // Only when the pane is on screen. tmux `allow-passthrough=all` forwards a hidden pane's
  // passthrough to whatever window the client is viewing, so an ungated re-place drew this
  // page over another window — and nothing there deletes it, because that window's panes do
  // not own the image. `repaintActiveTab` has the same gate; the next reveal places it.
  if (currentPane().visible) replacePlacement();
  repaintActiveTab();
  // The cached frame predates the float; whatever the page did in the OS window since then
  // arrives with a fresh paint.
  const tab = currentWindows().win;
  if (tab && !tab.isDestroyed()) tab.webContents.invalidate();
}

// Returns focus to the tmux pane after floating ends. Two layers must be
// restored, and neither is automatic:
//
//   OS focus — the viewer window took it when it showed. Closing the window
//   does NOT hand it back on macOS; the terminal stays behind whatever app
//   was next in the MRU order. `app.hide()` withdraws this process so the
//   terminal receives focus again.
//
//   tmux selection — the pane may have been in a different session/window than
//   the one the user is currently viewing. `select-window` + `select-pane`
//   puts the tmux client back where it was when float started.
//
// `vis().placement` carries the live session/window/pane the pane occupies, so
// no snapshot is needed at float-start time: the pane does not move while it is
// floating (it has no UI to trigger a break-pane from), and a hosted pane's
// placement arrives over its own connection.
function restoreFocusFromFloat({ skipHide = false } = {}) {
  const placement = vis().placement;
  if (placement?.paneId) {
    // select-window before select-pane: the pane must be in a visible window
    // for the client to land on it.
    if (placement.windowId) {
      execFile("tmux", ["select-window", "-t", placement.windowId], { timeout: 1000, stdio: "ignore" }, () => {});
    }
    execFile("tmux", ["select-pane", "-t", placement.paneId], { timeout: 1000, stdio: "ignore" }, () => {});
  }
  // Fullscreen never took OS focus (showInactive), so there is nothing to hand back.
  if (skipHide) return;
  // Withdraw this process so the terminal — the app the user launched tweb
  // from — receives OS focus. Without this the floating viewer is gone but
  // focus stays with this Electron process, invisible and inactive.
  app.hide();
}


/// Moves OS focus to the terminal showing this pane, WITHOUT closing the floating window.
///
/// `restoreFocusFromFloat` cannot do this: it hands focus over by hiding this whole process,
/// which takes the floating window with it. Keeping the window means naming the app to focus
/// instead, and that is what `terminal-focus.cjs` resolves — see there for the ancestry walk
/// and why the terminal is several levels above the client's tty.
function focusTerminalFromFloat() {
  const placement = vis().placement;
  if (!placement?.paneId) {
    // No pane to go to. A bare-terminal engine has no tmux placement at all, and silently
    // doing nothing reads as the key being broken.
    return { ok: false, reason: "this pane is not in tmux" };
  }
  // tmux first: the client may be looking at another window, and focusing the terminal app
  // before selecting the pane would show the user the wrong window for a frame.
  if (placement.windowId) {
    try {
      execFileSync("tmux", ["select-window", "-t", placement.windowId], { timeout: 1000, stdio: "ignore" });
    } catch (error) { void error; }
  }
  try {
    execFileSync("tmux", ["select-pane", "-t", placement.paneId], { timeout: 1000, stdio: "ignore" });
  } catch (error) { void error; }

  const bundle = terminalAppForPane(placement);
  if (!bundle) return { ok: false, reason: "no terminal application found" };
  // `open -a` rather than AppleScript: it needs no automation permission, which an
  // osascript `activate` does — and a permission prompt in the middle of a focus key is
  // worse than the key not working.
  try {
    execFile("open", ["-a", bundle], { timeout: 2000 }, () => {});
  } catch (error) {
    return { ok: false, reason: error.message };
  }
  return { ok: true, bundle };
}

/// The terminal application showing `placement`, or null.
function terminalAppForPane(placement) {
  try {
    const clients = execFileSync(
      "tmux",
      ["list-clients", "-F", "#{client_tty}\t#{client_activity}", "-t", placement.session || ""],
      { encoding: "utf8", timeout: 1000 },
    );
    const tty = preferredClientTty(clients);
    if (!tty) return null;
    // `ps -t` takes the tty without its /dev/ prefix.
    const shortTty = tty.replace(/^\/dev\//, "");
    const ttyPids = parseTtyPids(execFileSync("ps", ["-t", shortTty, "-o", "pid="], {
      encoding: "utf8", timeout: 1000,
    }));
    if (!ttyPids.length) return null;
    const table = parseProcessTable(execFileSync("ps", ["-Ao", "pid=,ppid=,comm="], {
      encoding: "utf8", timeout: 2000, maxBuffer: 8 * 1024 * 1024,
    }));
    // From the shallowest process on the tty: the deeper ones are its own children and walking
    // from them reaches the same terminal by a longer path.
    for (const pid of ttyPids) {
      const found = findTerminalApp(table, pid);
      if (found) return found.bundle;
    }
    return null;
  } catch (error) {
    if (debugLogging) console.error(`tweb: terminal lookup failed: ${error.message}`);
    return null;
  }
}

/// Brings a floating window back to the front and gives it OS focus.
///
/// The easy direction — the window belongs to this process. `app.focus({ steal: true })` is
/// what makes it work when the terminal currently has focus; without the steal, macOS leaves
/// the window behind the app the user is actually in.
function focusFloatWindow() {
  const display = displayWindows.get(currentWindows().win);
  if (!display || display.isDestroyed()) return { ok: false, reason: "not floating" };
  app.focus({ steal: true });
  display.show();
  display.focus();
  return { ok: true };
}

// The frame whose caret the terminal cursor shows, per tab, on the Chrome engine (see "caret").
const caretOwners = new WeakMap();

function handleNativeShortcut(tab, action, value, sourceFrame = null) {
  // `toggle-float` and `toggle-fullscreen` are view toggles, not browser shortcuts —
  // they work regardless of vimium mode.
  if (action === "toggle-float") { toggleFloat(); return; }
  // Move focus between the floating window and the pane that spawned it, without changing
  // which of them exists. Finding one or the other on a busy desktop is the whole point, so
  // the failure has to be visible rather than a key that does nothing.
  if (action === "focus-terminal") {
    const outcome = focusTerminalFromFloat();
    if (!outcome.ok) console.error(`tweb: focus terminal failed: ${outcome.reason}`);
    return;
  }
  if (action === "focus-float") {
    const outcome = focusFloatWindow();
    if (!outcome.ok) console.error(`tweb: focus float failed: ${outcome.reason}`);
    return;
  }
  if (action === "toggle-fullscreen") {
    // If already floating, just flip fullscreen on the existing viewer.
    if (inputState().floating) {
      const display = displayWindows.get(currentWindows().win);
      if (display && !display.isDestroyed()) display.setFullScreen(!display.isFullScreen());
    } else {
      toggleFloat(true);
    }
    return;
  }
  // An answer to a permission prompt over the page, and the `:permit` family. Not behind the
  // shortcut gate: a prompt must be answerable whatever mode the pane is in.
  if (action === "permission-answer") {
    answerPermissionPrompt(tab, Number(value?.id), String(value?.answer || "deny"));
    return;
  }
  if (action === "site-permission") {
    handleSitePermissionCommand(tab, value);
    return;
  }
  if (action === "clear-data") {
    handleClearDataCommand(tab, value);
    return;
  }
  if (action === "page-keys") {
    pageKeysWanted(tab, value === true);
    return;
  }
  // A link the user clicked to a site pinned to another engine (the preload held it back). Not a
  // shortcut: it works with vimium off, and the page has already been told nothing.
  if (action === "pinned-link") {
    const url = typeof value === "string" ? value : "";
    if (/^https?:/i.test(url) && !tab.isDestroyed() && !followPin(tab, url, "link")) void tab.webContents.loadURL(url);
    return;
  }
  // The engine and tab badges are clicked, not typed, and they stay on screen with shortcuts off
  // (Ctrl-/). Behind the gate below their menus opened and then did nothing.
  if (tab === currentWindows().win && !tab.isDestroyed()) {
    if (action === "switch-engine") {
      const engine = engineKind(value);
      if (engine) void switchTabEngine(tab, engine);
      else sendToMainTabFrame(tab, "tweb-flash", `Unknown engine "${value ?? ""}": electron, chrome or webkit`);
      return;
    }
    if (action === "activate-tab") {
      if (Number.isInteger(value) && value >= 0 && value < currentWindows().tabs.length) activateTab(value);
      return;
    }
    if (action === "open-devtools") {
      openDevToolsPane(tab);
      return;
    }
    if (action === "close-tab-from-badge") {
      if (Number.isInteger(value)) closeTab(value);
      return;
    }
  }
  if (!inputState().vimium || tab !== currentWindows().win || tab.isDestroyed()) return;
  if (debugLogging) console.error(`tweb: native shortcut ${action}`);
  const contents = tab.webContents;
  switch (action) {
    case "history-back":
      if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
      break;
    case "history-forward":
      if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
      break;
    case "previous-tab": cycleTab(-1); break;
    case "next-tab": cycleTab(1); break;
    // Vimium's g0 / g$ / ^ / yt / R.
    case "first-tab": if (currentWindows().tabs.length) activateTab(0); break;
    case "last-tab": if (currentWindows().tabs.length) activateTab(currentWindows().tabs.length - 1); break;
    case "previous-visited-tab": {
      const index = currentWindows().tabs.indexOf(currentWindows().previousTab);
      if (index >= 0 && !currentWindows().previousTab.isDestroyed()) activateTab(index);
      break;
    }
    case "duplicate-tab": {
      const url = contents.getURL();
      if (url) openTabRouted(tab, url, true);
      break;
    }
    // The WebKit engine has no cache-bypassing reload; a plain one is the closest it has.
    case "reload-hard":
      if (typeof contents.reloadIgnoringCache === "function") contents.reloadIgnoringCache();
      else contents.reload();
      break;
    case "list-tabs":
      sendToTabFrames(tab, "tweb-tabs", tabListModel());
      break;
    case "omnibox-model":
      sendToFocusedTabFrame(tab, "tweb-omnibox", omniboxModel());
      // For the next one: the omnibox opens on what is known and never waits on lsof.
      void refreshListeningPorts();
      break;
    // `seq` travels back so the page can drop a reply to a query it has already moved past.
    case "omnibox-suggest": {
      const seq = value?.seq;
      const query = String(value?.query || "");
      omniboxSuggestions(query).then((suggestions) => {
        if (!tab.isDestroyed()) sendToFocusedTabFrame(tab, "tweb-omnibox-suggest", { seq, query, suggestions });
      });
      break;
    }
    // The page re-asks on every keystroke so the filter runs over the whole file rather
    // than over a slice the renderer happens to be holding.
    case "bookmarks-model":
      sendToFocusedTabFrame(tab, "tweb-bookmarks", bookmarksModel(value?.query));
      break;
    case "bookmark-delete":
      sendToFocusedTabFrame(tab, "tweb-bookmarks", deleteBookmark(value?.url, value?.query));
      break;
    case "bookmark-add":
      sendToMainTabFrame(tab, "tweb-flash", addBookmark(tab, value).message);
      break;
    case "history-model":
      sendToFocusedTabFrame(tab, "tweb-history", historyPageModel(value?.query));
      break;
    case "history-delete":
      sendToFocusedTabFrame(tab, "tweb-history", deleteHistoryEntries(value?.rows, value?.query));
      break;
    // Printing and the downloads list share one story: where a file landed. The page asks
    // for the model on every keystroke, like history, so the filter runs over the whole
    // file rather than over a slice the renderer happens to be holding.
    case "print":
      void printPageToPdf(tab);
      break;
    // The paper tier is its own action rather than a flag on "print", so nothing that
    // already asks to print can start putting ink on paper by accident.
    case "print-paper":
      void printPageToPdf(tab, { paper: true });
      break;
    case "downloads-model":
      sendToFocusedTabFrame(tab, "tweb-downloads", downloadsPageModel(value?.query));
      break;
    case "cancel-transfer":
      cancelTransfer(value);
      break;
    case "file-chooser-completion":
      sendToFocusedTabFrame(tab, "tweb-file-chooser-completion", {
        value: String(value?.value || ""),
        ...fileChooserCompletion(value?.value, value?.accept),
      });
      break;
    case "file-chooser-resolve":
      resolveFileChooser(tab, value);
      break;
    // The tab list closes a specific row; the bare shortcut closes the active tab.
    case "close-tab":
      // Closing from the list keeps it open, so it has to be redrawn — but only
      // then: sending the model unprompted would pop the list open.
      refreshTabListAfterClose = Number.isInteger(value);
      closeTab(Number.isInteger(value) ? value : currentWindows().activeTabIndex);
      break;
    // The × in the tab badge's popover. Separate from `close-tab` because that one sets
    // `refreshTabListAfterClose`, which pushes the full `T` list model and would pop the big list
    // open over the popover. The popover redraws from the ordinary tab state instead.
    case "restore-tab": restoreClosedTab(); break;
    case "reload": contents.reload(); break;
    case "zoom-in": setBrowserZoom("in"); break;
    case "zoom-out": setBrowserZoom("out"); break;
    case "zoom-reset": setBrowserZoom("reset"); break;
    case "find": {
      const query = String(value?.query || "");
      if (query) {
        const step = findStep(findSessionByTab.get(tab) ?? FIND_IDLE, query, value?.forward !== false);
        setFindSession(tab, step.state);
        if (debugLogging) console.error(`tweb: find ${JSON.stringify(query)} findNext=${step.options.findNext} forward=${step.options.forward}`);
        contents.findInPage(query, step.options);
      }
      break;
    }
    // The bar opened or closed in `sourceFrame`. Opening starts from no query, as the bar does.
    case "search-bar":
      if (value === true && sourceFrame) {
        searchBarOwnerByTab.set(tab, sourceFrame);
        lastFindQueryByTab.delete(tab);
      } else if (!sourceFrame || searchBarOwnerByTab.get(tab) === sourceFrame) {
        searchBarOwnerByTab.delete(tab);
      }
      broadcastFindState(tab);
      break;
    // A key for the bar that reached another frame (the preload's `forwardSearchKey`).
    case "search-key": {
      const owner = liveSearchBarOwner(tab);
      if (owner && owner !== sourceFrame && readyFrameKeys(tab).has(frameKey(owner))) owner.send("tweb-search-key", value);
      // A bar whose frame is gone cannot close itself; without this every frame would keep
      // forwarding its keys to nothing.
      else if (!owner) broadcastFindState(tab);
      break;
    }
    case "stop-find":
      setFindSession(tab, endStep().state);
      if (debugLogging) console.error(`tweb: stop-find ${JSON.stringify(value)}`);
      contents.stopFindInPage(["clearSelection", "keepSelection", "activateSelection"].includes(value) ? value : "clearSelection");
      break;
    case "copy-text":
      clipboard.writeText(String(value || ""));
      break;
    // Inspect mode's `a`: the pick goes to the agent pane, not the clipboard.
    case "inspect-to-agent":
      void sendInspectToAgent(tab, value);
      break;
    // `gr`, the palette's Record row and `:record`.
    case "record-toggle":
      toggleRecording();
      break;
    // `gR` and the palette's Learn row.
    case "learn-toggle":
      toggleRecording({ learn: true });
      break;
    // `:decline`, and the palette row shown while an agent asks for a demonstration.
    case "learn-decline":
      if (activeRecording()?.goal) void declineRecording();
      else sendToMainTabFrame(tab, "tweb-flash", "no demonstration was asked for");
      break;
    // A click or a committed field change, from a frame of a tab being recorded.
    case "record-event":
      recordPageEvent(tab, value);
      break;
    // The address the tab actually settled on, which the page cannot always see:
    // a subframe reports its own URL, and a cross-origin one cannot read the top.
    case "copy-url":
      clipboard.writeText(contents.getURL());
      break;
    case "chrome-current":
      handOffToChrome(contents.getURL());
      break;
    case "chrome-pane":
      openInChromePane(tab, contents.getURL(), null);
      break;
    // The `y` menu's image rows and `v`'s image pick: the original through the tab's session, else
    // the pixels shown (copyImageToClipboard).
    case "copy-image":
      void copyImageToClipboard(tab, contents, value);
      break;
    // `yl` with nothing picked: the tab's own title and address, which a subframe cannot read.
    // `y` in a subframe holding nothing the user pointed at: the top frame opens the menu.
    case "copy-menu-top": {
      const mainFrame = contents.mainFrame;
      if (mainFrame && !mainFrame.isDestroyed() && !mainFrame.detached) mainFrame.send("tweb-copy-menu");
      break;
    }
    case "copy-menu-owner":
      noteCopyMenuOwner(tab, sourceFrame, Boolean(value));
      break;
    // `yi`/`ys`/`yc`/`yf`: a label round across every frame, opened the way `f` opens one.
    case "copy-round":
      startHintRound(tab);
      sendToTabFrames(tab, "tweb-copy-round", String(value?.target || ""));
      break;
    case "copy-page-markdown":
      clipboard.writeText(markdownLink(contents.getTitle() || contents.getURL(), contents.getURL()));
      break;
    // Normal mode's `p` / `P` with no field focused.
    case "open-clipboard-url": {
      const text = clipboard.readText();
      const url = clipboardUrl(text);
      if (!url) {
        sendToMainTabFrame(tab, "tweb-flash", text.trim() ? "the clipboard holds no URL" : "the clipboard is empty");
        break;
      }
      if (value?.newTab) openTabRouted(tab, url, true);
      else if (!followPin(tab, url, "typed")) void contents.loadURL(url);
      break;
    }
    case "download":
      downloadUrl(contents, value);
      break;
    case "paste":
      contents.paste();
      break;
    case "context-menu-command":
      runBrowserContextMenuCommand(tab, value);
      break;
    case "context-menu-dismiss":
      contextMenuStateByTab.delete(tab);
      break;
    case "caret": {
      // Every same-origin frame runs this preload. A frame that just lost focus can
      // report after the new focused frame and otherwise move the shared terminal
      // cursor back to stale coordinates (or hide it). Only the frame Chromium says
      // owns focus may control the one terminal cursor.
      //
      // The Chrome engine cannot say: CDP has no synchronous "focused frame", and its
      // `focusedFrame` is always the main frame — so every caret reported from inside an
      // iframe was dropped, and an editor there (a claude.ai artifact) had no terminal cursor
      // at all. There the owner is the frame that last reported a caret: a report only comes
      // from a frame with focus (the preload checks `document.hasFocus()`), and a frame giving
      // up focus clears the cursor only if it still owns it. The WebKit engine has no focused
      // frame to ask either, so it takes the same rule.
      if (capability(contents, "focusedFrameIsMainOnly")) {
        const key = sourceFrame ? frameKey(sourceFrame) : null;
        if (!value && key && caretOwners.get(tab) && caretOwners.get(tab) !== key) break;
        caretOwners.set(tab, value ? key : null);
        moveTerminalCaret(value);
        break;
      }
      const focused = contents.focusedFrame;
      if (sourceFrame && focused && frameKey(sourceFrame) !== frameKey(focused)) break;
      moveTerminalCaret(value);
      break;
    }
    case "insert-mode": {
      // One owner per tab: the frame whose editable armed native keys. Focus moving from the top
      // document into an iframe's editor makes the top frame report "off" AFTER the iframe
      // reported "on" (its focusout runs late), and honouring that disarmed the editor that had
      // just taken focus. Only the owner, or the top frame when nobody owns it, turns it off.
      const key = sourceFrame ? frameKey(sourceFrame) : null;
      const owner = insertModeOwners.get(tab);
      if (value) {
        insertModeOwners.set(tab, key);
        inputState().insertMode = true;
      } else if (!owner || !key || owner === key) {
        insertModeOwners.delete(tab);
        inputState().insertMode = false;
      }
      syncInputSource();
      break;
    }
    case "text-mode":
      if (tab !== currentWindows().win) break;
      inputState().textMode = TEXT_MODES.has(value);
      syncInputSource();
      break;
    // Take the speakers back from whichever pane holds them. Only ever a deliberate
    // keypress: a page starting playback in a muted pane does not get to do this.
    case "reclaim-audio":
      claimAudio();
      break;
    // An overlay just went up. Painting is driven by Chromium's frame clock, so
    // without a nudge the hints would wait for the next tick to reach the pane.
    // The `?` help asks for this when it opens; it answers the frame that showed the help.
    case "runtime-info":
      if (sourceFrame && !sourceFrame.isDestroyed() && !sourceFrame.detached) {
        sourceFrame.send("tweb-runtime-info", runtimeInfoModel());
      }
      break;
    case "repaint":
      markInteractionActivity();
      contents.invalidate();
      break;
    // In shortcuts mode keys reach the page as synthetic events, which sites
    // that gate on isTrusted ignore. A page-level Escape has to be real.
    case "native-escape":
      dispatchNativeKey(contents, "Escape", "", [], 1);
      break;
    // A frame reporting how many targets it has for the round `f` just opened.
    case "hint-round":
      noteHintCount(tab, sourceFrame, value?.count);
      break;
    // The frame that owned the pick has run it. Every other frame still has badges up.
    case "hint-done":
      inputTrace.mark("pick", { id: hintRound(tab)?.id ?? null });
      endHintRound(tab);
      break;
    // No label in this frame's block starts with what has been typed. That is the ordinary
    // case — the label belongs to another frame — so the round only ends once EVERY frame
    // has said it, which is something only the engine can count.
    //
    // Counted against the frames that DREW badges, not every frame asked. A frame with nothing
    // to hint draws no picker and so never reports a miss — and on Google Meet two of the three
    // frames are like that. Counting them meant a wrong letter could never end the round: every
    // badge hid, the round stayed open, and each following `f` was appended to the typed label
    // (`zf`, `zff`) instead of starting new hints. Measured exactly that; it read as "`f` stopped
    // working" until Escape.
    case "hint-miss": {
      const round = hintRound(tab);
      if (!round || !round.open) break;
      // A miss for a prefix that is no longer the one being typed is stale.
      if (String(value?.typed ?? "") !== round.typed) break;
      round.missed.add(frameKey(sourceFrame));
      inputTrace.mark("miss", { id: round.id, typed: round.typed, missed: round.missed.size, drawn: round.drawn });
      if (round.missed.size >= round.drawn) endHintRound(tab);
      break;
    }
    // A frame that drew badges for this round no longer has them: something on the page side
    // tore its picker down (a mode change, a reload, a navigation) without a pick. The engine
    // cannot see that on its own, and an open round claims every key — measured on gestalt:
    // the round stayed open with no badge anywhere, `f` and every shortcut were appended to
    // the typed label, and only Escape got the pane back.
    case "hint-lost": {
      const round = hintRound(tab);
      if (!round || !round.open || value?.round !== round.id) break;
      inputTrace.mark("lost", { id: round.id });
      if (round.drawnKeys.has(frameKey(sourceFrame)) || drawnFrameGone(tab, round)) endHintRound(tab);
      break;
    }
    case "native-hover":
      if ([value?.x, value?.y].every(Number.isFinite)) {
        const { x, y } = pageToWindowPoint(contents, value);
        sendPointerEvent(tab, { type: "mouseMove", x, y });
      }
      break;
    case "native-click":
      if ([value?.x, value?.y].every(Number.isFinite)) {
        const { x, y } = pageToWindowPoint(contents, frameViewportPoint(tab, sourceFrame, value));
        sendPointerEvent(tab, { type: "mouseMove", x, y });
        // `count: 2` is a double click, which a target a page declared can ask for (its graph
        // opens a node on dblclick): the second press carries clickCount 2, as a mouse's does.
        const count = value.count === 2 ? 2 : 1;
        for (let clickCount = 1; clickCount <= count; clickCount += 1) {
          sendPointerEvent(tab, { type: "mouseDown", x, y, button: "left", clickCount, held: true });
          sendPointerEvent(tab, { type: "mouseUp", x, y, button: "left", clickCount });
        }
      }
      break;
    case "native-drag": {
      const from = value?.from;
      const to = value?.to;
      if (![from?.x, from?.y, to?.x, to?.y].every(Number.isFinite)) break;
      const start = pageToWindowPoint(contents, from);
      const end = pageToWindowPoint(contents, to);
      sendPointerEvent(tab, { type: "mouseMove", ...start });
      sendPointerEvent(tab, { type: "mouseDown", ...start, button: "left", clickCount: 1, held: true });
      for (const ratio of [0.34, 0.67, 1]) {
        sendPointerEvent(tab, {
          type: "mouseMove",
          x: Math.round(start.x + (end.x - start.x) * ratio),
          y: Math.round(start.y + (end.y - start.y) * ratio),
          button: "left",
          // Without the held button the page reads `buttons: 0` on every move and never sees a
          // drag at all — the same reason the terminal's own drag carries it.
          held: true,
        });
      }
      sendPointerEvent(tab, { type: "mouseUp", ...end, button: "left", clickCount: 1 });
      break;
    }
    case "frame-mode":
      sendToTabFrames(tab, "tweb-frame-mode", value);
      break;
    case "navigate": {
      const url = normalizeOmniboxInput(value);
      if (url && !followPin(tab, url, "typed")) void contents.loadURL(url);
      break;
    }
    case "new-tab": {
      const url = normalizeOmniboxInput(value);
      if (url) openTabRouted(tab, url, true);
      break;
    }
    case "open-external":
      openExternalUrl(tab, typeof value === "string" ? value : "");
      break;
    case "open-page-external":
      openExternalUrl(tab, contents.getURL());
      break;
  }
}

// The three IPC handlers all reach a window, so each resolves its pane from the tab that sent the
// message. `event.sender` is the only pane evidence an IPC message carries.
ipcMain.on("tweb-preload-ready", bindPane(
  (event) => tabPanes.get(BrowserWindow.fromWebContents(event.sender)),
  (event, info) => {
  const tab = BrowserWindow.fromWebContents(event.sender);
  const frame = event.senderFrame;
  if (!tab || !frame || frame.isDestroyed() || frame.detached) return;
  // A fresh document starts in normal mode, so the mirror has to follow.
  if (frame === tab.webContents.mainFrame) {
    inputState().insertMode = false;
    insertModeOwners.delete(tab);
    // Whatever the last page asked for went with it; the new one asks again once it has parsed.
    pageKeysWanted(tab, false);
    inputState().textMode = false;
    syncInputSource();
  }
  const key = frameKey(frame);
  if (info?.shortcutFrame) shortcutFrameKeys(tab).add(key);
  else shortcutFrameKeys(tab).delete(key);
  readyFrameKeys(tab).add(frameKey(frame));
  event.reply("tweb-shortcuts-mode", shortcutModeMessage());
  event.reply("tweb-keymap", parseKeymap(settings.get("keys.map")).pairs);
  // A new document in a recorded tab starts listening for clicks again.
  if (recordingForTab(tab)) event.reply("tweb-recording", { recording: true });
  if (tab === currentWindows().win && frame === tab.webContents.mainFrame) {
    event.reply("tweb-cell-metrics", cellMetrics());
    event.reply("tweb-tab-state", tabStateModel());
    // A download outlives the page that started it — clicking a link can navigate and
    // download at once. Without this the badge for a transfer still running would vanish
    // with the old document and never come back.
    event.reply("tweb-transfer", transferSummary(transfers, Date.now()));
  }
}));

ipcMain.on("tweb-shortcut", bindPane(
  (event) => tabPanes.get(BrowserWindow.fromWebContents(event.sender)),
  (event, message) => {
  if (!message || typeof message.action !== "string") return;
  const tab = currentWindows().tabs.find((candidate) => !candidate.isDestroyed() && candidate.webContents.id === event.sender.id);
  if (!tab) return;
  handleNativeShortcut(tab, message.action, message.value, event.senderFrame);
}));

// --- hint rounds across every frame ---
//
// `f` used to hint one frame: whichever had focus. A cross-origin frame's contents are
// unreachable from the parent by construction, so an embedded app — a Google Meet add-on
// panel, say — was hinted as ONE badge over the whole panel, and getting at a button inside
// took a second `f` after picking it. Two steps for one intention, and the first step put a
// badge over a panel rather than over its controls.
//
// Every frame draws its own badges at the same time now. The only thing that has to be agreed
// between them is the labels, since two frames each numbering from zero would both produce
// "a". The engine is the only party that sees every frame, so it collects the counts, divides
// one label space between them (hint-labels.cjs), and hands each frame its offset.
//
// A round is per tab, and there is at most one: a new `f` replaces whatever was open.
const hintRounds = new WeakMap();

// The frame whose copy menu is up, per tab, by frame key. Keys normally go to the focused frame,
// but the menu is opened in the top frame when `y` came from a subframe holding nothing (preload
// `copyMenuBelongsHere`) — on YouTube, an ad iframe that had focus. The second key has to reach
// the menu, so while one is up keys go to its frame. Kept by key, not by frame object: a
// navigation gives the frame a new token, and a menu that went with its document must not keep
// pulling keys away from the focused frame.
const copyMenuOwners = new WeakMap();

function noteCopyMenuOwner(tab, frame, open) {
  if (!tab || !frame) return;
  if (open) copyMenuOwners.set(tab, { frame, key: frameKey(frame) });
  else if (copyMenuOwners.get(tab)?.key === frameKey(frame)) copyMenuOwners.delete(tab);
}

function copyMenuOwnerFrame(tab) {
  const owner = tab && copyMenuOwners.get(tab);
  if (!owner) return null;
  const { frame, key } = owner;
  if (frame.isDestroyed() || frame.detached || frameKey(frame) !== key) {
    copyMenuOwners.delete(tab);
    return null;
  }
  return frame;
}

// How long to wait for the frames to answer. A SUBFRAME that has not replied by then is left
// out of the round rather than holding the hints back — the common case for a slow one is an ad
// iframe nobody wants to hint anyway.
//
// The main frame is never left out: it holds nearly every target, and a round closed without it
// draws nothing at all. On YouTube its collection takes longer than this wait while a video
// plays — measured 225ms against 120 — so the round closed with only an ad frame's 0, ended as
// empty, and `f` showed no hints; pressing again sometimes landed in a quicker moment, which
// read as "`f` works after a few presses". The cap only guards a main frame that never answers.
const HINT_ROUND_WAIT_MS = 120;
// Tells one round from the next, so a frame tearing down the previous round's badges cannot
// end the round that replaced it.
let hintRoundSerial = 0;
const HINT_ROUND_MAIN_FRAME_CAP_MS = 1500;

function hintRound(tab) {
  return hintRounds.get(tab) || null;
}

function endHintRound(tab, notify = true, endReason = "replaced") {
  const round = hintRounds.get(tab);
  if (!round) return;
  clearTimeout(round.timer);
  hintRounds.delete(tab);
  inputTrace.mark("end", { id: round.id, reason: endReason });
  if (notify) sendToTabFrames(tab, "tweb-hint-end");
}

// A frame has reported how many targets it has. The round closes when every frame that was
// asked has answered, or when the wait runs out.
function noteHintCount(tab, frame, count) {
  const round = hintRounds.get(tab);
  if (!round) return;
  const key = frameKey(frame);
  if (!round.expected.has(key) || round.counts.has(key)) return;
  round.counts.set(key, { frame, count: Number(count) || 0 });
  inputTrace.mark("count", { id: round.id, count: Number(count) || 0, main: key === round.mainKey });
  if (debugLogging) {
    console.error(`tweb: hint count ${round.counts.size}/${round.expected.size}`
      + ` ${String(frame.url || "").slice(0, 36)} = ${Number(count) || 0}`);
  }
  if (round.counts.size >= round.expected.size) closeHintRound(tab);
  else if (round.waitElapsed && key === round.mainKey) closeHintRound(tab);
}

// The subframe wait ran out. Close now unless the main frame is still collecting, in which case
// its own answer closes the round (noteHintCount) — or the cap does, if it never comes.
function hintRoundWaitElapsed(tab) {
  const round = hintRounds.get(tab);
  if (!round || round.open) return;
  round.waitElapsed = true;
  if (!round.mainKey || round.counts.has(round.mainKey)) {
    closeHintRound(tab);
    return;
  }
  round.timer = setTimeout(() => closeHintRound(tab),
    HINT_ROUND_MAIN_FRAME_CAP_MS - HINT_ROUND_WAIT_MS);
}

function closeHintRound(tab) {
  const round = hintRounds.get(tab);
  if (!round || round.open) return;
  clearTimeout(round.timer);
  round.open = true;
  // A fixed order, so the same page produces the same labels twice running: frames arrive
  // from `framesInSubtree` in tree order, and the counts map preserves insertion.
  const entries = [...round.counts.entries()];
  const { total, offsets } = shareLabels(entries.map(([key, entry]) => ({ key, count: entry.count })));
  round.total = total;
  inputTrace.mark("space", { id: round.id, total, answered: entries.length, asked: round.expected.size });
  if (total === 0) {
    endHintRound(tab, true, "empty");
    return;
  }
  for (const [key, entry] of entries) {
    if (entry.frame.isDestroyed() || entry.frame.detached) continue;
    entry.frame.send("tweb-hint-space", { offset: offsets[key], count: entry.count, total, round: round.id });
    // Only these frames will report misses; see `hint-miss`.
    if (entry.count > 0) {
      round.drawn += 1;
      round.drawnKeys.add(key);
    }
  }
}

// A reload or navigation replaces the document, and the new one comes with a new frame token —
// so the frame that drew is no longer in the tree, and the document now in its place reports
// the loss under a key the round has never seen. Measured: `f`, reload, then every key was
// still typed into the round with `hint-lost` arriving and being turned away.
function drawnFrameGone(tab, round) {
  const mainFrame = tab.webContents.mainFrame;
  const live = new Set([mainFrame, ...(mainFrame?.framesInSubtree || [])]
    .filter((frame) => frame && !frame.isDestroyed() && !frame.detached)
    .map(frameKey));
  return [...round.drawnKeys].some((key) => !live.has(key));
}

// `f`. Ask every frame that can answer, then divide the space between the ones that do.
function startHintRound(tab) {
  endHintRound(tab);
  const contents = tab.webContents;
  const mainFrame = contents.mainFrame;
  const frames = [mainFrame, ...(mainFrame?.framesInSubtree || [])].filter(Boolean);
  const ready = readyFrameKeys(tab);
  const expected = new Set();
  for (const frame of frames) {
    if (frame.isDestroyed() || frame.detached) continue;
    const key = frameKey(frame);
    if (ready.has(key)) expected.add(key);
  }
  if (debugLogging) {
    const detail = frames.map((f) => {
      const ok = ready.has(frameKey(f)) ? "+" : "-";
      return `${ok}${String(f.url || "about:blank").slice(0, 34)}`;
    }).join(" | ");
    console.error(`tweb: hint round asked=${expected.size}/${frames.length} ${detail}`);
  }
  if (expected.size === 0) {
    inputTrace.mark("round", { id: null, asked: 0, frames: frames.length });
    return;
  }
  const mainKey = mainFrame && expected.has(frameKey(mainFrame)) ? frameKey(mainFrame) : null;
  const round = {
    id: ++hintRoundSerial, expected, mainKey, counts: new Map(), open: false, waitElapsed: false,
    total: 0, drawn: 0, drawnKeys: new Set(), missed: new Set(), timer: null, typed: "",
  };
  round.timer = setTimeout(() => hintRoundWaitElapsed(tab), HINT_ROUND_WAIT_MS);
  hintRounds.set(tab, round);
  inputTrace.mark("round", { id: round.id, asked: expected.size, frames: frames.length });
}

// A key typed while a round is open. It cannot go to the focused frame alone: only one frame
// has focus and the badge being typed is as likely to be in another. So it goes to all of
// them, and each decides whether the label is in its own block.
function routeHintKey(tab, key) {
  const round = hintRounds.get(tab);
  if (!round || !round.open) return false;
  inputTrace.mark("hint-key", { id: round.id, key });
  if (key === "Escape") {
    endHintRound(tab);
    return true;
  }
  if (key === "Backspace") round.typed = round.typed.slice(0, -1);
  else round.typed += key.toLowerCase();
  round.missed.clear();
  // The round id lets a frame that has lost its badges say so; see `hint-lost`.
  sendToTabFrames(tab, "tweb-hint-key", key, round.id);
  return true;
}

// --- agent bridge ---

const agentPending = new Map();
let agentRequestSerial = 0;
// Console output is the first thing an agent debugging a frontend asks for, and
// it is gone by the time it thinks to ask, so keep a bounded rolling buffer.
const consoleLog = [];
const consoleLogLimit = 500;

function recordConsoleMessage(entry) {
  consoleLog.push({ ...entry, at: new Date().toISOString() });
  if (consoleLog.length > consoleLogLimit) consoleLog.splice(0, consoleLog.length - consoleLogLimit);
}

// Deliberately not pane-scoped: `recordConsoleMessage` appends to one process-wide ring buffer that
// `tweb console` reads, and each entry carries its own page url. Nothing here reaches a window.
function watchConsole(contents) {
  contents.on("console-message", (...args) => {
    // Electron ≥ 36 passes a single event object; older builds pass positionals.
    const [first, level, message, line, sourceId] = args;
    const detail = typeof first === "object" && first !== null && "message" in first
      ? { level: first.level, message: first.message, line: first.lineNumber, source: first.sourceId }
      : { level, message, line, source: sourceId };
    const numericLevels = ["debug", "info", "warning", "error"];
    const entry = {
      level: typeof detail.level === "number"
        ? numericLevels[detail.level] || "info"
        : String(detail.level ?? "info"),
      message: String(detail.message ?? ""),
      line: detail.line,
      source: detail.source,
      url: contents.getURL(),
    };
    recordConsoleMessage(entry);
    recordConsoleError(contents, entry);
  });
}

// The other half of "why is the page broken": the request that never came back. Same shape as
// the console buffer — bounded, process-wide, each entry carrying its own url — because by the
// time an agent thinks to ask, the request is long finished and Chromium keeps no history of it.
const networkLog = [];
const networkLogLimit = 200;

// Session-wide, registered once at startup rather than per tab. `webRequest` keeps exactly one
// listener per event per session, so a second registration *replaces* the first — a per-tab call
// would look like it was watching every tab while only ever watching the newest. Every tab
// already runs in `session.defaultSession` (see `setUpExtensions` for why no partition), so one
// registration covers all of them.
function watchNetwork() {
  // No filter: an agent debugging a page wants the whole picture, and the ring buffer is what
  // bounds the cost, not the filter.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    networkLog.push({
      id: details.id,
      webContentsId: details.webContentsId ?? null,
      url: details.url,
      method: details.method,
      resourceType: details.resourceType,
      statusCode: null,
      fromCache: false,
      timestamp: new Date().toISOString(),
    });
    if (networkLog.length > networkLogLimit) networkLog.splice(0, networkLog.length - networkLogLimit);
    // Not optional. A registered onBeforeRequest listener that returns without calling back
    // stalls every request in the session — the browser stops loading pages entirely.
    callback({});
  });
  session.defaultSession.webRequest.onCompleted((details) => {
    // Searched from the back because the matching entry is almost always the most recent one,
    // and a request whose entry has already aged out of the ring simply keeps no status.
    const entry = networkLog.findLast((candidate) => candidate.id === details.id);
    if (!entry) return;
    entry.statusCode = details.statusCode;
    entry.fromCache = Boolean(details.fromCache);
    if (details.statusCode >= 400) recordNetworkFailure(details, entry, details.statusCode, null);
  });
  // A request that never got a response at all — DNS, refused, blocked, aborted. Only a recording
  // reads these; `tweb network` shows such a request as one with no status. Each page engine's
  // session shim provides it (cdp/engine.cjs, webkit/engine.cjs); checked anyway, because a shim
  // without it threw here and took the engine's whole startup down with it — measured on the
  // Chrome engine: no agent socket, no page.
  const { webRequest } = session.defaultSession;
  if (typeof webRequest.onErrorOccurred === "function") {
    webRequest.onErrorOccurred((details) => {
      if (details.error === "net::ERR_ABORTED") return;
      const entry = networkLog.findLast((candidate) => candidate.id === details.id);
      recordNetworkFailure(details, entry, null, details.error);
    });
  }
}

ipcMain.on("tweb-agent-response", (_event, response) => {
  const settle = agentPending.get(response?.id);
  if (!settle) return;
  agentPending.delete(response.id);
  clearTimeout(settle.timer);
  if (response.error) settle.reject(new Error(response.error));
  else settle.resolve(response.result);
});

// Ask the active page's top frame to run an agent method.
function agentPageRequest(method, params, timeoutMs = 10000) {
  const tab = currentWindows().win;
  if (!tab || tab.isDestroyed()) throw new Error("no active tab");
  const id = ++agentRequestSerial;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      agentPending.delete(id);
      reject(new Error(`page did not answer ${method} within ${timeoutMs}ms`));
    }, timeoutMs);
    agentPending.set(id, { resolve, reject, timer });
    // The MAIN frame, not the focused one. Only the top frame answers an agent request — refs
    // are the `f` hint labels and a subframe's would collide — so sending to whichever frame
    // happens to hold focus means no reply at all when that is a subframe.
    //
    // This was survivable while a cross-origin subframe could not be a shortcut frame: delivery
    // fell back to the main frame on its own. Once every frame registers (see the preload's
    // `shortcutFrame`), focus inside an embedded app silently killed every agent call —
    // measured on a Google Meet add-on panel: `snapshot` timed out at 10s, `page-diag` at 3s,
    // while the page answered `eval` normally, because `eval` does not go through this path.
    sendToMainTabFrame(tab, "tweb-agent-request", { id, method, params });
  });
}

function runtimeInfoModel() {
  const tab = currentWindows().win && !currentWindows().win.isDestroyed() ? currentWindows().win : null;
  const frame = tab ? tabFrames.get(tab)?.image?.getSize() : null;
  return runtimeInfoRows({
    version: electron.app.getVersion(),
    appDir: __dirname,
    backend: currentWindows().win && !currentWindows().win.isDestroyed()
      ? tabEngine(currentWindows().win) : pageBackend.kind,
    electronVersion: process.versions.electron,
    chromiumVersion: process.versions.chrome,
    chromeInfo: pageBackend.engineFor("chrome")?.version,
    pane: ownTmuxPane,
    pid: process.pid,
    hosted: hostedRuntime,
    frames: {
      adaptive: adaptiveFrameRate,
      idle: idleFrameRate,
      max: maxActiveFrameRate,
      rate: currentWindows().activeFrameRate,
      size: frame ? { width: frame.width, height: frame.height } : null,
    },
    mode: inputState().bypass ? "bypass (keys go to the page)" : "shortcuts",
  });
}

function agentDiagnostics() {
  const tab = currentWindows().win && !currentWindows().win.isDestroyed() ? currentWindows().win : null;
  const size = tab ? tab.getContentSize() : null;
  const frame = tab ? tabFrames.get(tab)?.image?.getSize() : null;
  return {
    pane: ownTmuxPane,
    pid: process.pid,
    engineApp: __dirname,
    // False only where the frontend found no way to sandbox the renderers and the user allowed
    // running without (TWEB_NO_SANDBOX=1); see crates/twebd/src/chromium_platform.rs.
    sandboxed: !app.commandLine.hasSwitch("no-sandbox"),
    // `--ssh`: whose network this pane is on, and which profile it uses for it.
    remote: remote ? { destination: remote.destination, proxy: remote.proxyRules, profile: app.getPath("userData") } : null,
    // Whether the active tab was created clear, and so sends whole frames only.
    transparent: tab ? transparentTabs.has(tab) : null,
    pane_geometry: {
      cells: currentFrames().cells,
      pixels: currentFrames().viewport ? { width: currentFrames().viewport.width, height: currentFrames().viewport.height } : null,
      origin: currentFrames().origin,
      logical: currentFrames().viewport ? logicalContentSize(currentFrames().viewport) : null,
      scaleFactor: renderScaleFactor(),
    },
    // Exceptions nothing caught in this engine, all panes; see `noteUncaught`.
    engine: { uncaught: uncaughtErrors, lastUncaught, kinds: engineErrorSummary().kinds },
    window: {
      contentSize: size ? { width: size[0], height: size[1] } : null,
      zoomFactor: tab ? tab.webContents.getZoomFactor() : null,
      defaultZoomFactor: defaultZoomFactor(),
      // A popup's real size, which no resize changes; null for an ordinary tab.
      popupSize: tab ? popupWindowSizes.get(tab) || null : null,
      // Chrome only (null elsewhere): the scale captures are taken at to reach the pane's size, and
      // how many times a mouse skew was measured and corrected. Anything above 0 means the emulated
      // and browser scales came apart; see `zoomLayout` in cdp/engine.cjs.
      captureScale: tab?.webContents.captureScale ?? null,
      inputSkews: typeof tab?.webContents.measureInputScale === "function" ? tab.webContents.inputSkews || 0 : null,
      visible: tab ? tab.isVisible() : null,
    },
    // What config.toml resolved to and where each value came from (env / file / default).
    settings: settings.snapshot(),
    frames: {
      generation: currentFrames().generation,
      lastSentMsAgo: currentFrames().lastFrameSentAt ? Date.now() - currentFrames().lastFrameSentAt : null,
      lastSize: frame ? { width: frame.width, height: frame.height } : null,
      // A frame whose size does not match the pane is dropped, which is what a
      // pane that stopped following a resize looks like.
      expected: currentFrames().viewport ? renderedFrameSize(currentFrames().viewport) : null,
      rate: currentWindows().activeFrameRate,
      adaptive: adaptiveFrameRate,
      // All three resolved rates, not just the one in force. The startup banner was the
      // only place they were stated together, and it wrote into tmux's shared status line.
      tiers: {
        idle: idleFrameRate,
        playback: currentPlaybackTiers().playback,
        // The ceiling in force, which a remote pane's link can hold below the configured one.
        max: currentPlaybackTiers().max,
      },
      // Which of the three adaptive rates is in force. `playback` means the page is
      // painting on its own — a video, an animation — which is what separates "the pane
      // is throttled" from "the page has nothing new to show".
      rateKind: !adaptiveFrameRate ? "fixed"
        : currentWindows().activeFrameRate >= currentPlaybackTiers().max ? "active"
          : currentWindows().activeFrameRate >= currentPlaybackTiers().playback ? "playback" : "idle",
      droppedByBackpressure: currentFrames().droppedGfxFrames,
      imageId: currentFrames().imageIds.base,
      // How the damage split between the two paths. A pane that feels slow while typing
      // but shows `patches` climbing is slow somewhere other than the frame pipeline;
      // one stuck at 0 during typing means the damage never qualified for a patch.
      whole: currentPane().frames.whole,
      patches: currentPane().frames.patches,
      patchesPlaced: currentFrames().livePatchIds.length,
      // Where the time between a paint and the terminal actually goes, in milliseconds, when
      // TWEB_FRAME_PROBE is set — null otherwise, because the probe is off by default.
      //
      // `pace` is the frame-rate pacer's deliberate wait; the rest is pipeline cost. The two
      // answer different questions and only one of them is a rendering problem: a large
      // `pace` against a small `bitmap` means the pane is waiting on the rate policy, not on
      // the GPU readback that DESIGN 7.2's fast path would remove.
      probe: frameProbeSummary(),
      // Whether whole frames go out as raw pixels or PNG. Raw skips an encode that cost the
      // main thread 28–101ms; PNG is the fallback when frames are not going through files.
      wholeFormat: rawFramesEnabled ? "raw" : "png",
      // How patches find their cell: `relative` to the base placement (Ghostty 1.4+), or
      // `absolute` by walking the cursor from the pane origin — and why.
      patchPlacement: `${relativePatches.allowed ? "relative" : "absolute"} (${relativePatches.reason})`,
      // How whole frames reach the terminal, and where the setting came from.
      //
      // Reported because setting it is silently a no-op on the hosted path, which is the
      // default: the engine is spawned by the DAEMON, so `TWEB_FRAME_TRANSPORT` on a pane never
      // reaches `process.env` here — it is the daemon's value, from whenever the daemon started.
      // Measured the hard way: an experiment run with the variable set on the pane produced a
      // fresh engine that still wrote frame files, and nothing anywhere said so.
      transport: frameTransport,
      transportReason: frameTransportReason,
      transportFromDaemonEnv: hostedRuntime,
      // A laptop tmux between the pane's tmux and the terminal (outer-tmux.cjs): the file watched,
      // and where it says the laptop pane is. Null when nothing is watched.
      outerTmux: outerTmux.path
        ? { path: outerTmux.path, state: outerTmuxState(), summary: describeOuterTmux(outerTmuxState(), outerTmux.path) }
        : null,
      // Whether the terminal is on another machine, and what this pane's graphics have cost on
      // the wire. Remotely, `wire.perWhole` against `remoteBudget` is what sets `tiers.max`.
      remoteTerminal,
      remoteBudget: remoteTerminal ? REMOTE_BYTE_BUDGET : null,
      // The worker's PNG encode of a remote whole frame (png-encode.cjs): how many, the running
      // estimate of one, and whether the last went at half size. Null where frames are not
      // encoded there.
      workerPng: workerPngFrames
        ? { frames: currentFrames().workerEncodes, ms: currentFrames().workerEncodeMs, halved: currentFrames().workerHalved }
        : null,
      wire: {
        whole: currentFrames().wholeWireBytes,
        patches: currentFrames().patchWireBytes,
        perWhole: currentFrames().wireBytesPerWhole,
      },
      // Of `whole`, how many went out deflated (`o=z`). See DETAIL.md 8.6.
      wholeCompressed: currentFrames().compressedWholeFrames,
      // Whether whole frames go through shared memory (`t=s`), why or why not, and how many of
      // `whole` did. See shm-frames.cjs.
      // What this pane uses NOW, not what the engine may use: a placeholder pane takes shm only
      // while one client shows it, and the engine-wide answer read "shm" on a pane that had sent
      // 0 of 6053 frames through it.
      wholeMedium: paneShmMediumFor(currentFrames()).shm ? "shm" : frameTransport,
      wholeMediumReason: paneShmMediumFor(currentFrames()).reason,
      shmReason: shmDecision.reason,
      shmError: lastShmFrameError,
      wholeShm: currentFrames().shmWholeFrames,
      // Of `patches`, how many went through shared memory rather than as an inline PNG.
      patchesShm: currentFrames().shmPatches,
      // The base image id, which is also what this pane's shm object names are built from.
      imageId: currentFrames().imageIds.base,
      // How much of the byte budget this pane has earned above the default. 1 means it is on
      // the conservative floor; above that, nothing has been dropped and it is spending more.
      // The budget is a guess about the machine and this is what corrects it.
      playbackHeadroom: currentFrames().playbackHeadroom,
    },
    panes: {
      hosted: paneRegistry.size,
      // How many times a pane had to be resolved with no ambient scope while more than one was
      // hosted. Every one of those fell back to the first pane, so this is not a statistic — it is
      // an entry point nobody bound, and the symptom would be one pane's input or frame
      // occasionally landing in another's rectangle. It must stay 0.
      unscopedResolutions: unscopedPaneResolutions,
    },
    input: {
      // The macOS pointer/trackpad helper as this pane sees it. `reports.native` against
      // `reports.cell` is how many terminal reports were replaced by the real pointer.
      native: nativeEnabled() ? nativeInput.diag(inputState().native, nativeGeometry()) : { helper: "off" },
      vimiumShortcuts: inputState().vimium,
      cmdBypass: inputState().bypass,
      pageInsertMode: inputState().insertMode,
      terminalVisible: currentPane().visible,
      // Whether visibility is coming from the frontend's push or the no-frontend
      // polling fallback, and how stale the last push is. A pane that reads hidden
      // while showing "poll" is a frontend that never pushed, not a tmux problem.
      visibilitySource: vis().source,
      visibilityPushAgeMs: vis().pushedAt === null ? null : Date.now() - vis().pushedAt,
      visibleClientTtys: [...vis().clientTtys],
      tmuxPlacement: vis().placement,
      shortcutFrames: tab ? shortcutFrameKeys(tab).size : 0,
      // Which frame a key would be delivered to, and whether it could be. `f` runs inside
      // whichever frame gets the key, so "the hints do not show the panel's contents" and
      // "the key never reached the panel" look identical from outside — this separates them.
      focusedFrame: (() => {
        if (!tab) return null;
        try {
          const frame = tab.webContents.focusedFrame;
          if (!frame || frame.isDestroyed()) return { url: null, main: null };
          return {
            url: String(frame.url || "").slice(0, 80),
            main: frame === tab.webContents.mainFrame,
            shortcut: shortcutFrameKeys(tab).has(frameKey(frame)),
            ready: readyFrameKeys(tab).has(frameKey(frame)),
          };
        } catch (error) { return { error: String(error?.message || error) }; }
      })(),
      // Where IME preedit will land. Comparing cell against point is the only way
      // to tell "caret parked on the wrong line" from "page never reported one".
      caret: { cell: inputState().caretCell, point: inputState().caretPoint },
    },
    tabs: { active: currentWindows().activeTabIndex, count: currentWindows().tabs.length },
    // The `f` round the engine is holding, if any. The frames show badges either way, so "the
    // labels are on screen but typing them does nothing" is only visible here: badges up and no
    // open round means keys are going to the focused frame alone.
    hintRound: (() => {
      const round = tab ? hintRound(tab) : null;
      if (!round) return null;
      return { open: round.open, asked: round.expected.size, answered: round.counts.size,
        total: round.total, typed: round.typed, drawn: round.drawn, missed: round.missed.size };
    })(),
    // Every out-of-process frame CDP has handed us a session for, and where it sits.
    //
    // Reported because a frame with no `rect` is a frame no click can be routed into, and
    // nothing else says so: the page looks alive, the hints appear, and the click silently
    // lands on whatever is behind the panel. That is the exact shape of "clicking the add-on
    // does nothing", and it went undiagnosed until this was readable. `depth` counts the
    // sessions above it, so a two-deep embed is distinguishable from a flat one.
    oopif: tab ? [...oopifSessions(tab).entries()].map(([sessionId, info]) => {
      let depth = 0;
      for (let at = info.parent; at; at = oopifSessions(tab).get(at)?.parent) {
        depth += 1;
        if (depth > 16) break;
      }
      return {
        session: String(sessionId).slice(0, 8),
        url: info.url,
        depth,
        rect: info.rect,
        // The badges this frame is showing, and their labels — filled in by
        // `refreshOopifPickers`. Every frame draws its own, so "the panel has no hints" and
        // "the hints are there but the labels collide with another frame's" are different
        // faults, and neither is visible from the main frame, which is the only one
        // `snapshot` can ask.
        hints: info.hints === undefined ? null : info.hints,
      };
    }) : [],
    // Which pane owns the speakers, and whether this one is making noise. `audible` is
    // read live rather than cached because Chromium is the only thing that knows, and
    // "muted but still playing" is exactly the state this feature has to produce.
    audio: {
      owner: audioOwnerPane,
      mutedByOther: audioMutedByOther,
      muted: tab ? tab.webContents.audioMuted : null,
      audible: tab ? tab.webContents.isCurrentlyAudible() : null,
      claimPath: audioClaimPath,
    },
  };
}

/// For a page asked for by URL (`tweb navigate`, `tweb tab new`): the tab of this pane that
/// already shows that page, activated, or null. See tab-dedupe.cjs for why — `brief side` sent the
/// active tab to a page another tab already had, and the pane collected copies.
///
/// `navigate` leaves the active tab out: loading there is what it does anyway. `tab new` counts it,
/// since a new tab for the page already in front is the copy being avoided.
function activateTabShowing(url, { countActive = false } = {}) {
  const windows = currentWindows();
  const urls = windows.tabs.map((tab) => (tab.isDestroyed() ? "" : tabSessionUrls.get(tab) || tab.webContents.getURL()));
  const index = tabShowingPage(urls, url, countActive
    ? { active: windows.activeTabIndex }
    : { except: windows.activeTabIndex });
  if (index < 0) return null;
  activateTab(index);
  if (debugLogging) console.error(`tweb: ${url} is already open in tab ${index + 1}; using it`);
  return windows.win;
}

function agentTab() {
  if (!currentWindows().win || currentWindows().win.isDestroyed()) throw new Error("no active tab");
  return currentWindows().win;
}

function agentContents() {
  return agentTab().webContents;
}

function agentNativeClick(point) {
  const tab = agentTab();
  const { x, y } = pageToWindowPoint(tab.webContents, point);
  sendPointerEvent(tab, { type: "mouseMove", x, y });
  sendPointerEvent(tab, { type: "mouseDown", x, y, button: "left", clickCount: 1, held: true });
  sendPointerEvent(tab, { type: "mouseUp", x, y, button: "left", clickCount: 1 });
}

// The rules live in electron/agent-key.cjs, next to the cases that were measured against
// the real key path. This path had drifted from `dispatchNativeKey`: a shifted letter and
// Space typed nothing, and an arrow key reached the page as key="" because Chromium wants
// the Accelerator name.
function agentPressKey(rawKey, rawModifiers = []) {
  const { key, modifiers } = parseChord(rawKey, rawModifiers);
  const contents = agentContents();
  // Same reason as the real key path: sendInputEvent does not reach a PDF's extension
  // frame, so `tweb press PageDown` would answer ok while the viewer stayed on page 1.
  if (routePdfKey(key, modifiers)) return;
  allowAgentKeys([key], modifiers);
  for (const event of pressEvents(key, modifiers)) contents.sendInputEvent(event);
}

// `tweb type`: each printable character is a key press, so the page sees keydown, keypress and
// beforeinput as it would from a keyboard. What has no key on a layout (Hangul, emoji) is still
// inserted as text. Before, the whole string was one `insertText`, which fills a field but raises
// no key event, so a page listening for keys never heard a character of it.
function agentTypeText(text) {
  const contents = agentContents();
  const steps = typeSteps(text);
  allowAgentKeys(typedKeys(steps), []);
  for (const step of steps) {
    if (step.events) for (const event of step.events) contents.sendInputEvent(event);
    else contents.insertText(step.text);
  }
}

// An agent key reaches the page through the same `sendInputEvent` as a key the person typed, so
// the preload cannot tell them apart by the event. Without a word from here its capture-phase
// `handleNormalKey` read `g`, `j`, `]` as TWeb commands and stopped them before any page listener:
// `tweb press g` answered ok and a brief's own `g` shortcut never fired. This names the keys the
// agent is about to send; the preload lets each through once. Escape is not named — `Esc` stays
// the way out of a TWeb overlay for an agent as well.
function allowAgentKeys(keys, modifiers) {
  const names = keys.filter((name) => name !== "Escape");
  if (names.length === 0) return;
  sendToFocusedTabFrame(agentTab(), "tweb-agent-keys", { keys: names, modifiers });
}

// The loop lives in agent-wait.cjs, against injected probes, so it can be tested without a page.
function agentWaitFor(params) {
  return waitFor(params, {
    info: () => agentPageRequest("info", {}),
    query: (selector, options) => agentPageRequest("query", { selector, ...options }),
    hasText: (text) => agentContents().executeJavaScript(
      `document.body?.innerText?.includes(${JSON.stringify(text)}) || false`, true),
  });
}

function tabIsLoading(tab) {
  try {
    return Boolean(tab && !tab.isDestroyed?.() && tab.webContents?.isLoading?.());
  } catch {
    return false;
  }
}

// What is heard: a muted tab still reports itself audible (see `tabMakesSound`), so the mute is
// subtracted here or `♪` would stay on a tab TWeb silenced.
function tabAudible(tab) {
  try {
    if (tab.isDestroyed() || tab.webContents.audioMuted) return false;
    return typeof tab.webContents.isCurrentlyAudible === "function" && Boolean(tab.webContents.isCurrentlyAudible());
  } catch (_) {
    return false;
  }
}

function agentTabList() {
  const memory = tabMemoryByTab();
  return {
    active: currentWindows().activeTabIndex,
    tabs: currentWindows().tabs.map((tab, index) => ({
      index,
      title: tabTitle(tab),
      url: tabDisplayUrl(tab),
      active: index === currentWindows().activeTabIndex,
      engine: tabEngine(tab),
      // Read by the pane frontend's launch timeline (launch_timeline.rs) through `status`, which,
      // unlike `wait --load`, does not show the agent badge on a pane that is only starting up.
      loading: tabIsLoading(tab),
      // MB of the renderer the tab's main frame runs in; null on the Chrome and WebKit engines,
      // whose processes are not this one's children. See renderer-memory.cjs.
      memoryMb: memory.get(tab)?.mb ?? null,
      sharedRenderer: memory.get(tab)?.shared ?? false,
      // Whether the tab is making sound now, so `tweb panes` can say which of many panes, and
      // which tab in it, is playing. A muted tab reports false: it is not what is heard.
      audible: tabAudible(tab),
    })),
  };
}

// Every renderer process a tab uses: its main frame's first, then each out-of-process iframe's.
// Empty for a tab on another engine: its frames carry no `osProcessId`.
function tabRendererPids(tab) {
  if (!tab || tab.isDestroyed()) return [];
  const mainFrame = tab.webContents.mainFrame;
  if (!mainFrame) return [];
  const pids = [];
  for (const frame of [mainFrame, ...(mainFrame.framesInSubtree || [])]) {
    const pid = frame?.osProcessId;
    if (Number.isSafeInteger(pid) && pid > 0 && !pids.includes(pid)) pids.push(pid);
  }
  return pids;
}

/**
 * Renderer memory for every tab of every pane this engine serves.
 *
 * Process-wide rather than per pane: in a hosted engine two panes' tabs can share one renderer,
 * and `getAppMetrics` is one call for all of them.
 */
function rendererMemorySnapshot() {
  const entries = [];
  forEachPane((record) => {
    currentWindows().tabs.forEach((tab, index) => {
      if (!tab.isDestroyed()) entries.push({ record, tab, index: entries.length, paneTabIndex: index });
    });
  });
  const usage = rendererUsage(
    rendererMetrics(),
    entries.map((entry) => ({ index: entry.index, pids: tabRendererPids(entry.tab) })),
  );
  return { entries, usage };
}

// `getAppMetrics()`, with each process's size replaced by its physical footprint where the native
// addon can read it. workingSetSize leaves compressed pages out — measured, a renderer holding
// 600MB read 98MB once macOS compressed it, while `top` showed 635M — and compressed pages are
// exactly what a long-open page accumulates. Falls back to workingSetSize without the addon.
function rendererMetrics() {
  const footprint = typeof shmAddon?.physFootprint === "function" ? shmAddon.physFootprint : null;
  return app.getAppMetrics().map((metric) => {
    const bytes = footprint ? footprint(metric.pid) : null;
    if (!Number.isFinite(bytes)) return metric;
    return { ...metric, memory: { ...metric.memory, workingSetSize: Math.round(bytes / 1024) } };
  });
}

/** Each tab's main-frame renderer: its size, and whether another tab's main frame shares it. */
function tabMemoryByTab(snapshot = rendererMemorySnapshot()) {
  const byTab = new Map();
  for (const process of snapshot.usage) {
    for (const index of process.main) {
      byTab.set(snapshot.entries[index].tab, { pid: process.pid, mb: process.mb, shared: process.main.length > 1 });
    }
  }
  return byTab;
}

/** What `diag` reports: every renderer, largest first, with the panes and tabs it serves. */
function rendererMemoryReport() {
  const snapshot = rendererMemorySnapshot();
  return {
    limitMb: settings.get("memory.renderer_limit_mb"),
    renderers: snapshot.usage.map((process) => ({
      pid: process.pid,
      mb: process.mb,
      tabs: process.tabs.map((index) => {
        const entry = snapshot.entries[index];
        return {
          pane: entry.record?.paneId ?? ownTmuxPane ?? null,
          index: entry.paneTabIndex,
          url: tabDisplayUrl(entry.tab),
          main: process.main.includes(index),
        };
      }),
    })),
  };
}

// The memory guard, on the engine's 1s tick. See renderer-memory.cjs for the policy and the
// measurements behind it; this only gathers the facts and carries the decision out.
function enforceRendererMemory() {
  const limitMb = settings.get("memory.renderer_limit_mb");
  if (!limitMb) return;
  const snapshot = rendererMemorySnapshot();
  const byTab = tabMemoryByTab(snapshot);
  const now = Date.now();
  for (const entry of snapshot.entries) {
    withPaneScope(entry.record, () => {
      const { tab } = entry;
      const memory = byTab.get(tab);
      const onScreen = tab === currentWindows().win && (currentPane().visible || inputState().floating);
      const decision = memoryDecision({
        mb: memory?.mb ?? null,
        limitMb,
        onScreen,
        audible: !tab.webContents.audioMuted && tab.webContents.isCurrentlyAudible(),
        shared: Boolean(memory?.shared),
        lastInputAt: tabLastUserInput.get(tab) ?? null,
        now,
      }, tabMemoryGuard.get(tab));
      tabMemoryGuard.set(tab, decision.state);
      const url = tabDisplayUrl(tab);
      if (decision.action === "reload") {
        console.error(`tweb: renderer ${memory.pid} at ${memory.mb}MB (limit ${limitMb}MB), reloading hidden tab ${url}`);
        // Same entry, same process: measured, a 4104MB renderer was back to 893MB after `reload()`.
        tab.webContents.reload();
      } else if (decision.action === "warn") {
        console.error(`tweb: renderer ${memory.pid} at ${memory.mb}MB (limit ${limitMb}MB), not reloading ${url}: ${decision.reason}`);
        sendToMainTabFrame(tab, "tweb-flash", `⚠ this page uses ${memory.mb}MB — reload (r) gives it back`);
      }
    });
  }
}

async function agentScreenshot(params) {
  const contents = agentContents();
  const image = await screenshotImage(contents);
  if (!params.path) return { png: image.toPNG().toString("base64") };
  const target = path.resolve(params.path);
  writeFileSync(target, image.toPNG());
  return { path: target, size: image.getSize() };
}

// The pixels `screenshot` returns.
//
// A visible pane paints on its own, so the compositor's frame is the page as it is now.
//
// A hidden pane does not. Its surface is collapsed between agent calls, so a change one call
// made (an `eval scrollTo`, a click) is never drawn before the hold closes, and the next call's
// hold gets the compositor's copy of the surface from before the collapse. Waiting for paints
// does not help: `invalidate()` answers in the same millisecond with that same copy. Measured
// on a hidden pane after a hidden `eval scrollTo(0,700)`, with `scrollY` reading 700 after
// every shot: the kept frame showed y=0 in 8 of 10 screenshots, and taking the second paint
// after a repaint instead showed y=0 in 10 of 10. `Page.captureScreenshot` makes the renderer
// produce a frame for the capture, which is why the Chrome engine never had this; on the same
// pane it returned y=700 every time. The kept frame and `capturePage` stay as fallbacks for a
// renderer that does not answer.
async function screenshotImage(contents, record = currentPane(), windows = currentWindows()) {
  if (!record.visible && ensureDebugger({ webContents: contents })) {
    try {
      const shot = await contents.debugger.sendCommand("Page.captureScreenshot", { format: "png" });
      const image = nativeImage.createFromBuffer(Buffer.from(shot.data, "base64"));
      if (!image.isEmpty()) return image;
    } catch (error) {
      if (debugLogging) console.error(`tweb: hidden screenshot via CDP failed: ${error.message}`);
    }
  }
  // On a hidden pane the hold has already collected a frame at the restored size, and going
  // back to the compositor for a second copy of it is what failed intermittently. Only there:
  // see heldScreenshotFrame for the stale frame a visible pane used to get.
  return heldScreenshotFrame(windows, record.visible) || await contents.capturePage();
}

// How many viewports one full-page capture will stitch before it stops and returns what it has.
//
// The bound is not arbitrary. The agent surface hold expires after AGENT_SURFACE_HOLD_TTL_MS, and
// the tick that notices collapses the surface again — so a capture that outlived the hold would
// stitch full-height slices onto one-pixel ones and call the result a screenshot. Sixteen
// viewports stays well inside that, and it bounds the stitched bytes the way DESIGN.md 6.5 bounds
// every other frame buffer here: an infinite-scroll feed has no last page, so this has to stop
// short rather than fill memory looking for one.
const FULL_SCREENSHOT_MAX_SLICES = 16;

// Scroll, then report where the page actually landed — in one round trip, because the two answers
// have to describe the same instant.
//
// The read-back is the load-bearing half. `scrollTo` is a request: the document clamps it at its
// own bottom, and the last slice of any page that is not an exact multiple of the viewport lands
// short of where it was sent. Pasting that frame at the row that was ASKED for instead of the row
// that was REACHED is what duplicates the final band.
//
// Two frames of settle, because one is not enough: the first lands the new scroll offset in
// layout, and the second is the one whose paint is worth capturing. The timer is the backstop for
// a page whose rAF never runs — the capture should lose a slice's fidelity there, not hang.
function scrollProbeScript(top) {
  return `new Promise((resolve) => {
    const answer = () => resolve({
      scrollY: Math.round(scrollY),
      innerHeight: Math.round(innerHeight),
      scrollHeight: Math.round(Math.max(
        document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0)),
    });
    scrollTo({ top: ${Math.round(top)}, left: 0, behavior: "instant" });
    const timer = setTimeout(answer, 250);
    requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); answer(); }));
  })`;
}

// One slice's pixels. `awaitRestoredFrame` is the same wait the surface hold uses — it invalidates
// and takes the next paint at the expected size — which is exactly the question here, since a
// frame that arrives before the scroll has repainted shows the previous slice.
//
// It answers null rather than throwing when no paint arrives in time. `capturePage` is the same
// read one round later, and one blurry slice beats failing a capture that is otherwise complete.
async function fullScreenshotFrame(contents) {
  return (await awaitRestoredFrame(contents)) || await contents.capturePage();
}

/**
 * `tweb full-screenshot` — the whole document, not the part of it that fits.
 *
 * `screenshot` returns what the compositor has, and the compositor only ever has the viewport.
 * Everything below the fold is not cropped or dimmed in that frame, it is absent — so the only
 * way to photograph it is to scroll the page past the viewport and stitch the frames. A short
 * page has nothing below the fold and is handed straight to `screenshot`, which already has the
 * frame the hold collected and needs no scrolling at all.
 *
 * Each slice contributes only the rows nobody has captured yet, which is what makes the final
 * scroll safe: the document clamps it at its own bottom, so its frame re-shows rows already
 * stitched and pasting it whole would duplicate that band.
 *
 * What this does NOT fix, and cannot without mutating the page: sticky and fixed chrome repaints
 * at the top of every frame, so a sticky header appears once per slice in the stitch — and the
 * document rows it covers are occluded in that frame, so they are missing rather than merely
 * duplicated. Hiding those elements mid-capture is the only way to stitch around them, and it
 * would mean editing a page the user may be watching and perturbing its own scroll handlers, to
 * fix an artifact every stitcher that leaves the page alone has. Stated here rather than
 * half-fixed.
 */
async function agentFullScreenshot(params) {
  const contents = agentContents();
  const start = await contents.executeJavaScript(`({
    scrollY: Math.round(scrollY),
    innerHeight: Math.round(innerHeight),
    scrollHeight: Math.round(Math.max(
      document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0)),
  })`, true);
  if (start.scrollHeight <= start.innerHeight) return agentScreenshot(params);

  const slices = [];
  // How much of the document is already stitched, in CSS pixels. It doubles as the next scroll
  // target: the viewport is sent to the first row nobody has captured yet.
  let covered = 0;
  let width = 0;
  let scale = 1;
  try {
    for (let index = 0; index < FULL_SCREENSHOT_MAX_SLICES; index += 1) {
      const at = await contents.executeJavaScript(scrollProbeScript(covered), true);
      const image = await fullScreenshotFrame(contents);
      const size = image.getSize();
      if (!width) {
        width = size.width;
        // Device pixels per CSS pixel, measured off this frame rather than assumed. It folds the
        // pane's scale factor and the tab's zoom together, and zoom is per tab — see
        // `tabZoomFactors` — so neither can be read off a constant.
        scale = size.height / Math.max(1, at.innerHeight);
      }
      // A viewport that changed mid-capture (the pane was resized) makes the remaining frames a
      // different width, and there is no honest way to stitch those onto what is already here.
      if (size.width !== width) break;
      const skipRows = Math.min(size.height, Math.round(Math.max(0, covered - at.scrollY) * scale));
      const rows = size.height - skipRows;
      // No new rows means the page stopped moving — a shorter document than it claimed, or one
      // that refuses to scroll. Stopping is what keeps that from looping to the slice cap.
      if (rows <= 0) break;
      slices.push({ destRow: Math.round(covered * scale), bitmap: image.toBitmap(), skipRows, rows });
      covered = at.scrollY + at.innerHeight;
      if (covered >= at.scrollHeight) break;
    }
  } finally {
    // The page goes back where the user left it however this ended. An agent's capture is
    // supposed to observe the page, not to have moved it.
    await contents.executeJavaScript(scrollProbeScript(start.scrollY), true).catch(() => {});
  }
  if (!slices.length) return agentScreenshot(params);

  const stride = width * 4;
  const last = slices[slices.length - 1];
  const height = last.destRow + last.rows;
  const canvas = Buffer.alloc(height * stride);
  for (const slice of slices) {
    slice.bitmap.copy(canvas, slice.destRow * stride,
      slice.skipRows * stride, (slice.skipRows + slice.rows) * stride);
  }
  // Scale factor 1 because the stitch is already in device pixels: the slices came off the
  // compositor at the pane's scale, and declaring that scale again would halve the reported size
  // of an image whose bytes are the full-resolution page.
  const image = nativeImage.createFromBitmap(canvas, { width, height, scaleFactor: 1 });
  if (!params.path) return { png: image.toPNG().toString("base64") };
  const target = path.resolve(params.path);
  writeFileSync(target, image.toPNG());
  return { path: target, size: image.getSize() };
}

/**
 * `tweb pdf` — the page as a PDF, wherever the caller asked for it.
 *
 * Deliberately not `printPageToPdf`: that one is the Ctrl-P path, and it picks its own name
 * under ~/Downloads and badges a transfer. An agent has already decided where the file goes
 * and has no way to learn a generated name, so this takes the caller's path instead and
 * stays out of the transfer list.
 */
async function agentPdf(params) {
  const pdf = await agentContents().printToPDF({});
  if (!params.path) return { pdf: pdf.toString("base64") };
  const target = path.resolve(params.path);
  writeFileSync(target, pdf, { mode: 0o600 });
  return { path: target, size: pdf.length };
}

/**
 * `tweb capture` — console, network and a screenshot from one moment.
 *
 * Three commands already answer these separately, and running them separately is the problem:
 * each round trip re-holds the surface and lets the page move on, so the screenshot shows a
 * page the log entries no longer describe. Reading all three inside a single hold is what makes
 * them one observation rather than three.
 *
 * Both buffers are drained together under `clear` so the next capture starts from this instant
 * on both — clearing only one would leave the two logs describing different windows of time.
 */
async function agentCapture(params) {
  const limit = params.limit || 100;
  const messages = params.clear ? consoleLog.splice(0) : consoleLog.slice(-limit);
  const requests = params.clear ? networkLog.splice(0) : networkLog.slice(-limit);
  return { console: messages, network: requests, screenshot: await agentScreenshot(params) };
}

// --- handing a pick to the coding agent beside this pane ---
//
// The rules (which pane is an agent, which one gets it, what the text may contain) are in
// agent-handoff.cjs. This half owns the side effects: the element's screenshot on disk, the
// tmux calls, and telling the user where it went.

// Where handed-off files live: the same cache root the frontend uses (`engine_app::cache_root`),
// so `TWEB_CACHE_DIR` moves both. The agent reads these by path, so they outlive the pane.
function twebCacheRoot() {
  if (process.env.TWEB_CACHE_DIR) return process.env.TWEB_CACHE_DIR;
  if (process.env.XDG_CACHE_HOME) return path.join(process.env.XDG_CACHE_HOME, "tweb");
  return path.join(os.homedir(), ".cache", "tweb");
}

function handoffDirectory() {
  return path.join(twebCacheRoot(), "handoff");
}

// Enough for weeks of picks, bounded so a directory nobody looks at does not grow forever.
const HANDOFF_KEEP_FILES = 200;

function pruneHandoffDirectory(directory) {
  try {
    const files = readdirSync(directory)
      .filter((name) => name.endsWith(".png"))
      .map((name) => ({ name, at: statSync(path.join(directory, name)).mtimeMs }))
      .sort((left, right) => right.at - left.at);
    for (const file of files.slice(HANDOFF_KEEP_FILES)) rmSync(path.join(directory, file.name), { force: true });
  } catch (error) {
    if (debugLogging) console.error(`tweb: handoff prune failed: ${error.message}`);
  }
}

function handoffStamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

// The element's pixels, as the page shows them right now: the whole viewport is captured and the
// element cut out of it, which is the same arithmetic on every page engine (see `elementCrop`).
// `rect` is in the top frame's CSS pixels.
async function saveElementScreenshot(contents, rect) {
  if (![rect?.left, rect?.top, rect?.width, rect?.height].every(Number.isFinite)) return null;
  const viewportWidth = Number(await contents.executeJavaScript("innerWidth", true));
  const whole = await contents.capturePage();
  if (!whole || whole.isEmpty()) return null;
  const area = elementCrop(rect, whole.getSize(), viewportWidth);
  if (!area) return null;
  const image = whole.crop(area);
  const directory = handoffDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${handoffStamp()}-element.png`);
  writeFileSync(file, image.toPNG(), { mode: 0o600 });
  pruneHandoffDirectory(directory);
  return file;
}

function handoffRun(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { encoding: "utf8", timeout: 3000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)));
    child.stdin?.end(input ?? "");
  });
}

// This pane's tmux id. A hosted pane has no TMUX_PANE of its own; its placement says where it is.
function handoffSelfPane() {
  return vis().placement?.paneId || ownTmuxPane;
}

function findHandoffTarget() {
  return findAgentPane({ selfPane: handoffSelfPane(), run: handoffRun });
}

function pasteHandoff(target, text) {
  return pasteToAgent({ target, text, run: handoffRun });
}

// The user's answer to "where did it go", shown where they pressed the key.
function handoffToast(tab, what, result) {
  const message = result.ok ? `${what} → ${result.agent} ${result.pane}` : `✕ ${result.reason}`;
  console.error(`tweb: handoff ${what}: ${result.ok ? `pasted into ${result.agent} ${result.pane}` : result.reason}`);
  if (tab && !tab.isDestroyed()) sendToMainTabFrame(tab, "tweb-flash", message);
}

/// The picked element, pasted into the agent pane with a screenshot of it.
async function sendInspectToAgent(tab, payload) {
  if (!payload || typeof payload !== "object") return { ok: false, reason: "no element picked" };
  const target = await findHandoffTarget();
  if (!target.ok) {
    handoffToast(tab, "element", target);
    return target;
  }
  let screenshot = null;
  try {
    screenshot = await saveElementScreenshot(tab.webContents, payload.rect);
  } catch (error) {
    // The text is the handoff; a missing picture is worth a line in the log, not a failed send.
    console.error(`tweb: element screenshot failed: ${error.message}`);
  }
  const result = await pasteHandoff(target, inspectMessage(payload, screenshot));
  handoffToast(tab, "element", result);
  return { ...result, screenshot };
}

// --- recording a pane for the agent (`tweb record`, `gr`) ---
//
// The rules — what an event may hold, the bounds, the timeline — are in recorder.cjs. This half
// owns the hooks that feed it and the files. One recording per pane, keyed by the pane record.
const recordings = new WeakMap();
// Agents waiting for a pane's recording to stop (`record-wait`, `tweb learn`), and the result of
// the pane's last stop. The result is kept because a wait can time out and be asked again after
// the user finished: the second wait names the recording and gets its result instead of "not
// recording".
const recordingWaiters = new WeakMap();
const lastRecordingResults = new WeakMap();
const RECORD_WAIT_DEFAULT_MS = 600_000;
const RECORD_WAIT_MAX_MS = 3_600_000;
// The longest side a keyframe is stored at. A 2880x1800 pane frame is several MB as PNG and an
// agent reads it no better than a 1440-wide JPEG; sixty of the former would be a quarter gigabyte.
const KEYFRAME_MAX_WIDTH = 1440;
const KEYFRAME_TIMER_MS = 1000;

function activeRecording() {
  return recordings.get(currentPane()) || null;
}

// The recording a tab's event belongs to: the tab's own pane, not whichever pane is ambient.
function recordingForTab(tab) {
  const record = tab && tabPanes.get(tab);
  return record ? recordings.get(record) || null : null;
}

function tabForContents(contents) {
  for (const tab of tabPanes.keys()) {
    if (!tab.isDestroyed() && tab.webContents === contents) return tab;
  }
  return null;
}

function tabForWebContentsId(id) {
  for (const tab of tabPanes.keys()) {
    if (!tab.isDestroyed() && tab.webContents.id === id) return tab;
  }
  return null;
}

function broadcastRecordingState(record = currentPane()) {
  const recording = recordings.get(record);
  const state = { recording: Boolean(recording), learn: Boolean(recording?.learn), goal: recording?.goal || null };
  for (const tab of windowsFor(record).tabs) sendToTabFrames(tab, "tweb-recording", state);
}

// One keyframe of the pane's active tab, attached to `entry` (or to a new `change` event).
//
// Captures run one at a time, in the order asked: a navigation's keyframe is asked for while the
// click that caused it is still being captured, and dropping the second lost the navigation's
// picture. A timer keyframe is the exception — it is skipped while one is pending, since the
// pending one already shows the page as it is now.
function captureKeyframe(recording, record, reason, entry = null) {
  if (reason === "change" && recording.pendingCaptures) return recording.captures;
  recording.pendingCaptures = (recording.pendingCaptures || 0) + 1;
  recording.captures = (recording.captures || Promise.resolve())
    .then(() => captureKeyframeNow(recording, record, reason, entry))
    .finally(() => { recording.pendingCaptures -= 1; });
  return recording.captures;
}

// Right after a navigation commits the compositor is between documents, and `capturePage` fails
// with `UnknownVizError` — measured on the very capture a navigation keyframe makes. The next
// frame or two is fine.
async function captureWithRetry(contents, attempts = 3) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await contents.capturePage();
    } catch (error) {
      if (attempt >= attempts || contents.isDestroyed()) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

async function captureKeyframeNow(recording, record, reason, entry) {
  // A delayed click or navigation keyframe that comes due after stop would be a file the
  // timeline, already written, does not mention.
  if (recording.stopped && reason !== "stop") return;
  const tab = windowsFor(record).win;
  if (!tab || tab.isDestroyed() || record.visible === false) return;
  const name = recording.reserveKeyframe(reason);
  if (!name) return;
  try {
    let image = await captureWithRetry(tab.webContents);
    const size = image?.getSize?.() || { width: 0, height: 0 };
    if (!image || image.isEmpty() || size.width < 32 || size.height < 32) {
      recording.keyframes -= 1;
      return;
    }
    if (size.width > KEYFRAME_MAX_WIDTH && image.resize) image = image.resize({ width: KEYFRAME_MAX_WIDTH });
    writeFileSync(path.join(recording.directory, name), image.toJPEG(80), { mode: 0o600 });
    const target = entry || recording.record("change", {});
    if (target) target.keyframe = name;
  } catch (error) {
    recording.keyframes -= 1;
    console.error(`tweb: record keyframe failed: ${error.message}`);
  }
}

// After a click the page answers within a frame or two, and the answer is what is worth seeing.
const CLICK_KEYFRAME_DELAY_MS = 400;
// A navigation's keyframe is taken when it stops loading, or after this if it never does.
const NAVIGATION_KEYFRAME_FALLBACK_MS = 3000;

function recordTabNavigation(tab, url, inPage) {
  const recording = recordingForTab(tab);
  if (!recording || tab !== windowsFor(tabPanes.get(tab)).win) return;
  const entry = recording.record("navigate", { url: oneLine(url, 300), inPage: Boolean(inPage) });
  if (!entry) return;
  const record = tabPanes.get(tab);
  if (inPage) {
    setTimeout(() => void captureKeyframe(recording, record, "navigate", entry), CLICK_KEYFRAME_DELAY_MS);
    return;
  }
  clearTimeout(recording.navigationTimer);
  recording.pendingNavigation = entry;
  recording.navigationTimer = setTimeout(() => settleNavigationKeyframe(tab), NAVIGATION_KEYFRAME_FALLBACK_MS);
}

function settleNavigationKeyframe(tab) {
  const recording = recordingForTab(tab);
  if (!recording?.pendingNavigation) return;
  const entry = recording.pendingNavigation;
  recording.pendingNavigation = null;
  clearTimeout(recording.navigationTimer);
  void captureKeyframe(recording, tabPanes.get(tab), "navigate", entry);
}

function recordPageEvent(tab, event) {
  const recording = recordingForTab(tab);
  const clean = recording && cleanPageEvent(event);
  if (!clean) return;
  const { kind, ...detail } = clean;
  const entry = recording.record(kind, detail);
  if (entry && kind === "click") {
    const record = tabPanes.get(tab);
    setTimeout(() => void captureKeyframe(recording, record, "click", entry), CLICK_KEYFRAME_DELAY_MS);
  }
}

function recordConsoleError(contents, entry) {
  if (entry.level !== "error") return;
  const recording = recordingForTab(tabForContents(contents));
  recording?.record("console-error", {
    message: oneLine(entry.message, 300), source: oneLine(entry.source, 200), line: entry.line, url: oneLine(entry.url, 300),
  });
}

// `entry` is the request's line in the network log. A page engine's completion events do not all
// carry the URL and method again (Chrome's loadingFailed has neither), and the log has both.
function recordNetworkFailure(details, entry, status, error) {
  const recording = recordingForTab(tabForWebContentsId(details.webContentsId ?? entry?.webContentsId));
  recording?.record("network-failure", {
    method: details.method || entry?.method || "GET",
    url: oneLine(details.url || entry?.url || "", 300),
    status: status ?? null,
    error: error || null,
  });
}

function recordingDirectory() {
  return path.join(twebCacheRoot(), "recordings", handoffStamp());
}

function startRecording(params = {}) {
  const record = currentPane();
  const existing = recordings.get(record);
  if (existing) return { ok: true, recording: true, directory: existing.directory, already: true, goal: existing.goal };
  const directory = recordingDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const recording = new Recording({
    directory,
    pane: handoffSelfPane() || record.id || null,
    intervalMs: Number.isFinite(params.interval) ? params.interval * 1000 : undefined,
    unavailable: recordingLimits(),
    learn: params.learn === true,
    goal: typeof params.goal === "string" ? params.goal : null,
  });
  recordings.set(record, recording);
  const tab = windowsFor(record).win;
  const entry = recording.record("start", { url: oneLine(tab && !tab.isDestroyed() ? tab.webContents.getURL() : "", 300) });
  void captureKeyframe(recording, record, "start", entry);
  // Paints set `dirty`; this tick turns a changing page into a keyframe every interval.
  recording.timer = setInterval(() => {
    if (recording.periodicDue()) void captureKeyframe(recording, record, "change");
  }, KEYFRAME_TIMER_MS);
  broadcastRecordingState(record);
  console.error(`tweb: recording to ${directory}${recording.goal ? ` (asked: ${recording.goal})` : ""}`);
  if (recording.goal && tab && !tab.isDestroyed()) {
    sendToMainTabFrame(tab, "tweb-flash", `agent asks: show me ${recording.goal} · gR when done · :decline to refuse`);
  }
  return { ok: true, recording: true, directory, unavailable: recording.unavailable, learn: recording.learn, goal: recording.goal };
}

// What the active tab's page engine cannot record. Asked of that engine's session rather than of
// its name, so an engine that gains request events stops being listed without an edit here.
function recordingLimits() {
  const active = currentWindows().win;
  return active && !active.isDestroyed() && !pageBackend.observesRequests(active)
    ? ["failed requests (this engine cannot see a page's requests)"]
    : [];
}

async function stopRecording(params = {}) {
  const record = currentPane();
  const recording = recordings.get(record);
  if (!recording) return { ok: false, recording: false, message: "not recording" };
  clearInterval(recording.timer);
  clearTimeout(recording.navigationTimer);
  recording.stopped = true;
  const tab = windowsFor(record).win;
  const entry = recording.record("stop", { url: oneLine(tab && !tab.isDestroyed() ? tab.webContents.getURL() : "", 300) });
  // Queued behind any capture still running, so every keyframe is in the timeline it is linked from.
  await captureKeyframe(recording, record, "stop", entry);
  recordings.delete(record);
  broadcastRecordingState(record);
  recording.endedAt = Date.now();
  const timeline = path.join(recording.directory, "timeline.md");
  writeFileSync(timeline, timelineMarkdown(recording, path.join), { mode: 0o600 });
  writeFileSync(path.join(recording.directory, "events.json"), `${JSON.stringify({
    startedAt: new Date(recording.startedAt).toISOString(),
    endedAt: new Date(recording.endedAt).toISOString(),
    pane: recording.pane,
    events: recording.events,
  }, null, 2)}\n`, { mode: 0o600 });
  const summary = recording.summary(timeline);
  console.error(`tweb: recording stopped: ${timeline}`);
  let sent = null;
  // An agent asked for this one and is waiting on it (`tweb learn`): the result goes back to
  // that call, and a paste into the agent pane would type the same thing a second time.
  if (recording.goal) {
    if (tab && !tab.isDestroyed()) {
      sendToMainTabFrame(tab, "tweb-flash", recording.declined ? "declined — the agent was told" : "shown — the agent has it");
    }
  } else if (params.send !== false) {
    const target = await findHandoffTarget();
    sent = target.ok ? await pasteHandoff(target, summary) : target;
    if (tab && !tab.isDestroyed()) handoffToast(tab, "recording", sent);
  } else if (tab && !tab.isDestroyed()) {
    sendToMainTabFrame(tab, "tweb-flash", "recording saved");
  }
  const result = {
    ok: true, recording: false, directory: recording.directory, timeline, summary, ...recording.counts(), sent,
    goal: recording.goal, declined: recording.declined,
  };
  lastRecordingResults.set(record, result);
  for (const done of [...(recordingWaiters.get(record) || [])]) done(result);
  return result;
}

// `:decline`: the user will not show what the agent asked for. The recording stops like any
// other and the waiting agent is told it was declined, so it does not read the timeline as a
// demonstration.
async function declineRecording() {
  const recording = activeRecording();
  if (!recording?.goal) return { ok: false, message: "no demonstration was asked for" };
  recording.declined = true;
  return stopRecording({ send: false });
}

// `record-wait`: until the pane's recording stops, or `timeout` ms. `directory` names the
// recording waited for, so a second wait after a timeout still gets its result once it stopped.
function waitForRecording(params = {}) {
  const record = currentPane();
  const recording = recordings.get(record);
  const wanted = typeof params.directory === "string" && params.directory ? params.directory : null;
  if (!recording || (wanted && recording.directory !== wanted)) {
    const last = lastRecordingResults.get(record);
    if (last && (!wanted || last.directory === wanted)) return Promise.resolve(last);
    return Promise.resolve({ ok: false, recording: false, message: "not recording" });
  }
  const asked = Number(params.timeout);
  const timeout = Number.isFinite(asked) && asked > 0 ? Math.min(asked, RECORD_WAIT_MAX_MS) : RECORD_WAIT_DEFAULT_MS;
  return new Promise((resolve) => {
    const waiters = recordingWaiters.get(record) || new Set();
    recordingWaiters.set(record, waiters);
    const done = (result) => {
      clearTimeout(timer);
      waiters.delete(done);
      resolve(result);
    };
    const timer = setTimeout(() => done({
      ok: false, recording: true, waiting: true, directory: recording.directory, goal: recording.goal,
      message: "still recording",
    }), timeout);
    waiters.add(done);
  });
}

// `gr` records for the agent; `gR` records a flow for it to learn. Either key stops whichever
// recording is running, so a stop never depends on remembering which one was started.
function toggleRecording({ learn = false } = {}) {
  if (activeRecording()) void stopRecording();
  else {
    const started = startRecording({ learn });
    const tab = currentWindows().win;
    const note = started.unavailable?.length ? " · no failed requests on this engine" : "";
    const label = learn ? "● learning — gR stops and asks for the playbook" : "● recording — gr stops";
    if (tab && !tab.isDestroyed()) sendToMainTabFrame(tab, "tweb-flash", `${label}${note}`);
  }
}

/**
 * `tweb device` — lay the page out as a phone or tablet does.
 *
 * Two things make a site serve its mobile form, and a device that sets only one of them gets a
 * half-emulated page: the viewport the media queries match against, and the user agent the
 * server and any UA-sniffing script read. Chromium's device emulation covers the first and has
 * no opinion at all about the second — `Parameters` carries no userAgent field — so the UA is
 * overridden separately, through `setUserAgent` on the same contents.
 */
const emulatedDevices = {
  // Dimensions are CSS pixels, which is what `screenSize` and `viewSize` are measured in.
  // The user agents are the real ones those devices send; a made-up string is worse than
  // none, because sniffers match on the specific tokens rather than on "looks mobile".
  "iPhone 12": {
    width: 390,
    height: 844,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15"
      + " (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  },
  iPad: {
    width: 820,
    height: 1180,
    userAgent: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15"
      + " (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  },
  "Pixel 5": {
    width: 393,
    height: 851,
    userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 5) AppleWebKit/537.36"
      + " (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
  },
};

// The user agent each tab had before emulation first overrode it. Captured on the way in
// because `getUserAgent` answers with the override once one is set, so reading it at reset
// time would restore the phone's UA over itself and leave the tab permanently mobile.
// Keyed by tab like `tabZoomFactors`, since the tab that gets reset need not be the one that
// was emulated.
const tabDefaultUserAgents = new Map();

// Resolved case-insensitively: the names are display strings with a capital and a space in
// them, and `tweb device "iphone 12"` is the same request as `tweb device "iPhone 12"`.
function findEmulatedDevice(name) {
  const wanted = String(name).trim().toLowerCase();
  const key = Object.keys(emulatedDevices).find((candidate) => candidate.toLowerCase() === wanted);
  return key ? { name: key, ...emulatedDevices[key] } : null;
}

function agentDevice(params) {
  const contents = agentContents();
  const tab = currentWindows().win;
  if (params.reset) {
    contents.disableDeviceEmulation();
    // Only if this tab was ever emulated. Restoring an uncaptured default would write the
    // literal string "undefined" as the user agent.
    if (tabDefaultUserAgents.has(tab)) {
      contents.setUserAgent(tabDefaultUserAgents.get(tab));
      tabDefaultUserAgents.delete(tab);
    }
    return { reset: true };
  }
  const device = findEmulatedDevice(params.name || "");
  if (!device) {
    throw new Error(`unknown device ${JSON.stringify(String(params.name || ""))};`
      + ` known: ${Object.keys(emulatedDevices).join(", ")}`);
  }
  // `viewSize` is what re-lays the page out at the device's width — NOT `setContentSize`.
  // The window's content size is not ours to set: `updatePaintingState` recomputes it from
  // the tmux viewport every second through the hidden-window watchdog, so a resize here is
  // reverted within a second; and until it is, `queueFrame` drops every paint whose size
  // fails to match `renderedFrameSize(viewport)`, freezing the pane on a stale frame.
  // Emulation asks the renderer for a different layout while the surface stays the size the
  // pane actually is, which is the same separation the zoom factor already relies on.
  contents.enableDeviceEmulation({
    screenPosition: "mobile",
    screenSize: { width: device.width, height: device.height },
    viewSize: { width: device.width, height: device.height },
    viewPosition: { x: 0, y: 0 },
    // Zero means "keep the pane's own scale factor". Forcing the device's 2x or 3x would
    // render a frame the terminal has to scale down again for no gain in fidelity.
    deviceScaleFactor: 0,
    scale: 1,
  });
  if (!tabDefaultUserAgents.has(tab)) tabDefaultUserAgents.set(tab, contents.getUserAgent());
  contents.setUserAgent(device.userAgent);
  return { device: device.name, width: device.width, height: device.height };
}

// Every agent command goes through the surface hold, so a pane nobody is watching still
// answers with the page rather than with a one-pixel slice of it. The dispatch itself is
// unchanged; `withAgentSurface` is a pass-through for a visible pane.
function handleAgentCommand(method, params) {
  // A person took the input through `tweb watch`: the agent waits, rather than clicking between
  // their keystrokes. Its reads still answer, so it can follow what they did.
  if (watchStream.refusesAgentInput(method, currentPane().watchControl)) {
    throw new Error(watchStream.HUMAN_CONTROL_MESSAGE);
  }
  // A carry is asking the person (carry.cjs): input would answer it, and a screenshot, snapshot or
  // eval would read its code off the bar. Only `status` and `link` answer until the person does.
  if (carryLib.refusesDuringPrompt(method, currentPane().carryPrompt)) {
    throw new Error(carryLib.PROMPT_REFUSAL);
  }
  // Recorded before the call runs: a click that takes seconds is driving the whole time.
  if (presenceLib.noteAgentCall(panePresence(), method, params, Date.now())) sendPresence();
  // An agent working a page counts as use, for the memory guard as much as a person does: a
  // worker filling a form in a pane nobody is viewing is the hidden, silent tab the guard would
  // otherwise reload under it. Bookkeeping calls (tabs, diag, console) touch no page and do not.
  const agentTarget = currentWindows().win;
  if (agentNeedsGeometry(method) && agentTarget && !agentTarget.isDestroyed()) tabLastUserInput.set(agentTarget, Date.now());
  return withAgentSurface(method, () => dispatchAgentCommand(method, params));
}

// The pane's agent presence (agent-presence.cjs): an agent driving it, a controller linked to it.
// Kept on the pane record, created the first time anything asks.
function panePresence(pane = currentPane()) {
  if (!pane.presence) pane.presence = presenceLib.createPresence();
  return pane.presence;
}

// Re-sends the indicator's presence, and again when it next changes by time alone (the driving
// window runs out, a link expires). One timer per pane, replaced on every send.
function sendPresence(pane = currentPane()) {
  sendTabState();
  clearTimeout(pane.presenceTimer);
  const at = presenceLib.nextChange(panePresence(pane), Date.now());
  if (at === null) return;
  pane.presenceTimer = setTimeout(() => withPaneScope(pane, () => sendPresence(pane)), Math.max(50, at - Date.now() + 20));
  pane.presenceTimer.unref?.();
}

// A key, a click, a paste from the person in this pane. While an agent drives, say once that the
// two of them are racing on one page.
function noteUserInput() {
  // Recorded before the presence check, which returns early whenever no agent is driving. The
  // memory guard reads it: a tab the person worked in recently is never reloaded under them.
  const inputTab = currentWindows().win;
  if (inputTab && !inputTab.isDestroyed()) tabLastUserInput.set(inputTab, Date.now());
  if (!presenceLib.noteUserInput(panePresence(), Date.now())) return;
  const tab = currentWindows().win;
  const driving = presenceLib.presenceModel(panePresence(), Date.now()).driving;
  if (tab && !tab.isDestroyed()) sendToMainTabFrame(tab, "tweb-flash", `⚠ an agent is driving this page (${driving?.method ?? "agent"}) — your input races it`);
  console.error("tweb: user input while an agent is driving");
}

// --- `web.session.carry`: signed-in cookies to a workspace pane --------------------------------
//
// docs/design/session-carry.md. The rules are in carry.cjs and crates/tweb-cli/src/carry.rs;
// this is the reading, the bar and the push. Cookie values go from `session.cookies.get` to the
// stdin of `tweb __carry-push` and nowhere else: not a log line, an argument or an answer.

const CARRY_AUDIT_PATH = path.join(os.homedir(), ".local", "state", "tweb", "carry.log");
// Time for `warren ssh` to connect and the workspace engine to answer, after the person said yes.
// With the 60s bar it stays under the CLI's 150s read timeout (agent.rs).
const CARRY_PUSH_TIMEOUT_MS = 80_000;
// The person's standing answers (carry.cjs, "Grants"). This engine's memory only: a restart asks
// again, the same way a workspace restart drops the carried cookies.
let carryGrants = [];

// Runs a hidden `tweb` subcommand and resolves with the last JSON line it printed. The failure is
// its last stderr line: these subcommands print their reason there, never a cookie.
function runTwebJson(args, input = null, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(twebBinary(), args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`tweb ${args[0]} took longer than ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`cannot run ${twebBinary()}: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const line = stdout.trim().split("\n").reverse().find((candidate) => candidate.trim().startsWith("{"));
      if (code === 0 && line) {
        try {
          resolve(JSON.parse(line));
          return;
        } catch (error) {
          // Falls through to the failure: an answer that is not JSON is no answer.
        }
      }
      const reason = stderr.trim().split("\n").filter(Boolean).pop() || `exit ${code}`;
      reject(new Error(reason.replace(/^(tweb: )?(error: |Error: )?/, "")));
    });
    child.stdin.on("error", () => {}); // ok: a child that exits early is reported by `close`.
    child.stdin.end(input ?? "");
  });
}

// `presence.py`'s answer for this pane (harness#10), or `unknown` when it cannot say.
// `TWEB_PRESENCE_CMD` replaces it (a shell command; the pane is in `TWEB_PANE`), for tests.
function carryPresence(paneId) {
  const custom = process.env.TWEB_PRESENCE_CMD;
  const [file, args] = custom
    ? ["/bin/sh", ["-c", custom]]
    : ["python3", [path.join(os.homedir(), ".claude", "hooks", "presence.py"), "--pane", paneId || "", "--json"]];
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 5000, env: { ...process.env, TWEB_PANE: paneId || "" } }, (error, stdout) => {
      if (error) {
        resolve({ human: "unknown", why: error.message.split("\n")[0] });
        return;
      }
      try {
        const answer = JSON.parse(String(stdout).trim().split("\n").pop());
        resolve({ human: String(answer.human || "unknown"), why: answer.why || null });
      } catch (parseError) {
        resolve({ human: "unknown", why: "presence printed no JSON" });
      }
    });
  });
}

// A banner that says a carry is waiting and where. It never carries the code: the answer is read
// off the bar in the pane, which is what keeps it a person at that pane. `TWEB_CARRY_BANNER_CMD`
// replaces it (a shell command with `TWEB_BANNER_TITLE`, `TWEB_BANNER_MESSAGE`, `TWEB_PANE`).
function ringCarryBanner(paneId, message) {
  const title = "tweb carry is waiting";
  const env = { ...process.env, TWEB_BANNER_TITLE: title, TWEB_BANNER_MESSAGE: message, TWEB_PANE: paneId || "" };
  const custom = process.env.TWEB_CARRY_BANNER_CMD;
  const hooks = path.join(os.homedir(), ".claude", "hooks");
  const [file, args] = custom
    ? ["/bin/sh", ["-c", custom]]
    : ["python3", ["-c", "import os,sys; sys.path.insert(0, sys.argv[1]); from notify import banner; banner(os.environ['TWEB_BANNER_TITLE'], os.environ['TWEB_BANNER_MESSAGE'], os.environ.get('TWEB_PANE', ''))", hooks]];
  execFile(file, args, { timeout: 10_000, env }, (error) => {
    if (error && debugLogging) console.error(`tweb: carry banner failed: ${error.message}`);
  });
}

function writeCarryAudit(entry) {
  try {
    mkdirSync(path.dirname(CARRY_AUDIT_PATH), { recursive: true });
    appendFileSync(CARRY_AUDIT_PATH, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch (error) {
    console.error(`tweb: could not record the carry in ${CARRY_AUDIT_PATH}: ${error.message}`);
  }
}

// Shows the bar on the pane's active tab, and moves it when the person switches tabs: a key goes
// to the pane whichever tab is in front, so the question has to be in front too.
function renderCarryPrompt(prompt) {
  const tab = currentWindows().win;
  if (prompt.shownOn && prompt.shownOn !== tab && !prompt.shownOn.isDestroyed()) {
    sendToMainTabFrame(prompt.shownOn, "tweb-carry", null);
  }
  prompt.shownOn = tab && !tab.isDestroyed() ? tab : null;
  if (!prompt.shownOn) return;
  const secondsLeft = Math.max(0, Math.ceil((prompt.deadline - Date.now()) / 1000));
  sendToMainTabFrame(prompt.shownOn, "tweb-carry", {
    text: carryLib.promptText({ ...prompt.info, code: prompt.state.code, secondsLeft }),
    typed: prompt.state.typed.length,
    wrong: prompt.state.wrong,
  });
}

// Asks the person in this pane. Resolves `confirmed`, `refused` or `timeout`; one question per
// pane at a time.
function askCarry(pane, info, timeoutMs) {
  return new Promise((resolve) => {
    const crypto = require("node:crypto");
    // `TWEB_CARRY_TEST_CODE` fixes the code for the e2e harness, which drives the bar with
    // `tmux send-keys` and cannot read the picture. It is this engine's own environment: whoever
    // sets it started the engine, and could read the profile's cookies directly anyway.
    const testCode = carryLib.validCode(process.env.TWEB_CARRY_TEST_CODE) ? process.env.TWEB_CARRY_TEST_CODE : null;
    const prompt = {
      info,
      state: carryLib.newPrompt(testCode || carryLib.newCode(() => crypto.randomInt(0, 1 << 30) / (1 << 30))),
      deadline: Date.now() + timeoutMs,
      shownOn: null,
    };
    prompt.finish = (outcome) => {
      if (pane.carryPrompt !== prompt) return;
      pane.carryPrompt = null;
      clearTimeout(prompt.timer);
      clearInterval(prompt.ticker);
      if (prompt.shownOn && !prompt.shownOn.isDestroyed()) sendToMainTabFrame(prompt.shownOn, "tweb-carry", null);
      resolve(outcome);
    };
    prompt.answer = (key) => {
      prompt.state = carryLib.answerKey(prompt.state, key);
      if (prompt.state.outcome) prompt.finish(prompt.state.outcome);
      else renderCarryPrompt(prompt);
    };
    pane.carryPrompt = prompt;
    prompt.timer = setTimeout(() => withPaneScope(pane, () => prompt.finish("timeout")), timeoutMs);
    // Once a second: the countdown, and the bar again on a page that navigated under it.
    prompt.ticker = setInterval(() => withPaneScope(pane, () => renderCarryPrompt(prompt)), 1000);
    renderCarryPrompt(prompt);
  });
}

// One key from the tty while the bar is up. Hangul under a Korean input source is the keys that
// typed it (hangul-keys.cjs), as everywhere else in normal mode.
function answerCarryKey(prompt, key, modifiers) {
  if (key === "Escape") return prompt.answer("Escape");
  if (modifiers.includes("control")) {
    if (key === "c") prompt.answer("ctrl-c");
    return;
  }
  if (modifiers.includes("meta") || modifiers.includes("alt") || key.length !== 1) return;
  for (const typed of hangulKeys(key) || [key]) prompt.answer(typed);
}

async function carryCookies(params) {
  const pane = currentPane();
  const workspace = String(params?.workspace || "");
  const requested = Array.isArray(params?.domains) ? params.domains.map(String) : [];
  const toPane = params?.toPane ? String(params.toPane) : null;
  const byAgent = params?.remote === true;
  const paneId = tmuxPaneId();
  let askedGrant = 0;
  const audit = {
    at: Math.floor(Date.now() / 1000), side: "laptop", ws: workspace, pane: paneId, toPane,
    domains: requested, by: byAgent ? "agent-request" : "person", confirmed: false,
  };
  // A fixed code weakens the bar to a known answer; if it ever leaks into a daily engine's
  // environment, the record says so.
  if (carryLib.validCode(process.env.TWEB_CARRY_TEST_CODE)) audit.testCode = true;
  try {
    if (!workspace) throw new Error("name the workspace to carry to");
    askedGrant = carryLib.grantSeconds(params?.grantSeconds);
    const tab = currentWindows().win;
    if (!tab || tab.isDestroyed()) throw new Error("this pane has no page");
    const engine = tabEngine(tab);
    if (engine !== "electron") {
      throw new Error(`carry reads cookies from the Electron engine; this tab is on ${engine} (open the site in an Electron tab)`);
    }
    if (pane.carryPrompt) throw new Error(carryLib.PROMPT_REFUSAL);
    // agent-browser's CDP relay reaches the page without this socket, so the bar would not hold
    // it off. Asked while one is open, the carry waits for the run to end instead.
    if (currentWindows().actionRelay) throw new Error("an agent-browser run (`tweb action`) holds this pane; carry after it ends");

    const plan = await runTwebJson(["__carry-plan", workspace, ...requested]);
    const domains = Array.isArray(plan.domains) ? plan.domains : [];
    audit.domains = domains;
    // A sign-in domain lifted by `allow_sso` is asked about every time: a grant never covers one,
    // and none is made for one.
    const signIn = Array.isArray(plan.sso) ? plan.sso : [];
    if (askedGrant && signIn.length) {
      throw new Error(`a grant cannot cover a sign-in domain (${signIn.join(", ")}); carry it without --grant`);
    }
    const grant = signIn.length ? null : carryLib.grantCovers(carryGrants, workspace, domains, Date.now());

    let decision = { ask: true, banner: false, timeoutMs: carryLib.PRESENT_TIMEOUT_MS };
    if (grant) {
      // The person already answered. The presence check exists so a bar nobody sees is not shown;
      // with no bar it has nothing to decide.
      decision = { ask: false };
      audit.allowedBy = "grant";
      audit.grantExpiresAt = Math.floor(grant.expiresAt / 1000);
    } else if (byAgent) {
      const presence = await carryPresence(paneId);
      audit.presence = presence.human;
      decision = carryLib.presencePlan(presence.human);
      if (!decision.ask) throw new Error("the person is not at the laptop");
    }

    // The whole store, filtered here: `cookies.get({ domain })` left out a host-only cookie on a
    // subdomain (`www.` under `.example.com`), measured in the e2e. Only the allowed ones leave
    // this process; reading the rest touches nothing outside it.
    const found = await tab.webContents.session.cookies.get({});
    const { carry, skipped } = carryLib.selectCookies(found, domains);
    audit.count = carry.length;
    audit.skipped = skipped;
    if (!carry.length) throw new Error(`no cookies for ${domains.join(", ")} on this laptop: sign in here first`);

    let granted = null;
    if (!grant) {
      const info = { domains, count: carry.length, workspace, requester: byAgent ? "agent" : "person", grantSeconds: askedGrant };
      if (decision.banner) ringCarryBanner(paneId, `carry ${domains.join(", ")} to ${workspace}: answer in pane ${paneId || "?"}`);
      const outcome = await askCarry(pane, info, decision.timeoutMs);
      audit.outcome = outcome;
      if (outcome === "timeout") throw new Error("the person did not confirm the carry");
      if (outcome !== "confirmed") throw new Error("the person refused the carry");
      audit.confirmed = true;
      audit.allowedBy = "bar";
      if (askedGrant) {
        // Made before the push: the person said yes to the grant, not to the push succeeding, and
        // an agent retrying a failed push should not have to ask again.
        ({ grants: carryGrants, grant: granted } = carryLib.addGrant(carryGrants, workspace, domains, askedGrant, Date.now()));
        audit.granted = askedGrant;
        audit.grantExpiresAt = Math.floor(granted.expiresAt / 1000);
      }
    }

    const reply = await runTwebJson(
      ["__carry-push", workspace, ...(toPane ? ["--to-pane", toPane] : [])],
      JSON.stringify({ from: os.hostname(), cookies: carry }),
      CARRY_PUSH_TIMEOUT_MS,
    );
    const { imported, failed, ok } = carryLib.importCounts(reply, carry.length);
    Object.assign(audit, { imported, failed, ok });
    const refused = failed > 0 ? `; ${failed} failed` : "";
    sendToMainTabFrame(tab, "tweb-flash", `⇄ carried ${imported} cookie${imported === 1 ? "" : "s"} to ${workspace}${refused}`);
    const standing = grant || granted;
    return {
      ok, carried: imported, failed, skipped, domains, pane: reply.pane ?? toPane,
      allowedBy: grant ? "grant" : "bar",
      grant: standing ? { secondsLeft: Math.ceil((standing.expiresAt - Date.now()) / 1000), created: Boolean(granted) } : null,
    };
  } catch (error) {
    audit.ok = false;
    audit.error = error.message;
    throw error;
  } finally {
    writeCarryAudit(audit);
  }
}

// `tweb session grants` and `tweb session revoke`. Listing names no value; revoking only takes
// permission away, so neither needs the person.
function carryGrantList() {
  return { grants: carryLib.grantSummary(carryGrants, Date.now()) };
}

function carryGrantRevoke(params) {
  const workspace = params?.workspace ? String(params.workspace) : "";
  const result = carryLib.revokeGrants(carryGrants, workspace, Date.now());
  carryGrants = result.grants;
  writeCarryAudit({ at: Math.floor(Date.now() / 1000), side: "laptop", revoke: workspace || "*", revoked: result.revoked });
  return { revoked: result.revoked };
}

// The workspace end of a carry: the cookies `tweb __session-import` read from its stdin, into
// this pane's Electron session as session cookies. Answers counts only.
//
// Refused on macOS unless `TWEB_CARRY_IMPORT=1`: the laptop is where cookies are read, not
// written, and a workspace agent reaching the laptop socket through `tweb-laptop` must not be able
// to plant a signed-in cookie in the person's own browser.
async function importCarriedCookies(params) {
  if (process.platform === "darwin" && process.env.TWEB_CARRY_IMPORT !== "1") {
    throw new Error("this engine does not take carried cookies (it is the laptop end; set TWEB_CARRY_IMPORT=1 to test)");
  }
  const tab = currentWindows().win;
  if (!tab || tab.isDestroyed()) throw new Error("open a page in this pane first");
  const engine = tabEngine(tab);
  if (engine !== "electron") throw new Error(`carried cookies go into the Electron engine; this tab is on ${engine}`);
  const cookies = Array.isArray(params?.cookies) ? params.cookies : [];
  const session = tab.webContents.session;
  let imported = 0;
  let failed = 0;
  for (const cookie of cookies) {
    const details = carryLib.importableDetails(cookie);
    if (!details) {
      failed += 1;
      continue;
    }
    try {
      await session.cookies.set(details);
      imported += 1;
    } catch {
      failed += 1;
    }
  }
  return { imported, failed, pane: tmuxPaneId() };
}

// --- `tweb action`: agent-browser on this pane's tab ------------------------------------------
//
// The CLI runs agent-browser against a CDP endpoint and needs to know which. On an Electron tab that
// is a relay opened here for this run (cdp-relay.cjs): it shows this pane's tab and nothing else,
// so there is no tab to pick, and it closes at `action-release` or when the hold times out. A
// Chrome-engine tab is on the engine Chrome's own debugging port, which that engine has always had
// (cdp/connection.cjs), and the CLI picks the tab there by its target id, URL and timeOrigin.
//
// The surface is held open for the whole run, not only for this call: agent-browser talks to the
// page directly, so the hold every `tweb` agent method gets around itself (`withAgentSurface`)
// never wraps it, and a hidden pane's page would be laid out one pixel tall underneath it.
const ACTION_HOLD_MAX_MS = 120_000;

async function actionTarget(params) {
  const tab = agentTab();
  const kind = tabEngine(tab);
  const windows = currentWindows();
  const record = currentPane();
  const holdMs = Math.max(1000, Math.min(ACTION_HOLD_MAX_MS, Number(params?.holdMs) || 60_000));
  const contents = tab.webContents;
  let port = null;
  let targetId = null;
  let wsUrl = null;
  if (kind === "electron") {
    if (!agentCdpAllowed()) throw new Error("agent.cdp is off in config.toml, so tweb action cannot drive an Electron tab");
    if (!ensureDebugger(tab)) throw new Error("this tab's debugger is held by something else (DevTools?), so agent-browser cannot reach it");
    // One run at a time per pane: a second `tweb action` while one is open replaces its relay.
    await closeActionRelay(windows);
    windows.actionRelay = await openCdpRelay({
      debugger: contents.debugger,
      page: () => ({ url: contents.isDestroyed() ? "" : contents.getURL(), title: contents.isDestroyed() ? "" : contents.getTitle() }),
    });
    wsUrl = windows.actionRelay.url;
  } else if (kind === "chrome") {
    const engine = pageBackend.engineFor("chrome");
    port = engine?.debuggingPort || null;
    targetId = contents.targetId || null;
    if (!port) throw new Error("the Chrome engine has no debugging port yet");
  } else {
    throw new Error(`a ${kind} tab has no CDP endpoint; agent-browser needs the Electron or Chrome engine (tweb tab engine chrome)`);
  }
  // The timer is the backstop for both the surface and the relay: a CLI killed mid-run never sends
  // the release, and neither may outlive the run by more than the hold.
  if (windows.actionHold) clearTimeout(windows.actionHold);
  if (!record.visible && !windows.actionHeld) {
    holdSurface(windows, Date.now(), holdMs);
    windows.actionHeld = true;
    updatePaintingState();
    await awaitRestoredLayout(contents);
  }
  windows.actionHold = setTimeout(() => withPaneScope(record, () => { void actionRelease(windows); }), holdMs);
  const timeOrigin = await contents.executeJavaScript("performance.timeOrigin", true).catch(() => null);
  return {
    engine: kind,
    port,
    targetId,
    wsUrl,
    // The agent-browser session the CLI uses for this pane: one per pane, so two panes' runs do not
    // share a connection, and a pane's next run reconnects the same session to its new relay.
    session: `tweb-${String(record.key || "pane").replace(/[^A-Za-z0-9_-]/g, "_")}`,
    url: contents.getURL(),
    title: contents.getTitle(),
    timeOrigin,
    held: Boolean(windows.actionHeld),
  };
}

async function closeActionRelay(windows) {
  const relay = windows.actionRelay;
  windows.actionRelay = null;
  if (relay) await relay.close();
}

async function actionRelease(windows = currentWindows()) {
  if (windows.actionHold) clearTimeout(windows.actionHold);
  windows.actionHold = null;
  const hadRelay = Boolean(windows.actionRelay);
  await closeActionRelay(windows);
  if (windows.actionHeld) {
    windows.actionHeld = false;
    if (releaseSurface(windows)) updatePaintingState();
  }
  return { released: true, relayClosed: hadRelay };
}

async function dispatchAgentCommand(method, params) {
  // An agent call reaches the pane without any terminal input, which is where a dead tab used to be
  // dropped (`reconcileDestroyedTabs`); a pane left on one answered every call "no active tab".
  reconcileDestroyedTabs();
  switch (method) {
    // Page-side methods run inside the preload, next to the hint machinery.
    case "snapshot":
    case "info":
    case "query":
      return agentPageRequest(method, params);
    case "diag": {
      // Read each out-of-process frame's picker state first, so `agentDiagnostics` reports it.
      await refreshOopifPickers(agentTab());
      const engine = agentDiagnostics();
      // The shortcut runtime's own state is only reachable through the preload.
      // A page that cannot answer is worth reporting, not worth failing over.
      let page = null;
      try {
        page = await agentPageRequest("page-diag", {}, 3000);
      } catch (error) {
        page = { error: String(error?.message || error) };
      }
      let memory = null;
      try {
        memory = rendererMemoryReport();
      } catch (error) {
        memory = { error: String(error?.message || error) };
      }
      return { ...engine, memory, page };
    }
    // Reporting only, like `diag`. The loader keeps its results precisely so this can answer
    // without re-reading the profile directory.
    case "extensions":
      return extensionReport(extensionResults, extensionsDirectory);
    case "action-target":
      return actionTarget(params);
    case "action-release":
      return actionRelease();
    case "engine-log": {
      const limit = Number.isInteger(params?.limit) ? Math.max(1, Math.min(400, params.limit)) : 60;
      return { lines: engineLog.slice(-limit) };
    }
    case "act": {
      const result = await agentPageRequest("act", params);
      if (result.click) {
        agentNativeClick(result.click);
        return { ok: true, clicked: result.click };
      }
      if (result.hover) {
        const tab = agentTab();
        sendPointerEvent(tab, { type: "mouseMove", ...pageToWindowPoint(tab.webContents, result.hover) });
        return { ok: true, hovered: result.hover };
      }
      return { ok: true, ...result };
    }
    case "navigate": {
      // `tweb back` exists, but `tweb navigate back` used to load https://back.
      const word = historyWord(params.url);
      if (word) return dispatchAgentCommand(word, {});
      // The tab that already shows this page, when one does, is switched to and left as it is: a
      // form half filled or a scroll position is the reason the tab was kept, and loading it again
      // threw that away. `reload` loads it there anyway (a brief regenerated since); `new` opens
      // the page in a tab of its own even so. See tab-dedupe.cjs for why a copy is avoided at all.
      const url = normalizeUrl(String(params.url || ""));
      if (params.new) {
        openTabRouted(currentWindows().win, url, true);
        await settledLoad(currentWindows().win);
        return { url: agentContents().getURL(), title: agentContents().getTitle(), opened: true };
      }
      const showing = activateTabShowing(url, { countActive: true });
      if (showing && !params.reload) {
        return { url: showing.webContents.getURL(), title: showing.webContents.getTitle(), reused: true };
      }
      const tab = agentTab();
      const contents = tab.webContents;
      const navigated = await agentNavigateTab(url, {
        load: (url) => contents.loadURL(url),
        isLoading: () => contents.isLoading(),
        currentUrl: () => contents.getURL(),
        title: () => contents.getTitle(),
        failure: () => tabLoadFailures.get(tab) || null,
        clearFailure: () => tabLoadFailures.delete(tab),
      });
      return showing ? { ...navigated, reused: true, reloaded: true } : navigated;
    }
    case "back": {
      const history = agentContents().navigationHistory;
      if (!history.canGoBack()) throw new Error("no earlier entry in history");
      history.goBack();
      return { ok: true };
    }
    case "forward": {
      const history = agentContents().navigationHistory;
      if (!history.canGoForward()) throw new Error("no later entry in history");
      history.goForward();
      return { ok: true };
    }
    case "reload":
      agentContents().reload();
      return { ok: true };
    case "press":
      agentPressKey(String(params.key || ""), params.modifiers || []);
      return { ok: true };
    case "watch":
      return startWatch(params);
    case "watch-control":
      return watchControl(params);
    case "watch-input":
      return watchInput(params);
    case "watch-view":
      return watchView(params);
    case "watch-refresh":
      return watchRefresh(params);
    case "carry":
      return carryCookies(params);
    case "carry-import":
      return importCarriedCookies(params);
    case "carry-grants":
      return carryGrantList();
    case "carry-revoke":
      return carryGrantRevoke(params);
    case "type":
      agentTypeText(String(params.text ?? ""));
      return { ok: true };
    case "eval": {
      // Through the debugger where there is one: `executeJavaScript` reports a thrown exception
      // only as "Script failed to execute", and the exception is the answer (see agent-eval.cjs).
      const tab = agentTab();
      const contents = tab.webContents;
      const debuggerSend = !capability(contents, "reportsScriptExceptions") && ensureDebugger(tab)
        ? (method, commandParams) => contents.debugger.sendCommand(method, commandParams)
        : null;
      return evaluate(params.script, {
        debuggerSend,
        executeJavaScript: (script) => contents.executeJavaScript(script, true),
      });
    }
    case "screenshot":
      return agentScreenshot(params);
    case "full-screenshot":
      return agentFullScreenshot(params);
    case "pdf":
      return agentPdf(params);
    case "device":
      return agentDevice(params);
    case "wait":
      return agentWaitFor(params);
    case "tabs":
      return agentTabList();
    case "tab":
      activateTab(Number(params.index));
      return agentTabList();
    case "tab-new":
      if (params.url) {
        const url = normalizeUrl(String(params.url));
        // The same rule as `navigate`: an open copy of the page is switched to and left as it is,
        // loaded again only with `reload`, and `new` makes a second one regardless.
        const existing = params.new ? null : activateTabShowing(url, { countActive: true });
        if (existing && params.reload) void existing.webContents.loadURL(url).catch(() => {});
        else if (!existing) openTabRouted(currentWindows().win, url, true);
        if (existing) return { ...agentTabList(), reused: true, reloaded: Boolean(params.reload) };
      }
      else refreshStartPage(createTab(newTabPage(), true));
      return agentTabList();
    // A tab moved to another page engine in place, as the engine badge does. Answers once the new
    // tab is in the list, so the list returned shows it; `ok: false` says why it did not move.
    case "tab-engine": {
      const index = params.index == null ? currentWindows().activeTabIndex : Number(params.index);
      const tab = currentWindows().tabs[index];
      if (!tab) throw new Error(`no tab ${index}`);
      if (params.engine == null) return agentTabList();
      const engine = engineKind(params.engine);
      if (!engine) throw new Error(`unknown engine ${params.engine} (electron, chrome or webkit)`);
      const available = remote && engine !== "electron"
        ? { ok: false, reason: "--ssh panes stay on Electron" }
        : engineAvailability(engine);
      if (!available.ok) throw new Error(`${engine} is unavailable here: ${available.reason}`);
      const moved = await switchTabEngine(tab, engine);
      if (!moved) throw new Error(`the tab did not move to ${engine}; see the engine log`);
      await settledLoad(moved);
      return agentTabList();
    }
    case "tab-close":
      // `null` as well as absent: the CLI sends `{"index": null}` for a bare `tweb tab close`, and
      // `Number(null)` is 0 — so "close this tab" closed the FIRST tab instead.
      closeTab(params.index == null ? currentWindows().activeTabIndex : Number(params.index));
      return agentTabList();
    case "console":
      return { messages: params.clear ? consoleLog.splice(0) : consoleLog.slice(-(params.limit || 100)) };
    case "errors":
      return { errors: consoleLog.filter((entry) => entry.level === "error").slice(-(params.limit || 50)) };
    case "network":
      return { requests: params.clear ? networkLog.splice(0) : networkLog.slice(-(params.limit || 100)) };
    case "devtools": {
      // Chrome's own DevTools for this pane's page, opened by the CLI in a pane of its own.
      // Only the Chrome engine serves that page; Electron's offscreen tabs keep `devTools: false`.
      const active = currentWindows().win;
      const engine = active && !active.isDestroyed() ? pageBackend.engineFor(tabEngine(active)) : null;
      if (!engine?.devtoolsFor) {
        return { ok: false, message: "DevTools needs a tab on the Chrome engine (--engine chrome, or the engine badge)" };
      }
      return engine.devtoolsFor(active.webContents);
    }
    case "inspect-element": {
      // The user picked an element in inspect mode. Forward the payload the preload
      // collected to the agent — or answer null if nothing has been picked.
      const result = await agentPageRequest("inspect-element", {}, 3000);
      if (!result) return { ok: false, message: "no element picked" };
      // `--send`: the same push the inspect `a` key does, for a caller in another pane.
      if (params?.send) return { ...result, sent: await sendInspectToAgent(agentTab(), result) };
      return result;
    }
    case "record-start":
      return startRecording(params);
    case "record-stop":
      return stopRecording(params);
    case "record-wait":
      return waitForRecording(params);
    case "record-status": {
      const recording = activeRecording();
      return recording
        ? {
          recording: true, directory: recording.directory, events: recording.events.length, keyframes: recording.keyframes,
          learn: recording.learn, goal: recording.goal,
        }
        : { recording: false };
    }
    // Through `toggleFloat`, the same path as `w`. These used to flip the flag and repaint, which
    // skipped everything else `w` does: the headless refusal, the status badge, and on pin the
    // screen clear and the re-placement — so a pane pinned from the CLI stayed black.
    case "float": {
      if (!inputState().floating) toggleFloat();
      return inputState().floating
        ? { ok: true, floating: true }
        : { ok: false, floating: false, message: "Floating needs a display; this engine runs headless" };
    }
    case "pin": {
      // The tmux selection is left where the caller is. `w` brings the user back to the pane they
      // floated from; a CLI caller may be in another window on purpose.
      if (inputState().floating) toggleFloat(false, { restoreFocus: false });
      return { ok: true, floating: false };
    }
    case "capture":
      return agentCapture(params);
    case "link": {
      const result = presenceLib.applyLink(panePresence(), params, Date.now());
      sendPresence();
      return result;
    }
    case "status":
      return {
        pid: process.pid,
        pane: ownTmuxPane,
        // Who else is at this pane: an agent driving it, a controller linked to it.
        presence: presenceLib.presenceModel(panePresence(), Date.now()),
        // Which page engine serves this pane: `tweb chrome login` must not close a Chrome a pane
        // is still driving, and this is the only place that can say so.
        browser: pageBackend.kind,
        // Every engine with tabs in this pane: a Chrome tab in an Electron pane drives Chrome too.
        engines: pageBackend.startedKinds(),
        tabs: agentTabList(),
        // Exceptions this engine caught instead of crashing or showing a dialog; see `noteUncaught`.
        engineErrors: engineErrorSummary(),
        // People watching through `tweb watch`. While `input` is "person" the agent's input is
        // refused; while `viewport` is set the page is laid out for their screen, not this pane.
        watch: watchSummary(),
      };
    // A peer says the claim changed. Nothing is returned and nothing is trusted — the
    // claim file is still the truth, this only saves waiting for the next poll.
    case "audio-sync":
      return { ok: true, ...reconcileAudio() };
    default:
      throw new Error(`unknown method ${JSON.stringify(method)}`);
  }
}

// IME composition is the terminal emulator's job, and it paints the pending
// syllable at the terminal cursor. That cursor sits wherever we last left it —
// the pane origin — so Korean input composes off in a corner instead of at the
// field. Park the cursor on the cell holding the web caret while a field is focused.
// Per-pane, on the input state: the coordinates are written to the pane's own terminal through
// `paneWrite`, so a shared cell parked every pane's cursor at whichever pane last reported a caret —
// and a hidden flag shared means one pane's blur leaves another pane's cursor showing.
// Parked HIDDEN: the terminal still composes there and places the candidate window from it, and
// the page draws its own caret. Why, with the sources it was read in: terminal-caret.cjs.
// Where a fixed-width font puts its baseline inside the cell. The terminal paints
// preedit on that baseline, so the row has to be picked by baseline — matching
// cell *centres* floated a composing syllable a row above tall page text.
const CARET_BASELINE = 0.78;



function unparkTerminalCaret() {
  const input = inputState();
  input.caretCell = null;
  input.caretPoint = null;
  // Reported on every frame with no caret, so it writes only on the transition. `caretHidden`
  // now means "not parked": the cursor is hidden either way.
  if (input.caretHidden) return;
  input.caretHidden = true;
  try { paneWrite(unparkSequence()); } catch (error) { void error; }
}

// preload가 조합 위치를 셀에 맞출 수 있도록 main이 pane 크기와 확대율을 CSS 픽셀로 변환한다.
// ime.slot_cells는 현재 줄에서 조합을 시작하는 데 필요한 여유 셀 수다.

function cellMetrics() {
  if (!currentFrames().viewport || !currentWindows().win || currentWindows().win.isDestroyed()) return null;
  const logical = tabLogicalSize(currentWindows().win, currentFrames().viewport);
  const zoom = currentWindows().win.webContents.getZoomFactor() || 1;
  return {
    width: logical.width / Math.max(1, currentFrames().cells.cols) / zoom,
    height: logical.height / Math.max(1, currentFrames().cells.rows) / zoom,
    columns: settings.get("ime.slot_cells"),
  };
}

function broadcastCellMetrics(tab = currentWindows().win) {
  if (!tab || tab.isDestroyed() || tab !== currentWindows().win) return;
  sendToTabFrames(tab, "tweb-cell-metrics", cellMetrics());
}

// The page reports the caret in CSS pixels and dedupes on them, so a zoom step or
// a pane resize moves the cell under a caret that never "moved" — and the report
// that would correct it never comes. Recompute from the last one instead.
function reparkTerminalCaret() {
  if (inputState().caretPoint) moveTerminalCaret(inputState().caretPoint);
}

function moveTerminalCaret(point) {
  const vp = currentFrames().viewport;
  if (!point || !vp || !currentWindows().win || currentWindows().win.isDestroyed()) {
    // Unconditionally, not just when a caret was parked: a frame's cursor anchoring can
    // leave a visible cursor at the pane origin even when TWeb never put one there, and in
    // the corner that reads as a caret sitting in the wrong place.
    unparkTerminalCaret();
    return;
  }
  const logical = tabLogicalSize(currentWindows().win, vp);
  const zoom = currentWindows().win.webContents.getZoomFactor() || 1;
  const cellWidth = logical.width / Math.max(1, currentFrames().cells.cols);
  const cellHeight = logical.height / Math.max(1, currentFrames().cells.rows);
  // Nearest cell edge, not the containing cell: a bar on the left edge is off by
  // at most half a cell that way instead of a whole one.
  const col = Math.min(currentFrames().cells.cols, Math.max(1, Math.round(point.x * zoom / cellWidth) + 1));
  const baseline = (point.y + (point.height || 0) * CARET_BASELINE) * zoom;
  const row = Math.min(currentFrames().cells.rows,
    Math.max(1, Math.round(baseline / cellHeight - CARET_BASELINE) + 1));
  inputState().caretPoint = { x: point.x, y: point.y, height: point.height || 0 };
  if (inputState().caretCell && inputState().caretCell.row === row && inputState().caretCell.col === col) return;
  inputState().caretCell = { row, col };
  writeTerminalCaret(row, col);
}

function writeTerminalCaret(row, col) {
  inputState().caretHidden = false;
  try {
    paneWrite(parkSequence(row, col));
  } catch (error) {
    void error;
  }
}

// The mouse pointer's shape, from the page to the terminal (OSC 22).
//
// The page is pixels in a Kitty placement, so the terminal knows nothing of the link or text field
// under the pointer and kept the arrow over all of them. Chromium still decides the shape and says
// so in `cursor-changed`; Ghostty and kitty take a CSS cursor name in OSC 22. The shape is the
// terminal window's, not the pane's, so it is put back to the default when the pointer leaves the
// pane (see withNativePane) — otherwise a hand would stay over the shell next door.
//
// Chromium's names are mostly CSS's already; these are the ones that are not. Measured: a link
// reports `hand`, which a terminal reading CSS names would not know.
const POINTER_SHAPE_NAMES = { hand: "pointer", nodrop: "no-drop", custom: "default" };

function pointerShapeName(type) {
  if (!type || typeof type !== "string") return "default";
  // Middle-button autoscroll (`m-panning`, `e-panning`, ...) has no CSS name of its own.
  if (type.endsWith("-panning")) return "all-scroll";
  return POINTER_SHAPE_NAMES[type] || type;
}

function writePointerShape(type) {
  const input = inputState();
  const name = pointerShapeName(type);
  if ((input.pointerShape || "default") === name) return;
  input.pointerShape = name;
  const osc = `${ESC}]22;${name}${ESC}\\`;
  try {
    paneWrite(unanchoredPassthrough(osc, paneIsInTmux()));
  } catch (error) {
    void error;
  }
}

// Every graphics write parks the cursor at the pane origin and restores it afterwards, but
// the restore is the terminal's single DECSC slot — which the caret's own placement does
// not own. In practice the cursor ends up back at the origin, so a caret parked on a word
// halfway down the page slides to the pane's top-left corner as soon as the next frame
// goes out. Frames are continuous, so it never stays where it was put.
//
// Rewriting the same position is a few bytes and idempotent, so the caret is simply
// re-asserted after anything that moves the cursor.
function reassertTerminalCaret() {
  const input = inputState();
  if (!input.caretCell) return;
  writeTerminalCaret(input.caretCell.row, input.caretCell.col);
}

// The page reports CSS pixels but sendInputEvent takes unzoomed window
// coordinates, so every synthetic pointer event has to be scaled by the zoom
// factor. Without this a click lands off-target on any page that is not at 100%.
function pageToWindowPoint(contents, point) {
  const zoom = contents.getZoomFactor() || 1;
  return {
    x: Math.max(0, Math.round(point.x * zoom)),
    y: Math.max(0, Math.round(point.y * zoom)),
  };
}

// A click point reported by a subframe, moved into the top frame's viewport.
//
// A frame hints in its own coordinates and `topViewportPoint` walks up to convert — but that
// walk throws at a cross-origin boundary, and the preload's `postMessage` fallback needs every
// frame in the chain to relay. Measured with an embedded app two frames deep: the child reported
// `255,508` for a button that is at `723,637` on screen, so the click landed on the page behind
// the panel. The engine already knows where each out-of-process frame sits — it reads those
// boxes to route pointer events — so the correction is free and needs nobody to relay anything.
function frameViewportPoint(tab, sourceFrame, point) {
  if (!sourceFrame || sourceFrame === tab.webContents.mainFrame) return point;
  const url = String(sourceFrame.url || "");
  for (const info of oopifSessions(tab).values()) {
    if (!info.rect || String(info.url || "") !== url) continue;
    return { x: point.x + info.rect.x, y: point.y + info.rect.y };
  }
  return point;
}

// Send one pointer event, by the route that can reach every frame.
//
// `sendInputEvent` delivers into the root frame's widget and stops at a process boundary, so a
// click over a cross-site iframe lands on the `<iframe>` element rather than in the page it
// holds. CDP's input router owns the hit-test data for the whole frame tree and forwards to
// whichever process owns the pixels — the route a real mouse takes. See oopif-input.cjs for the
// measurement that established this.
//
// The debugger can be unavailable (devtools or an extension host owns it), so `sendInputEvent`
// stays as the fallback rather than being replaced: it is right for everything except an OOPIF,
// and an OOPIF is unreachable either way when CDP cannot be had.
//
// `event.x`/`event.y` are WINDOW coordinates — unzoomed DIPs, what `sendInputEvent` takes and
// what every caller here already produces. CDP wants CSS pixels in the top frame's viewport,
// which is the same point divided by the zoom factor. This pane runs at 0.8 by default, so
// skipping that conversion puts every click a fifth of the way off target.
// Attached OOPIF sessions, per tab: sessionId -> { frameId, url, rect }.
//
// `rect` is where that frame sits in the TOP frame's viewport, in CSS pixels. It cannot come
// from the child — a frame cannot measure its own box, since the box is an element in its
// parent's document — so it is read from the page whose document holds the `<iframe>`, keyed by
// the frame id CDP hands out at attach time.
// Set by the window-open handler and consumed by `did-create-window`, which is not told
// the disposition. One at a time: Chromium creates the window synchronously from the handler.
let pendingWindowOpen = null;

// The frame session holding a drag, per tab — see `nextCapture` in oopif-input.cjs.
const pointerCaptures = new WeakMap();

const oopifSessionsByTab = new WeakMap();

function oopifSessions(tab) {
  let sessions = oopifSessionsByTab.get(tab);
  if (!sessions) {
    sessions = new Map();
    oopifSessionsByTab.set(tab, sessions);
  }
  return sessions;
}

const autoAttachedTabs = new WeakSet();

// Ask CDP to hand us a session for every out-of-process frame as it appears.
//
// `flatten: true` is what makes those sessions addressable on this same debugger connection —
// without it each would need its own transport. Attaching is idempotent per tab and cheap: the
// sessions exist whether or not we use them, and this only asks to be told about them.
function watchOopifSessions(tab) {
  if (autoAttachedTabs.has(tab)) return;
  autoAttachedTabs.add(tab);
  const contents = tab.webContents;
  const sessions = oopifSessions(tab);
  contents.debugger.on("message", bindPane(() => tabPanes.get(tab), (_event, method, params, parentSessionId) => {
    if (method === "Target.attachedToTarget") {
      // Only iframes. A worker or a service worker has a session too and no place on screen.
      if (params?.targetInfo?.type !== "iframe") return;
      sessions.set(params.sessionId, {
        frameId: params.targetInfo.targetId,
        url: String(params.targetInfo.url || ""),
        // The session this attachment was announced on owns the document that holds the
        // `<iframe>`, and is therefore the only session that can measure where it sits. Empty
        // means the root. Without it a frame nested inside another out-of-process frame could
        // not be placed at all — see refreshOopifRects.
        parent: String(parentSessionId || ""),
        rect: null,
      });
      // A child session needs both domains of its own: `Runtime` or every evaluate on it
      // answers `Cannot find default execution context`, and `DOM` or it cannot resolve the
      // owner of a frame nested below it.
      for (const domain of ["Runtime.enable", "DOM.enable"]) {
        void contents.debugger.sendCommand(domain, {}, params.sessionId).catch((error) => {
          if (debugLogging) console.error(`tweb: oopif ${domain} failed: ${error.message}`);
        });
      }
      // And it has to be asked for ITS children in turn. An auto-attach covers one level: the
      // targets below a child are announced on that child's session or not at all. Measured on
      // a two-deep embed — the shape a Google Meet add-on has, where the vendor's frame sits
      // inside the add-on host's — the inner frame never attached, so it had no session, no
      // box, and no click could be routed into it. That is the whole bug.
      void contents.debugger.sendCommand("Target.setAutoAttach", {
        autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
      }, params.sessionId).catch((error) => {
        if (debugLogging) console.error(`tweb: oopif setAutoAttach failed: ${error.message}`);
      });
      void refreshOopifRects(tab);
    } else if (method === "Target.detachedFromTarget") {
      sessions.delete(params?.sessionId);
    }
  }));
  contents.debugger.on("detach", () => {
    autoAttachedTabs.delete(tab);
    sessions.clear();
  });
  // `DOM.getFrameOwner` and `DOM.getBoxModel` answer nothing until the DOM domain is enabled;
  // without it every rect stays null and no frame is ever aimed at.
  void contents.debugger.sendCommand("DOM.enable").catch((error) => {
    if (debugLogging) console.error(`tweb: DOM.enable failed: ${error.message}`);
  });
  void contents.debugger.sendCommand("Target.setAutoAttach", {
    autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
  }).catch((error) => {
    if (debugLogging) console.error(`tweb: setAutoAttach failed: ${error.message}`);
  });
}

// Where each attached OOPIF's `<iframe>` sits, read from the page that holds it.
//
// The frame id is the link: CDP names the target by it, and `window.frameElement` is not
// reachable across the boundary, so the parent document is asked instead. Every same-origin
// document in the tree is walked, which is exactly the set the top frame can read — a chain of
// cross-origin frames nested inside each other is out of reach, and such a frame keeps a null
// rect and is simply not aimed at.
//
// Refreshed on attach and before a press, not on every move: reading it costs a round trip into
// the page, and a frame's box changes on scroll and resize, not between a down and the up that
// follows it.
const oopifRectRefreshAt = new WeakMap();

// At most one refresh per 250ms per tab. A frame's box moves when the page scrolls or resizes,
// neither of which happens between two motion reports.
function scheduleOopifRectRefresh(tab) {
  const now = Date.now();
  if (now - (oopifRectRefreshAt.get(tab) || 0) < 250) return;
  oopifRectRefreshAt.set(tab, now);
  void refreshOopifRects(tab);
}

// One CDP command on an out-of-process frame's session, bounded.
//
// A frame that is still being created, or has just navigated, can leave a command unanswered
// rather than failing it — measured on a Google Meet add-on panel: one `Runtime.evaluate` never
// came back, and because the read that issued it was awaited, `diag` never returned either. A
// read that cannot finish has to give up, or one slow frame holds every caller behind it.
//
// Rejecting rather than resolving null, so a caller that wanted the answer finds out it does not
// have one instead of carrying on with a value that looks like "nothing there".
const OOPIF_COMMAND_TIMEOUT_MS = 800;

function sessionCommand(contents, method, params, sessionId) {
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${method} timed out after ${OOPIF_COMMAND_TIMEOUT_MS}ms`)),
      OOPIF_COMMAND_TIMEOUT_MS);
  });
  return Promise.race([contents.debugger.sendCommand(method, params, sessionId || undefined), deadline])
    .finally(() => clearTimeout(timer));
}

// How many hint badges each attached frame is showing.
//
// `f` runs inside whichever frame has focus and renders its badges there, so a panel whose
// hints never appear and a panel the hints simply do not cover look the same from the main
// frame — which is the only frame `snapshot` can ask. Read on the diag path only: it is a
// round trip per frame and nothing else needs it.
async function refreshOopifPickers(tab) {
  const sessions = oopifSessions(tab);
  if (!sessions.size || !ensureDebugger(tab)) return;
  const contents = tab.webContents;
  // In parallel: each frame answers on its own, and one that does not must not hold the rest.
  await Promise.all([...sessions.keys()].map(async (sessionId) => {
    try {
      const seen = await sessionCommand(contents, "Runtime.evaluate", {
        expression: "(() => { const h = document.getElementById('__tweb_picker__');"
          + " if (!h || !h.shadowRoot) return null;"
          + " return { count: h.shadowRoot.childElementCount,"
          + " labels: [...h.shadowRoot.children].map((e) => e.textContent).join(',') }; })()",
        returnByValue: true,
      }, sessionId);
      if (sessions.has(sessionId)) {
        sessions.set(sessionId, { ...sessions.get(sessionId), hints: seen?.result?.value ?? null });
      }
    } catch (error) {
      if (debugLogging) console.error(`tweb: oopif picker read failed: ${error.message}`);
    }
  }));
}

async function refreshOopifRects(tab) {
  const sessions = oopifSessions(tab);
  if (!sessions.size) return;
  const contents = tab.webContents;
  // Bounded for the same reason the picker read is: a frame mid-creation can leave a command
  // unanswered, and this runs on every pointer move.
  const send = (method, params, sessionId) => sessionCommand(contents, method, params, sessionId);

  // Where one frame's box sits, measured by the session that holds its `<iframe>`.
  //
  // Three steps because only the last one is viewport-relative: CDP names the owner by backend
  // node id, that id has to become a JS object to be called on, and `getBoundingClientRect` is
  // what the mouse router's coordinates are in. The walk up `frameElement` afterwards adds the
  // same-origin frames in between — an add-on panel sits inside a plain `<iframe>` with no src,
  // and a box measured in THAT document is off by wherever the panel is on screen.
  async function ownBox(info) {
    const owner = await send("DOM.getFrameOwner", { frameId: info.frameId }, info.parent);
    const node = await send("DOM.resolveNode", { backendNodeId: owner.backendNodeId }, info.parent);
    const measured = await send("Runtime.callFunctionOn", {
      objectId: node.object.objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        const r = this.getBoundingClientRect();
        let x = r.left, y = r.top;
        let win = this.ownerDocument.defaultView;
        while (win && win !== win.top && win.frameElement) {
          const outer = win.frameElement.getBoundingClientRect();
          x += outer.left; y += outer.top;
          win = win.parent;
        }
        return JSON.stringify({ x, y, width: r.width, height: r.height, atTop: !!win && win === win.top });
      }`,
    }, info.parent);
    const box = JSON.parse(String(measured?.result?.value || "null"));
    if (!box) throw new Error("the owner element did not measure itself");
    // Kept so a point can be checked against what the parent actually shows there (see
    // `frameOnTop`): a box only says where the frame is, not whether something covers it.
    return { ...box, ownerNode: owner.backendNodeId };
  }

  // The box is relative to whatever the walk above stopped at. If that was not the top frame it
  // stopped at a process boundary, and the frame on the far side of it is the parent session —
  // whose own rect is already in top-viewport coordinates. So the two add.
  const placed = new Map();
  const ownerNodes = new Map();
  async function place(sessionId) {
    if (placed.has(sessionId)) return placed.get(sessionId);
    const info = sessions.get(sessionId);
    if (!info) return null;
    placed.set(sessionId, null); // breaks a cycle, which a malformed tree could present
    const box = await ownBox(info);
    ownerNodes.set(sessionId, box.ownerNode);
    let rect = { x: box.x, y: box.y, width: box.width, height: box.height };
    if (!box.atTop) {
      const outer = info.parent ? await place(info.parent) : null;
      if (!outer) throw new Error("the frame holding it has no box of its own yet");
      rect = { ...rect, x: rect.x + outer.x, y: rect.y + outer.y };
    }
    placed.set(sessionId, rect);
    return rect;
  }

  for (const [sessionId, info] of sessions) {
    try {
      const rect = await place(sessionId);
      if (!rect) throw new Error("the frame could not be placed");
      // `Target.attachedToTarget` fires before the frame has navigated, so the URL recorded
      // then is usually empty — and that URL is what a hint click is matched on.
      let url = info.url;
      try {
        const seen = await send("Runtime.evaluate", {
          expression: "location.href", returnByValue: true,
        }, sessionId);
        if (seen?.result?.value) url = String(seen.result.value);
      } catch (error) { void error; }
      sessions.set(sessionId, { ...sessions.get(sessionId), url, rect, ownerNode: ownerNodes.get(sessionId) });
    } catch (error) {
      // A frame that has not finished loading has no execution context yet, which is the
      // ordinary case right after it attaches — the next refresh (every move, throttled) gets
      // it. A frame that has gone keeps its old rect rather than being dropped: a stale box is
      // likelier to be right than none.
      if (debugLogging) console.error(`tweb: oopif rect failed: ${error.message}`);
    }
  }
}

function sendPointerEvent(tab, event) {
  const contents = tab?.webContents;
  if (!contents || contents.isDestroyed()) return;
  const zoom = contents.getZoomFactor() || 1;
  const params = mouseEventParams({
    ...event,
    x: Math.round(event.x / zoom),
    y: Math.round(event.y / zoom),
  });
  // A type CDP has no equivalent for (`contextMenu`) goes the direct way rather than being
  // turned into something the protocol rejects.
  if (params && ensureDebugger(tab)) {
    // CDP's wheel has no phase field, so an event that is only a phase is nothing to it.
    if (event.phaseOnly) return;
    watchOopifSessions(tab);
    // A frame's box moves with a scroll or a resize, so it is re-read as the pointer travels —
    // but on the MOVE, not on the press. `sendPointerEvent` is synchronous (the terminal
    // delivers motion reports faster than a round trip) and cannot await the read, so a refresh
    // started at the press would still be in flight when the press is routed. Measured: the
    // first click of a session went out against a null rect and reached nobody, the second
    // landed. The move that precedes every real click is what makes the box current in time.
    //
    // Throttled: reading costs two CDP round trips per frame, and a box does not move between
    // consecutive motion reports.
    if (params.type === "mouseMoved") scheduleOopifRectRefresh(tab);
    // ONE destination per event — see `pointerTarget` for why sending to the root as well blurred
    // the frame under the pointer and broke every drag inside an embedded app.
    //
    // Events are routed one after another per tab, because routing one can take a round trip
    // (`frameOnTop`) and the page must still see them in the order they happened. A buttonless move
    // that a newer one has already overtaken is dropped rather than routed: it only says where the
    // pointer was, and checking each of a burst would let the queue fall behind the hand.
    const seq = (pointerSeq.get(tab) || 0) + 1;
    pointerSeq.set(tab, seq);
    const plainMove = params.type === "mouseMoved" && !params.buttons;
    if (plainMove) latestPlainMove.set(tab, seq);
    const step = async () => {
      if (plainMove && latestPlainMove.get(tab) !== seq) return;
      const point = { x: params.x, y: params.y };
      const captured = pointerCaptures.get(tab) || null;
      const applied = routingCapture(captured, params.type);
      let target = null;
      // An engine whose root session hit-tests across frames itself (Chrome) gets every event on
      // the root, which is what a real mouse does there. See `hitTestsFrames` in engine-capabilities.
      if (!capability(contents, "hitTestsFrames")) {
        target = pointerTarget(oopifSessions(tab), point, applied);
        // The box says the point is inside a frame, not that the frame is what shows there. A
        // popover the parent draws over the frame is inside the same box, and a click on it went
        // into the frame underneath: the claude.ai artifact page's share menu, drawn over the
        // artifact's iframe, took no click at all. A gesture already held by a frame stays there.
        if (target && !applied && !(await frameOnTop(tab, target.sessionId, point, params.type))) {
          target = null;
        }
      }
      pointerCaptures.set(tab, nextCapture(captured, params.type, target));
      dispatchPointer(tab, contents, event, params, target);
    };
    const chain = (pointerChains.get(tab) || Promise.resolve()).then(step, step);
    pointerChains.set(tab, chain.catch((error) => {
      if (debugLogging) console.error(`tweb: pointer route failed: ${error.message}`);
    }));
    return;
  }
  sendPointerEventDirect(contents, event);
}

// The per-tab state of `sendPointerEvent`'s queue.
const pointerChains = new WeakMap();
const pointerSeq = new WeakMap();
const latestPlainMove = new WeakMap();
const frameVerdicts = new WeakMap();

// A frame's own box is not enough to aim at it; whatever the parent draws on top wins. The parent
// is asked what it shows at the point, and the answer has to be the frame's `<iframe>` element.
//
// `DOM.getNodeForLocation` on the root session hit-tests like a real pointer: it honours
// `pointer-events: none`, descends into same-process child documents, and stops at the `<iframe>`
// of an out-of-process one. So the outermost out-of-process frame's owner is what it returns when
// nothing covers the frame.
//
// Bounded short, because a press waits on it: a page whose main thread is busy cannot answer, and
// the event then goes where the box says, as it did before this check existed. So does a frame
// whose owner was never read.
const FRAME_ON_TOP_TIMEOUT_MS = 150;

async function frameOnTop(tab, sessionId, point, type) {
  const sessions = oopifSessions(tab);
  const outer = outermostSession(sessions, sessionId);
  const ownerNode = sessions.get(outer)?.ownerNode;
  if (!ownerNode) return true;
  const now = Date.now();
  const reused = reusableVerdict(frameVerdicts.get(tab), sessionId, point, type, now);
  if (reused !== null) return reused;
  let timer = null;
  try {
    const hit = await Promise.race([
      tab.webContents.debugger.sendCommand("DOM.getNodeForLocation", {
        x: point.x, y: point.y, includeUserAgentShadowDOM: false, ignorePointerEventsNone: false,
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), FRAME_ON_TOP_TIMEOUT_MS);
      }),
    ]);
    const onTop = hit?.backendNodeId === ownerNode;
    frameVerdicts.set(tab, { sessionId, x: point.x, y: point.y, at: now, onTop });
    if (!onTop && debugLogging) console.error(`tweb: pointer at ${point.x},${point.y} is over the frame's box but not the frame`);
    return onTop;
  } catch (error) {
    if (debugLogging) console.error(`tweb: frame hit test failed: ${error.message}`);
    return true;
  } finally {
    clearTimeout(timer);
  }
}

function dispatchPointer(tab, contents, event, params, target) {
  if (contents.isDestroyed()) return;
  if (!target) {
    // No frame under the point and no drag held by one: the main frame, exactly as before.
    //
    // Fire and forget. A pointer event is worth no round trip — the next one is already on
    // its way, and awaiting each would serialise a drag against the terminal's input rate.
    contents.debugger.sendCommand("Input.dispatchMouseEvent", params)
      .catch((error) => {
        if (debugLogging) console.error(`tweb: cdp mouse failed: ${error.message}`);
        sendPointerEventDirect(contents, event);
      });
    return;
  }
  // The frame gets it in ITS OWN coordinates; the root session does not forward across the
  // boundary — measured: the parent saw the click with `target` = the `<iframe>`.
  contents.debugger.sendCommand(
    "Input.dispatchMouseEvent",
    { ...params, x: target.x, y: target.y },
    target.sessionId,
  ).then(() => {
    // A dispatched click does not move focus. Measured: the event reached the child frame and
    // the child still reported `activeElement: body, hasFocus: false`, so the NEXT `f` ran in
    // the top frame and found nothing of the embedded app.
    //
    // `setFocusEmulationEnabled` alone does not do it either (measured, same result): it stops
    // Chromium treating the frame as backgrounded but does not make it the focused one. The
    // frame has to take focus itself, which it can — `window.focus()` inside it is same-origin
    // to itself.
    if (params.type !== "mouseReleased") return;
    return contents.debugger.sendCommand(
      "Emulation.setFocusEmulationEnabled", { enabled: true }, target.sessionId,
    ).then(() => contents.debugger.sendCommand("Runtime.evaluate", {
      // The frame takes focus itself. `setFocusEmulationEnabled` alone was measured to leave it
      // at `hasFocus: false`; this is what makes `webContents.focusedFrame` start naming it,
      // and that is what routes the next key here.
      //
      // Only when it does not already have it. `document.hasFocus()` is true when focus is
      // anywhere inside this frame, same-origin children included — and calling `focus()` then
      // pulls it UP to this window, out of the child that held it. Measured on the Google Meet
      // whiteboard, whose canvas lives in a same-origin iframe inside the add-on's frame: every
      // release blurred that iframe, and the next stroke drew nothing until something else
      // gave the canvas focus back.
      expression: "document.hasFocus() || window.focus()",
    }, target.sessionId)).catch((error) => {
      if (debugLogging) console.error(`tweb: oopif focus failed: ${error.message}`);
    });
  }).catch((error) => {
    // The frame went away mid-gesture. Let the drag go, or every later event would be aimed
    // at a session that no longer exists.
    pointerCaptures.delete(tab);
    if (debugLogging) console.error(`tweb: oopif mouse failed: ${error.message}`);
  });
}

// The pre-CDP path, kept whole: correct for everything that is not an out-of-process frame.
function sendPointerEventDirect(contents, event) {
  const base = { type: event.type, x: event.x, y: event.y, modifiers: event.modifiers || [] };
  if (event.type === "mouseWheel") {
    contents.sendInputEvent({ ...base, ...event.wheel });
    return;
  }
  contents.sendInputEvent({
    ...base,
    button: event.button,
    clickCount: event.clickCount || 0,
    // `MouseEvent.buttons` on the page comes from the modifiers, not from `button`.
    modifiers: event.held && event.button
      ? withButtonDown(base.modifiers, event.button)
      : base.modifiers,
  });
}

function isDownloadableUrl(value) {
  try {
    return ["http:", "https:", "file:", "data:", "blob:"].includes(new URL(String(value)).protocol);
  } catch (_) {
    return false;
  }
}

function downloadUrl(contents, value) {
  if (!isDownloadableUrl(value)) return;
  try {
    contents.downloadURL(value);
  } catch (error) {
    if (debugLogging) console.error(`tweb: download failed: ${error.message}`);
  }
}

const pendingDownloadPaths = new Set();

function availableDownloadPath(filename) {
  const directory = app.getPath("downloads");
  mkdirSync(directory, { recursive: true });
  const safeName = path.basename(filename || "download") || "download";
  const extension = path.extname(safeName);
  const stem = safeName.slice(0, safeName.length - extension.length) || "download";
  for (let suffix = 0; ; suffix += 1) {
    const candidate = path.join(directory, suffix === 0 ? safeName : `${stem} (${suffix})${extension}`);
    if (!existsSync(candidate) && !pendingDownloadPaths.has(candidate)) return candidate;
  }
}

// Transfers this pane knows about, newest last. The bytes were always written; what was
// missing is that nobody was told, so a click produced a file the user could not find.
//
// Bounded because a badge only ever shows one of these and the list on disk is the record
// that lasts. A pane left open for a week must not accumulate every transfer in memory.
const transfers = [];
const MAX_LIVE_TRANSFERS = 40;
let nextTransferId = 1;
let transferBadgeTimer = null;

function downloadsPath() {
  return path.join(app.getPath("userData"), "downloads.jsonl");
}

/// Append one finished transfer to the on-disk record the downloads page reads.
function recordTransfer(transfer) {
  const record = downloadRecord(transfer);
  if (!record) return;
  try {
    mkdirSync(path.dirname(downloadsPath()), { recursive: true });
    appendFileSync(downloadsPath(), `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    if (debugLogging) console.error(`tweb: download record failed: ${error.message}`);
  }
}

function readDownloadEntries() {
  try {
    return parseDownloadLines(readFileSync(downloadsPath(), "utf8").split("\n"));
  } catch (error) {
    if (error.code !== "ENOENT" && debugLogging) {
      console.error(`tweb: download list read failed: ${error.message}`);
    }
    return [];
  }
}

function downloadsPageModel(query = "") {
  const model = downloadRows(readDownloadEntries(), { query: String(query || "") });
  return { ...model, query: String(query || "") };
}

/**
 * Push the current transfer badge to the page, and schedule the push that retires it.
 *
 * The badge for a finished transfer expires on a timer rather than on the next event,
 * because the next event may never come: a single download that completes is the common
 * case, and without the timer its badge would sit over the page until something else
 * happened to redraw it.
 */
function sendTransferState(tab = currentWindows().win) {
  if (transferBadgeTimer) {
    clearTimeout(transferBadgeTimer);
    transferBadgeTimer = null;
  }
  const summary = transferSummary(transfers, Date.now());
  sendToMainTabFrame(tab, "tweb-transfer", summary);
  if (summary && summary.state !== "progressing") {
    transferBadgeTimer = setTimeout(() => {
      transferBadgeTimer = null;
      sendToMainTabFrame(currentWindows().win, "tweb-transfer", transferSummary(transfers, Date.now()));
    }, SETTLED_HOLD_MS + 100);
  }
}

function trackTransfer(fields) {
  const transfer = {
    id: nextTransferId,
    paused: false,
    stalled: false,
    received: 0,
    total: 0,
    startedAt: Date.now(),
    endedAt: 0,
    origin: "download",
    ...fields,
  };
  nextTransferId += 1;
  transfers.push(transfer);
  if (transfers.length > MAX_LIVE_TRANSFERS) transfers.shift();
  return transfer;
}

/// A transfer reached a terminal state: tell the page, write the record, log the path.
function settleTransfer(transfer, state) {
  transfer.state = state;
  transfer.endedAt = Date.now();
  transfer.cancel = null;
  recordTransfer(transfer);
  sendTransferState();
  // Kept un-gated for the same reason the engine log is: a user who did not launch the
  // pane with debug flags still needs the path recoverable after the badge is gone.
  console.error(`tweb: download ${state} ${transfer.path}`);
}

/**
 * Stop an in-flight transfer.
 *
 * Chrome leaves the partial file behind as a `.crdownload`; Electron's `cancel()` removes
 * the partial itself, and TWeb does not fight it. Half a file under the name of a whole
 * one is worse than no file, and the row in the list says the transfer was cancelled so
 * the absence is explained rather than mysterious.
 */
function cancelTransfer(id) {
  const target = Number.isInteger(id)
    ? transfers.find((entry) => entry.id === id)
    : transfers.findLast((entry) => entry.state === "progressing");
  if (!target || target.state !== "progressing" || !target.cancel) return;
  try {
    target.cancel();
  } catch (error) {
    if (debugLogging) console.error(`tweb: transfer cancel failed: ${error.message}`);
  }
}

// The extensions the user has put in the extensions directory, loaded into the session the
// pane's windows will use.
//
// `session.defaultSession` deliberately, not a partition: `browserWindowOptions()` names no
// partition, so every tab in this engine already runs in the default session, and loading an
// extension anywhere else would arm rules for a session no page uses.
//
let extensionResults = [];
let extensionsDirectory = null;

// What is NOT here is any attempt to install, download or update anything. The directory is
// the interface — see `extension-policy.cjs` for which manifests are accepted and why an
// unsupported one is refused with a reason rather than loaded and left inert.
async function setUpExtensions() {
  // Always prepare Electron's session: even a pane that started on Chrome or WebKit can move a
  // tab to Electron later. Chrome keeps its own managed extensions; WebKit runs none.
  const dir = extensionsDir(process.env, app.getPath("userData"));
  extensionsDirectory = dir;
  watchServiceWorkers(session.defaultSession, {
    log: (message) => console.error(`tweb: ${message}`),
  });
  try {
    const results = await loadExtensions(session.defaultSession, dir, {
      log: (message) => console.error(`tweb: ${message}`),
      // Source extensions are treated as read-only. Compatibility files belong to TWeb, not
      // to the downloaded archive, and therefore live beside the rest of TWeb's managed
      // profile state rather than under the source directory.
      runtimeRoot: path.join(app.getPath("userData"), "extension-runtime"),
    });
    // Kept rather than counted. Everything `tweb extensions` reports is already in here —
    // the refusal reason, the worker's fate, the ruleset count — and reducing it to two
    // numbers is what made the state unaskable.
    extensionResults = results;
    if (results.length > 0) {
      const loaded = results.filter((result) => result.loaded).length;
      console.error(`tweb: extensions ${loaded} loaded, ${results.length - loaded} refused`);
    }
  } catch (error) {
    // A broken extensions directory must not stop the browser from starting. The user came
    // here to read a page.
    console.error(`tweb: extension setup failed: ${error.message}`);
  }
}

// === Site permissions (site-permissions.cjs) ===========================================
//
// Electron granted every request — microphone, camera, notifications, clipboard reads — to every
// page until a handler said otherwise. Now each is allowed, denied or asked over the page, and a
// site-wide answer is remembered. Electron tabs only; a Chrome tab is told through CDP
// (`applyChromeSitePermissions`), since headless Chrome surfaces no request to answer.
let sitePermissionStore = null;
function sitePermissions() {
  if (!sitePermissionStore) {
    sitePermissionStore = sitePermissionRules.createStore(path.join(app.getPath("userData"), "site-permissions.json"));
  }
  return sitePermissionStore;
}

// One prompt per tab at a time; the rest wait their turn. A request whose tab goes away, or whose
// page navigates, is refused rather than left holding a device call open forever.
const permissionPrompts = new Map();
let permissionPromptSerial = 0;

function configureSitePermissions() {
  const pageSession = session.defaultSession;
  pageSession.setPermissionRequestHandler((contents, permission, callback, details = {}) => {
    const kinds = sitePermissionRules.requestKinds(permission, details);
    const origin = sitePermissionRules.originOf(details.requestingUrl || contents?.getURL?.());
    const decision = sitePermissionRules.decide(kinds, sitePermissions().get(origin));
    if (decision !== "ask") {
      callback(decision === "allow");
      return;
    }
    const tab = contents ? tabForContents(contents) : null;
    if (!tab || !origin || !mainFrameTakesShortcuts(tab)) {
      if (debugLogging) console.error(`tweb: permission ${kinds.join(",")} for ${origin} refused: no prompt surface`);
      callback(false);
      return;
    }
    queuePermissionPrompt(tab, { origin, kinds, callback });
  });
  pageSession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details = {}) => {
    const kinds = sitePermissionRules.requestKinds(permission, details);
    const origin = sitePermissionRules.originOf(requestingOrigin) || sitePermissionRules.originOf(details.requestingUrl);
    return sitePermissionRules.check(kinds, sitePermissions().get(origin));
  });
}

function queuePermissionPrompt(tab, request) {
  const queue = permissionPrompts.get(tab) || [];
  request.id = ++permissionPromptSerial;
  queue.push(request);
  permissionPrompts.set(tab, queue);
  if (queue.length === 1) showPermissionPrompt(tab);
}

function showPermissionPrompt(tab) {
  const request = permissionPrompts.get(tab)?.[0];
  if (!request || tab.isDestroyed()) return;
  sendToMainTabFrame(tab, "tweb-permission-prompt", {
    id: request.id,
    origin: request.origin,
    what: sitePermissionRules.describe(request.kinds),
  });
}

function answerPermissionPrompt(tab, id, answer) {
  const queue = permissionPrompts.get(tab);
  const index = queue ? queue.findIndex((request) => request.id === id) : -1;
  if (index < 0) return;
  const [request] = queue.splice(index, 1);
  const allowed = answer === "once" || answer === "always";
  if (answer === "always" || answer === "never") sitePermissions().set(request.origin, request.kinds, allowed);
  request.callback(allowed);
  if (debugLogging) console.error(`tweb: permission ${request.kinds.join(",")} for ${request.origin}: ${answer}`);
  if (queue.length) {
    showPermissionPrompt(tab);
  } else {
    permissionPrompts.delete(tab);
    sendToMainTabFrame(tab, "tweb-permission-prompt", null);
  }
}

function refusePermissionPrompts(tab) {
  const queue = permissionPrompts.get(tab);
  if (!queue) return;
  permissionPrompts.delete(tab);
  for (const request of queue) request.callback(false);
  sendToMainTabFrame(tab, "tweb-permission-prompt", null);
}

// Headless Chrome refuses every request itself, so a Chrome tab gets what the user granted before
// the page asks: on each navigation, its origin's remembered decisions go to `Browser.setPermission`.
function applyChromeSitePermissions(tab, url) {
  if (tab.isDestroyed() || !capability(tab.webContents, "grantsPermissionsAhead")) return;
  const origin = sitePermissionRules.originOf(url);
  if (!origin || origin === "file://") return;
  const contents = tab.webContents;
  for (const [kind, allowed] of Object.entries(sitePermissions().get(origin))) {
    const descriptor = sitePermissionRules.CDP_DESCRIPTORS[kind];
    if (!descriptor || typeof contents.connection?.send !== "function") continue;
    void contents.connection.send("Browser.setPermission", {
      permission: descriptor,
      setting: allowed ? "granted" : "denied",
      origin,
    }).catch((error) => {
      if (debugLogging) console.error(`tweb: chrome permission ${descriptor.name} for ${origin} failed: ${error.message}`);
    });
  }
}

// === Clearing browsing data ===========================================================
//
// `:clear-site` drops the current site's cookies and storage — the usual need, a dev server stuck on
// a stale session. `:clear-cache` drops every site's cache and keeps every sign-in. `:clear-data all`
// drops everything, every sign-in included, so it takes the word `all` and never runs bare.
// Each engine keeps its own profile, so each clears the tab's engine: an Electron tab clears
// Electron's session, a Chrome tab Chrome's (through CDP). WebKit has no API for it here.
const CLEAR_SCOPES = { site: "site", cache: "cache", all: "all" };

async function clearBrowsingData(tab, scope) {
  const engine = tabEngine(tab);
  const url = tab.webContents.getURL();
  const origin = sitePermissionRules.originOf(url);
  if (scope === "site" && (!origin || origin === "file://")) return "this page has no site to clear";
  if (engine === "webkit") return "the WebKit engine cannot clear its data from tweb yet";
  if (engine === "chrome") {
    const page = tab.webContents.session;
    // Through the page's own session: sent on the browser connection the call answered `{}` and
    // cleared nothing (measured: a cookie and a localStorage key both survived it).
    if (scope === "site") {
      await page.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" });
    } else {
      await page.send("Network.clearBrowserCache");
      if (scope === "all") {
        await page.send("Network.clearBrowserCookies");
        // CDP has no "every origin"; `*` is refused. Every site in the history or an open tab is
        // the set a user could have stored anything in.
        const origins = new Set([
          ...readGlobalHistory().map((entry) => sitePermissionRules.originOf(entry.url)),
          ...currentWindows().tabs.map((candidate) => !candidate.isDestroyed() && sitePermissionRules.originOf(candidate.webContents.getURL())),
        ].filter((candidate) => candidate && candidate !== "file://"));
        for (const each of origins) {
          await page.send("Storage.clearDataForOrigin", { origin: each, storageTypes: "all" }).catch(() => {});
        }
      }
    }
  } else {
    const pageSession = session.defaultSession;
    if (scope === "site") {
      await pageSession.clearStorageData({ origin });
    } else {
      await pageSession.clearCache();
      await pageSession.clearCodeCaches({});
      if (scope === "all") {
        await pageSession.clearStorageData();
        await pageSession.clearAuthCache();
        await pageSession.cookies.flushStore();
      }
    }
  }
  if (scope === "site") return `cleared cookies and storage for ${origin} — reload to start fresh`;
  if (scope === "cache") return `cleared the ${engine} engine's cache; sign-ins kept`;
  return `cleared everything in the ${engine} engine: cookies, storage and cache`;
}

function handleClearDataCommand(tab, value) {
  const say = bindPane(() => tabPanes.get(tab), (text) => sendToMainTabFrame(tab, "tweb-flash", text));
  const scope = CLEAR_SCOPES[String(value?.scope || "").trim().toLowerCase()];
  if (!scope) {
    say("clear-data takes `all`: it signs you out of every site. :clear-site and :clear-cache are narrower");
    return;
  }
  clearBrowsingData(tab, scope).then(say, (error) => say(`clearing failed: ${error.message}`));
}

// `:permit mic`, `:forbid camera`, `:permissions` (and `:permissions reset`) for the current page.
const PERMISSION_KEYS = { y: "once", a: "always", n: "deny", N: "never", Escape: "deny" };
function routePermissionKey(tab, key, modifiers, pressed) {
  const request = tab && !tab.isDestroyed() ? permissionPrompts.get(tab)?.[0] : null;
  if (!request || modifiers.some((modifier) => modifier !== "shift")) return false;
  const answer = PERMISSION_KEYS[key];
  if (!answer) return false;
  if (pressed) answerPermissionPrompt(tab, request.id, answer);
  return true;
}

function handleSitePermissionCommand(tab, value) {
  const say = (text) => sendToMainTabFrame(tab, "tweb-flash", text);
  const url = tab.webContents.getURL();
  const origin = sitePermissionRules.originOf(url);
  if (!origin) {
    say("this page has no site to remember permissions for");
    return;
  }
  const op = value?.op;
  if (op === "list") {
    if (String(value.argument || "").trim() === "reset") {
      say(sitePermissions().forget(origin) ? `forgot permissions for ${origin}` : `nothing remembered for ${origin}`);
      return;
    }
    const entries = Object.entries(sitePermissions().get(origin));
    say(entries.length
      ? `${origin}: ${entries.map(([kind, allowed]) => `${sitePermissionRules.LABELS[kind] || kind} ${allowed ? "allowed" : "blocked"}`).join(", ")}`
      : `${origin}: nothing remembered — devices and notifications are asked`);
    return;
  }
  const kind = sitePermissionRules.parseKind(value?.argument);
  if (!kind) {
    say("permit what? camera, mic, notifications, clipboard or midi");
    return;
  }
  const allowed = op === "permit";
  sitePermissions().set(origin, [kind], allowed);
  applyChromeSitePermissions(tab, url);
  say(`${sitePermissionRules.LABELS[kind]} ${allowed ? "allowed" : "blocked"} for ${origin}${capability(tab.webContents, "grantsPermissionsAhead") ? " — reload to use it" : ""}`);
}

function configureDownloads() {
  session.defaultSession.on("will-download", (_event, item) => {
    const destination = availableDownloadPath(item.getFilename());
    pendingDownloadPaths.add(destination);
    item.setSavePath(destination);
    const transfer = trackTransfer({
      filename: path.basename(destination),
      path: destination,
      url: item.getURL(),
      state: "progressing",
      total: item.getTotalBytes(),
      cancel: () => item.cancel(),
    });
    sendTransferState();
    item.on("updated", (_updatedEvent, state) => {
      transfer.received = item.getReceivedBytes();
      transfer.total = item.getTotalBytes();
      // `updated` reports "interrupted" for a transfer Chromium has not given up on, and
      // isPaused() is separately true only when something asked it to pause. Reporting a
      // broken connection as "paused" tells the user they did something they did not do.
      transfer.paused = item.isPaused();
      transfer.stalled = state === "interrupted" && !item.isPaused();
      sendTransferState();
    });
    item.once("done", (_doneEvent, state) => {
      pendingDownloadPaths.delete(destination);
      transfer.received = item.getReceivedBytes();
      settleTransfer(transfer, state);
    });
  });
}

// --- file chooser ---
//
// Chromium services `<input type=file>` by opening the platform's chooser. This window is
// offscreen and `show: false`, so nothing opens: measured, the click lands on the element,
// the DOM click event fires, and then absolutely nothing happens — no window, no error,
// no file. The control looks present and does nothing, which is the worst shape a gap can
// take, because the user only finds out mid-task with a composed message in front of them.
//
// So the request is intercepted before Chromium tries, and answered by a path prompt in
// the pane. The interception is CDP's `Page.setInterceptFileChooserDialog`, and the answer
// goes back through `DOM.setFileInputFiles` — there is no supported non-CDP way to put a
// file on an input, and `value` cannot be assigned for security reasons that are
// Chromium's and correct.
//
// WHAT THIS DOES NOT REPLACE: dragging a file from Finder onto the page. That does not
// exist in a terminal and cannot be made to.
const fileChooserByTab = new WeakMap();

// One debugger per webContents, shared by every feature that needs CDP.
//
// `debugger.attach` throws if it is already attached, and two features asking independently is
// exactly the case — so attaching is a single function that answers "is it mine to use".
function ensureDebugger(tab) {
  const contents = tab.webContents;
  if (contents.debugger.isAttached()) return true;
  try {
    contents.debugger.attach("1.3");
    return true;
  } catch (error) {
    // Something else owns it (devtools, an extension host). Every caller has a fallback.
    if (debugLogging) console.error(`tweb: debugger attach failed: ${error.message}`);
    return false;
  }
}

// Tabs whose chooser interception is already wired. Not `debugger.isAttached()`, which used to
// serve as this flag: the mouse router attaches the same debugger now, so "attached" no longer
// implies "the chooser listeners are registered".
const chooserWiredTabs = new WeakSet();

function attachChooserDebugger(tab) {
  const contents = tab.webContents;
  if (chooserWiredTabs.has(tab)) return true;
  // The WebKit engine has no CDP; its host reports the open panel itself and is answered by
  // `setFileChooserFiles` (see webkit/web-contents.cjs).
  if (typeof contents.setFileChooserFiles === "function") {
    chooserWiredTabs.add(tab);
    contents.on("tweb-file-chooser", bindPane(() => tabPanes.get(tab), (_event, params) => openFileChooser(tab, params)));
    return true;
  }
  if (!ensureDebugger(tab)) return false;
  chooserWiredTabs.add(tab);
  // Bound like configureTab's handlers and for the same reason: the chooser prompt is drawn into
  // the pane, so it has to be drawn into THIS tab's pane.
  contents.debugger.on("message", bindPane(() => tabPanes.get(tab), (_event, method, params) => {
    if (method !== "Page.fileChooserOpened") return;
    openFileChooser(tab, params);
  }));
  contents.debugger.on("detach", () => {
    fileChooserByTab.delete(tab);
    chooserWiredTabs.delete(tab);
  });
  void contents.debugger.sendCommand("Page.enable")
    .then(() => contents.debugger.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true }))
    .catch((error) => {
      if (debugLogging) console.error(`tweb: chooser interception failed: ${error.message}`);
    });
  return true;
}

function openFileChooser(tab, params) {
  const pending = {
    backendNodeId: params?.backendNodeId,
    frameId: params?.frameId,
    multiple: params?.mode === "selectMultiple",
    accept: "",
  };
  fileChooserByTab.set(tab, pending);
  // The `accept` attribute is on the element, and CDP's event does not carry it. Reading
  // it back from the page keeps the prompt able to offer the right files.
  void tab.webContents.executeJavaScript(`(() => {
    const active = document.activeElement;
    const input = active && active.tagName === "INPUT" && active.type === "file" ? active : null;
    return input ? input.accept || "" : "";
  })()`, false).then((accept) => {
    pending.accept = String(accept || "");
    sendToMainTabFrame(tab, "tweb-file-chooser", {
      multiple: pending.multiple,
      accept: pending.accept,
      // Starting where the user's shell is beats starting at / — they are far likelier to
      // want something near their working directory than at the filesystem root.
      start: `${process.cwd()}/`,
    });
  }).catch(() => {
    sendToMainTabFrame(tab, "tweb-file-chooser", { multiple: pending.multiple, accept: "", start: `${process.cwd()}/` });
  });
}

/// What the prompt shows as it is typed: the entries under the path, and the Tab completion.
function fileChooserCompletion(value, accept) {
  const home = app.getPath("home");
  const { directory, prefix } = completionScope(value, home);
  let listed = [];
  try {
    listed = readdirSync(expandHome(directory, home), { withFileTypes: true })
      .map((item) => ({ name: item.name, directory: item.isDirectory() }));
  } catch (error) {
    // A path that does not exist yet is the normal state of a half-typed one, so an empty
    // list is the answer rather than an error the user has to dismiss.
    void error;
  }
  const model = completionEntries(listed, { prefix, accept });
  return {
    ...model,
    directory,
    completed: completedInput(value, model.entries, home),
  };
}

/**
 * Hand the chosen paths to the page, or cancel the request.
 *
 * A cancelled chooser must still be answered: `setFileInputFiles` with an empty list is
 * what tells Chromium the dialog closed. Leaving it unanswered would leave the page
 * believing a chooser is still open, which is the state this whole path exists to avoid.
 *
 * A path that does not exist is NOT a cancel, and this is the failure mode a path prompt
 * has that Chrome's picker cannot: one mistyped character. Answering it as a cancel closes
 * the prompt and does nothing, which is exactly the "looked like it worked" shape this
 * whole change set exists to remove. So the request stays open and the prompt is reopened
 * carrying the typed text and the reason.
 */
function resolveFileChooser(tab, value) {
  const pending = fileChooserByTab.get(tab);
  if (!pending) return;
  const home = app.getPath("home");
  const typed = (Array.isArray(value?.paths) ? value.paths : []).map(String).filter(Boolean);
  const missing = typed.filter((entry) => !existsSync(expandHome(entry, home)));
  if (typed.length > 0 && missing.length > 0) {
    sendToMainTabFrame(tab, "tweb-file-chooser", {
      multiple: pending.multiple,
      accept: pending.accept,
      start: typed[0],
      error: missing.length === 1
        ? `No such file: ${missing[0]}`
        : `No such files: ${missing.join(", ")}`,
    });
    return;
  }
  fileChooserByTab.delete(tab);
  const { paths } = chosenPaths(typed.map((entry) => expandHome(entry, home)), { multiple: pending.multiple });
  if (typeof tab.webContents.setFileChooserFiles === "function") {
    tab.webContents.setFileChooserFiles(paths);
    if (debugLogging) console.error(`tweb: file chooser ${paths.length ? paths.join(", ") : "cancelled"}`);
    return;
  }
  void tab.webContents.debugger.sendCommand("DOM.setFileInputFiles", {
    files: paths,
    backendNodeId: pending.backendNodeId,
  }).catch((error) => {
    if (debugLogging) console.error(`tweb: file chooser delivery failed: ${error.message}`);
  });
  if (debugLogging) console.error(`tweb: file chooser ${paths.length ? paths.join(", ") : "cancelled"}`);
}


/**
 * Shim `window.print` in a frame the preload never reached.
 *
 * This is the SECOND net, not the first. The primary cover for a preload-less child is the
 * accessor patch inside `printShimScript`, which shims the child synchronously on the
 * access that precedes the call — necessary because a page can create an iframe and print
 * it in one tick, which this hook cannot win: measured, `frame-created` arrives after the
 * renderer has already wedged. What this catches is the slower shapes, where a frame is
 * created in one turn and printed in a later one, and any frame reached without going
 * through a patched accessor.
 *
 * The frame has no IPC of its own, but an `about:blank`/`srcdoc` child is same-origin with
 * its parent, so it can raise the event on an ancestor that DOES have a preload listening.
 * A cross-origin frame cannot reach an ancestor, and it also gets its own preload
 * (`nodeIntegrationInSubFrames`), so it is already covered there.
 */
function shimFramePrint(frame) {
  if (!frame || frame.isDestroyed() || frame.detached) return;
  const notify = `
    try {
      (window.top || window.parent).dispatchEvent(new CustomEvent("tweb-print-request"));
    } catch (error) {
      // A frame that can reach no listening ancestor cannot report the request. Swallowing
      // it loses a print; letting it through would lose the renderer.
    }`;
  frame.executeJavaScript(printShimScript(notify), false).catch((error) => {
    // A frame that navigated or died between creation and this call needs no shim.
    void error;
  });
}

/**
 * What Ctrl-P and a page's own `window.print()` do instead of opening a print dialog.
 *
 * Chrome fuses two different jobs into one dialog: save-as-PDF, which is the common case,
 * and putting ink on paper. A tmux pane can draw neither the preview nor the macOS print
 * sheet, and Chromium's own attempt to open that sheet from an offscreen window never
 * returns — it wedges the renderer's main thread permanently, measured. So printing does
 * the half a terminal can do honestly: it writes the PDF next to the user's downloads and
 * says where it went. The badge names it as a PDF rather than claiming the page printed,
 * because silently swallowing a request for paper would be its own surprise.
 *
 * `paper` adds the second tier on top of that, never instead of it: the PDF is written and
 * reported exactly as before, and only then handed to `lpr`. Ctrl-P and `window.print()`
 * keep their existing meaning.
 */
async function printPageToPdf(tab = currentWindows().win, { paper = false } = {}) {
  if (!tab || tab.isDestroyed()) return;
  const contents = tab.webContents;
  const destination = availableDownloadPath(printFilename(contents.getTitle(), contents.getURL()));
  pendingDownloadPaths.add(destination);
  const transfer = trackTransfer({
    filename: path.basename(destination),
    path: destination,
    url: contents.getURL(),
    state: "progressing",
    origin: "print",
  });
  sendTransferState();
  try {
    const pdf = await contents.printToPDF({});
    writeFileSync(destination, pdf, { mode: 0o600 });
    transfer.received = pdf.length;
    transfer.total = pdf.length;
    pendingDownloadPaths.delete(destination);
    settleTransfer(transfer, "completed");
    if (paper) sendToPrintQueue(destination, transfer);
  } catch (error) {
    pendingDownloadPaths.delete(destination);
    settleTransfer(transfer, "interrupted");
    if (debugLogging) console.error(`tweb: print failed: ${error.message}`);
  }
}

/**
 * Classify what `lpr` did, so the user is told the truth about a job they cannot see.
 *
 * A terminal browser has no print dialog and no queue window, so the exit status is the
 * ONLY evidence the user will ever get that paper is coming. The one case that has to stay
 * distinct is "no printer configured": reporting it as a generic failure would leave
 * someone re-pressing the key at a machine that has no printer at all. `lpr` is silent on
 * success, so no news is the good news.
 *
 * The patterns are the strings macOS CUPS actually emits, captured by running the failures
 * rather than guessed from the man page — an earlier version of this matched "no default
 * destination", which real `lpr` never says. Measured on macOS 15:
 *   PRINTER names a missing queue -> "Error - PRINTER environment variable names default
 *                                     destination that does not exist."
 *   lpoptions names a missing one -> "Error - ~/.cups/lpoptions file names default
 *                                     destination that does not exist."
 *   `-P` an unknown queue         -> bare "No such file or directory", which is
 *                                     indistinguishable from a missing FILE and so is
 *                                     deliberately NOT special-cased.
 */
function printQueueOutcome(error, stderr = "") {
  if (!error) return { ok: true, message: "queued for the printer" };
  const text = String(stderr || error.message || "").trim();
  if (error.code === "ENOENT") {
    return { ok: false, message: "lpr not found — no print system on this machine" };
  }
  if (/destination that does not exist|no default destination|unknown destination|is not accepting/i.test(text)) {
    return { ok: false, message: "no printer configured · PDF in ~/Downloads" };
  }
  // Everything else, including the bare "No such file or directory" an unknown `-P` queue
  // produces, surfaces verbatim. A wrong specific diagnosis is worse than an honest quote.
  const first = text.split("\n")[0].replace(/^lpr:\s*(Error - )?/i, "").trim();
  return { ok: false, message: `lpr: ${first || "unknown error"} · PDF saved` };
}

/**
 * Hand the PDF that was just written to the print queue.
 *
 * The second tier of printing: save-as-PDF is the common case and stays exactly as it was,
 * and this is opt-in on top of it (`gp`), never a remap of Ctrl-P — silently turning a
 * save into a paper job would surprise someone who wanted the file.
 *
 * Deliberately not awaited. This whole feature exists because Chromium's own print path
 * wedges the renderer permanently when it tries to open a dialog from an offscreen window;
 * blocking the engine on a child process that talks to a possibly-absent printer would
 * reintroduce the failure shape the interception was built to remove. The PDF is already
 * on disk and already reported before this runs, so a queue that never answers costs the
 * user nothing they had. The 15-second child-process timeout turns that last shape into an
 * ordinary failed badge rather than an invisible paper job that waits forever.
 */
function sendToPrintQueue(destination, transfer) {
  execFile("lpr", [destination], { timeout: 15_000 }, (error, _stdout, stderr) => {
    const outcome = printQueueOutcome(error, stderr);
    // The PDF's completed badge scheduled its own expiry before lpr started. It must not
    // erase this newer result halfway through its six-second hold.
    if (transferBadgeTimer) {
      clearTimeout(transferBadgeTimer);
      transferBadgeTimer = null;
    }
    // Un-gated for the same reason settleTransfer's line is: the user pressed a key asking
    // for paper and has no other surface on which to learn what happened to it.
    console.error(`tweb: print to paper ${outcome.ok ? "queued" : "failed"} ${destination}: ${outcome.message}`);
    sendToMainTabFrame(currentWindows().win, "tweb-print-paper", {
      ok: outcome.ok,
      message: outcome.message,
      filename: transfer ? transfer.filename : path.basename(destination),
    });
  });
}

// Hands a URL to the desktop's default browser: a page that needs a browser tweb is not (a
// passkey, an extension, a video call), or one to keep after the pane closes. On a remote
// terminal the engine runs on another machine than the viewer, so the browser it would open is
// not the one in front of them; that is said instead of opened.
function openExternalUrl(tab, url) {
  const say = (text) => { if (!tab.isDestroyed()) sendToMainTabFrame(tab, "tweb-flash", text); };
  if (!externalOpenable(url)) {
    say("only http, https and mailto links open in the default browser");
    return;
  }
  if (remoteTerminal) {
    clipboard.writeText(url);
    say("this browser runs on another machine — the URL is copied instead");
    return;
  }
  shell.openExternal(url, { activate: true })
    .then(() => say("opened in the default browser"))
    .catch((error) => say(`default browser: ${error?.message || error}`));
}

function runBrowserContextMenuCommand(tab, action) {
  const state = contextMenuStateByTab.get(tab);
  contextMenuStateByTab.delete(tab);
  if (!state || tab !== currentWindows().win || tab.isDestroyed()) return;
  if (!state.actions.has(action)) return;
  const { params } = state;
  const contents = tab.webContents;
  switch (action) {
    case "undo": contents.undo(); break;
    case "redo": contents.redo(); break;
    case "cut": contents.cut(); break;
    case "copy": contents.copy(); break;
    case "paste": contents.paste(); break;
    case "paste-plain": contents.pasteAndMatchStyle(); break;
    case "select-all": contents.selectAll(); break;
    case "search-selection":
      openTabRouted(tab, searchUrl(params.selectionText, settings.get("search.engine")), true);
      break;
    case "open-link": openTabRouted(tab, params.linkURL, true); break;
    case "open-link-here": if (!followPin(tab, params.linkURL, "link")) void contents.loadURL(params.linkURL); break;
    case "save-link": downloadUrl(contents, params.linkURL); break;
    case "copy-link": clipboard.writeText(params.linkURL); break;
    case "copy-link-text": clipboard.writeText(String(params.linkText || "").trim()); break;
    case "copy-link-markdown": clipboard.writeText(markdownLink(params.linkText || params.linkURL, params.linkURL)); break;
    case "open-link-external": openExternalUrl(tab, params.linkURL); break;
    case "copy-page-url": clipboard.writeText(contents.getURL()); break;
    case "open-page-external": openExternalUrl(tab, contents.getURL()); break;
    case "open-image":
    case "open-media": openTabRouted(tab, params.srcURL, true); break;
    case "save-image":
    case "save-media": downloadUrl(contents, params.srcURL); break;
    case "copy-image":
      contents.copyImageAt(Math.round(params.x), Math.round(params.y));
      // copyImageAt is Chromium's native behavior, but some offscreen paths do not
      // update the pasteboard. Capture the rendered element as the same fallback
      // used by visual mode when the target belongs to the main document.
      sendToMainTabFrame(tab, "tweb-context-copy-image", { x: params.x, y: params.y });
      break;
    case "copy-image-url":
    case "copy-media-url": clipboard.writeText(params.srcURL); break;
    case "back":
      if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
      break;
    case "forward":
      if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
      break;
    case "reload": contents.reload(); break;
    case "toggle-float": toggleFloat(); break;
    case "inspect":
      sendToMainTabFrame(tab, "tweb-context-inspect", { x: params.x, y: params.y });
      break;
  }
}

function showBrowserContextMenu(tab, inputParams) {
  if (tab !== currentWindows().win || tab.isDestroyed()) return;
  const contents = tab.webContents;
  const params = {
    x: 0,
    y: 0,
    isEditable: false,
    selectionText: "",
    linkURL: "",
    srcURL: "",
    mediaType: "none",
    editFlags: {},
    ...inputParams,
  };
  const items = buildBrowserContextMenu(params, {
    canGoBack: contents.navigationHistory.canGoBack(),
    canGoForward: contents.navigationHistory.canGoForward(),
    pageURL: contents.getURL(),
  });
  contextMenuStateByTab.set(tab, {
    params,
    actions: new Set(items.filter((item) => item.enabled).map((item) => item.action)),
  });
  sendToMainTabFrame(tab, "tweb-context-menu", { x: params.x, y: params.y, items });
  if (debugLogging) console.error("tweb: context menu shown");
}

// Windows that have already had the setter-only invariants applied. A WeakSet so a closed
// window is not kept alive by the bookkeeping that hides it.
const hiddenWindowLatched = new WeakSet();

function keepWindowHidden(tab) {
  if (!tab || tab.isDestroyed()) return;
  // A floating tab's viewer is a real desktop window the user is looking at, and the
  // watchdog would move it offscreen a tick after it opened. The tab's OWN window still
  // gets hidden even while floating — it is the offscreen source of the relayed frames,
  // and showing it is what stops it painting.
  if (isDisplayWindow(tab)) return;
  const bounds = tab.getBounds();
  if (bounds.x !== -10_000 || bounds.y !== -10_000) {
    tab.setBounds({ ...bounds, x: -10_000, y: -10_000 });
  }
  if (tab.getOpacity() !== 0) tab.setOpacity(0);
  if (tab.isFocusable()) tab.setFocusable(false);
  // Every other line here reads before it writes, but these two have no getter — so the
  // watchdog was issuing them for every window, twenty times a second, forever. They are
  // set once at creation and nothing else changes them, so a latch is enough.
  if (!hiddenWindowLatched.has(tab)) {
    hiddenWindowLatched.add(tab);
    tab.setSkipTaskbar(true);
    tab.setIgnoreMouseEvents(true);
  }
  if (tab.isFocused()) tab.blur();
  if (tab.isVisible()) tab.hide();
}

function enforceHiddenWindows() {
  // Hiding is genuinely process-wide — a window belongs to no pane as far as the OS is concerned.
  for (const window of BrowserWindow.getAllWindows()) keepWindowHidden(window);
  // Surfaces are reconciled on the same tick. A transition calls `updatePaintingState`
  // directly, but a pane that is *born* hidden has no transition to react to — measured:
  // an engine started in an unviewed tmux window reported terminalVisible=false and sent
  // zero frames, yet held a full-size surface indefinitely, which is the DESIGN.md 6.5
  // gate failing at the one moment it most obviously should not. The reconciler reads
  // each window's size before writing it, so a tick that has nothing to do costs nothing.
  //
  // Per pane, because that is what the reconciler decides: this pane's visibility against this
  // pane's tabs at this pane's frame rate. Run once for the first pane it would have collapsed
  // every other pane's surfaces against a visibility that was not theirs.
  forEachPane(() => updatePaintingState());
}

function configureTab(tab, initialZoomFactor = paneZoomFactor()) {
  // Every handler registered below runs as work belonging to this tab's pane.
  //
  // Registration cannot capture the pane: verified under Electron 43 that a `paint` handler
  // registered outside a store reads `undefined`, and `configureTab` runs before `adoptTab` records
  // the mapping anyway. So the pane is resolved when the handler fires, from the tab it fires for.
  //
  // Registered through these three rather than one wrap per handler, so a handler added later is
  // bound by writing it in the same style as the rest — the failure mode of the per-handler form is
  // that the one somebody forgets falls back to the first pane and silently draws into it.
  const scoped = (handler) => bindPane(() => tabPanes.get(tab), handler);
  const onContents = (event, handler) => contents.on(event, scoped(handler));
  const onTab = (event, handler) => tab.on(event, scoped(handler));
  const setWindowOpenHandler = (handler) => contents.setWindowOpenHandler(scoped(handler));
  const contents = tab.webContents;
  // Safety net for `w` (the float toggle) that reaches this webContents directly
  // rather than through the float-input IPC. The IPC handler is the primary path
  // and intercepts `w` before expansion; this catches a key the tmux pane injected.
  // No other key is forwarded from here — the IPC path relays them via
  // sendInputEvent, and forwarding here too would re-fire before-input-event and
  // recurse ("Invalid event object").
  contents.on("before-input-event", scoped((event, input) => {
    if (!floatingTabs.has(tab)) return;
    if (input.type !== "keyDown") return;
    if (input.key === "w" && !input.control && !input.meta) {
      event.preventDefault();
      toggleFloat();
    }
  }));
  const keepHidden = () => keepWindowHidden(tab);
  keepHidden();
  attachChooserDebugger(tab);
  // A frame with no preload gets its print shim from here; see shimFramePrint.
  onContents("frame-created", (_event, details) => shimFramePrint(details.frame));
  onTab("show", keepHidden);
  onTab("focus", keepHidden);
  onTab("move", keepHidden);
  onContents("preload-error", (_event, preloadPath, error) => {
    console.error(`tweb: preload failed ${preloadPath}: ${error.stack || error.message}`);
  });
  watchConsole(contents);
  // Only the tab the pane shows: a background tab's hover is not under anyone's pointer.
  onContents("cursor-changed", (_event, type) => {
    if (tab === currentWindows().win) writePointerShape(type);
  });
  tabZoomFactors.set(tab, initialZoomFactor);
  contents.setZoomFactor(initialZoomFactor);
  contents.setBackgroundThrottling(true);
  contents.setFrameRate(1);
  // A muted instance opening a tab must not leak audio through the new one.
  contents.setAudioMuted(audioMutedByOther);
  onContents("paint", (_event, dirty, image) => {
    // A page painting on its own is what separates video from a static screen, and the
    // frame-rate policy reads it to decide whether to fall all the way to idle.
    if (tab === currentWindows().win) {
      notePaintActivity();
      const recording = activeRecording();
      if (recording) recording.dirty = true;
    }
    const size = image.getSize();
    notePaintedBytes(size.width * size.height * 4);
    const expected = currentFrames().viewport && renderedFrameSize(currentFrames().viewport);
    if (loggedFrameGeneration !== currentFrames().generation && !image.isEmpty()
      && size.width === expected?.width && size.height === expected?.height) {
      loggedFrameGeneration = currentFrames().generation;
      if (debugLogging) {
        const vp = currentFrames().viewport || queryViewportSize();
        console.error(
          `tweb: frame generation=${currentFrames().generation} ${size.width}x${size.height}, `
          + `pane ${vp.width}x${vp.height}, scale ${renderScaleFactor().toFixed(2)}`
        );
      }
    }
    // The dirty rect used to be discarded, so a blinking caret cost the same whole-frame
    // encode as a page load. It decides the patch path now.
    // A floating tab's pane is not visible, so `queueFrame` would drop the frame
    // anyway (it checks `currentPane().visible`). Skip it entirely rather than
    // letting the offscreen paint pipeline run — the pane must not update while
    // the display window is the surface. The viewer gets the frame from the relay
    // below, which is a second consumer of the same paint, not a second renderer.
    if (!floatingTabs.has(tab)) queueFrame(tab, image, false, dirty);
    // A floating tab's viewer draws the same frames. Second in line deliberately: the pane
    // is the primary surface and must not wait on the relay's JPEG encode.
    if (floatingTabs.has(tab)) relayFrameToDisplay(tab, image);
    // And `tweb watch`, a third consumer of the same paint: the active tab only, since that is
    // the page the agent is driving.
    if (tab === currentWindows().win) offerWatchFrame(image, tab, dirty);
  });

  // A script-opened popup becomes a tab that KEEPS ITS OPENER. A link-opened one does not.
  //
  // Every window this browser has is a tab, so a popup has to become one either way. The
  // question is only whether Electron makes the window (and wires up `window.opener`) or
  // whether the request is denied and a fresh tab opened in its place.
  //
  // Denying is what the whole handler used to do, and it breaks every popup-based sign-in.
  // `window.open` returns null, so the flow does not start; and when a site ignores the null
  // and lets the popup run, the popup's callback page cannot deliver. Measured on the live
  // Google Meet Whiteboard add-on, which signs in through Google Identity Services: the
  // callback is `accounts.google.com/gsi/transform`, a page with no UI whose entire job is
  // `opener.postMessage(credential)` then `window.close()`. With a null opener it throws,
  // never closes, and sits there as a blank white tab — which is exactly what it looked like.
  //
  // So `new-window` is allowed through, with this pane's own window options. That is what
  // was missing when allowing was tried before and produced a tab with `innerWidth: 0` and
  // `screen: 0x0`: an Electron-made popup with no overrides is not an offscreen window at
  // all, so it has no display to paint into, and as the active tab it took the pane's last
  // frame down with it. Given `browserWindowOptions()` it comes up at the pane's size
  // (measured: `inner=1800x1125 screen=1440x900`), paints, hints, and answers the agent.
  //
  // ONLY `new-window`. A plain `<a target="_blank">` and `window.open(url, "_blank")` with no
  // features both arrive here as `foreground-tab` with identical details — measured, they
  // cannot be told apart. Chrome gives the link no opener (implicit `noopener`) and the script
  // call one, and handing an opener to every link would be reverse tabnabbing on a guess. A
  // popup-based sign-in passes features, because it wants a popup; GSI passes
  // `toolbar=no,location=no,...`. So the ambiguous case keeps the old behaviour.
  //
  // End to end on the real add-on: the GSI button opens the chooser with `opener: true`,
  // picking the account reaches the consent page and then the callback, and the popup closes
  // itself — `tab active 1/1 Meet`, back where it started, signed in. Reopening the panel
  // afterwards shows no sign-in frame at all.
  setWindowOpenHandler((details) => {
    const target = details.url || "about:blank";
    // Middle-click and window.open share this path, and Chrome treats them differently:
    // window.open takes you to the new tab, middle-click deliberately does not. The whole
    // point of the gesture is to queue several links off a results page while staying
    // where you are — force-activating the first one lands the rest on the wrong document,
    // which makes the gesture worse than an ordinary click rather than better.
    const activate = details.disposition !== "background-tab";
    if (debugLogging) {
      console.error(`tweb: window-open ${details.disposition} features=${JSON.stringify(details.features || "")} ${target}`);
    }
    if (details.disposition === "new-window") {
      pendingWindowOpen = { url: target, activate };
      // An opener's popup shares the opener's engine: `window.opener` cannot cross engines.
      return { action: "allow", overrideBrowserWindowOptions: browserWindowOptions(undefined, tabEngine(tab)) };
    }
    setImmediate(() => openTabRouted(tab, target, activate));
    return { action: "deny" };
  });

  // A page never sizes its own window here: the pane does. `window.resizeTo`/`moveTo` on an
  // opened popup otherwise reaches the offscreen view and leaves it painting at the page's
  // size while `getContentSize()` still reports the pane's, so the reconciler sees nothing to
  // fix and `queueFrame` drops every frame as the wrong size — the pane stays blank. Measured on
  // a Multicampus course player, whose popup calls `resizeTo` to its own 1142x840 on load.
  onContents("content-bounds-updated", (event, bounds) => {
    event.preventDefault();
    if (debugLogging) console.error(`tweb: page resize refused ${bounds.width}x${bounds.height}`);
  });

  // The window Electron just made for an opener, taken into the tab list.
  //
  // Nothing else would ever show it: it is created hidden and offscreen like every tab here,
  // so left unadopted it would be a window the user cannot see and cannot close.
  onContents("did-create-window", (child, details) => {
    const want = pendingWindowOpen;
    pendingWindowOpen = null;
    // Sized explicitly rather than left to the reconciler's next tick. The reconciler does
    // correct it a second later, but the first frames of a wrongly sized window are dropped
    // (`frame dropped got=0x0 want=2880x1800`), and this is the active tab by then.
    try {
      const logical = logicalContentSize(currentFrames().viewport || queryViewportSize());
      child.setContentSize(logical.width, logical.height);
    } catch (error) {
      if (debugLogging) console.error(`tweb: popup sizing failed: ${error.message}`);
    }
    popupTabs.add(child);
    if (popupNeedsFreshDocument(details)) loadPopupOverFreshDocument(child, details);
    adoptTab(child, details.url || want?.url || "about:blank", want ? want.activate : true);
  });

  onContents("did-start-navigation", (details) => {
    if (details.isSameDocument || !details.frame) return;
    if (details.isMainFrame) scheduleLoadingProgress(tab, 0.3);
    const key = frameKey(details.frame);
    readyFrameKeys(tab).delete(key);
    // Both sets are keyed the same way and go stale the same way, but only the ready set was
    // pruned here. A leftover shortcut key makes `sendToFocusedTabFrame` believe a dead frame
    // can take shortcuts, so it skips the fall-back to the main frame and drops the key.
    shortcutFrameKeys(tab).delete(key);
    // A new document has no find session behind it. Carrying the old flag over would send
    // the next query as a follow-up to a session that no longer exists, and Chromium
    // answers that with silence — the exact failure this state exists to prevent.
    if (details.isMainFrame) {
      searchBarOwnerByTab.delete(tab);
      setFindSession(tab, endStep().state);
    }
  });
  onContents("context-menu", (_event, params) => {
    if (inputState().vimium) showBrowserContextMenu(tab, params);
  });
  onContents("media-started-playing", () => {
    // Audibility is not known at the moment playback starts — a track whose output has
    // not opened yet reports silent — so the claim is left to the poll, which asks again
    // every tick. This only shortens the wait when the answer is already in.
    setTimeout(() => {
      if (contents.isDestroyed()) return;
      if (debugLogging) {
        console.error(`tweb: media playing audible=${contents.isCurrentlyAudible()} muted=${contents.audioMuted}`);
      }
      // reconcileAudio, not claimAudio: a page starting playback is not consent to take the
      // speakers. Being the tab the person is looking at is (audio-focus.cjs), and `ga` is.
      reconcileAudio();
    }, 250);
  });
  // Electron says when a tab starts or stops being heard, which is sooner than the next poll.
  onContents("audio-state-changed", () => reconcileAudio());
  onContents("media-paused", () => {
    if (debugLogging) console.error("tweb: media paused");
    // The release itself is debounced in reconcileAudio; this only makes the pane
    // notice its own silence on the next tick rather than several ticks later.
    reconcileAudio();
  });
  onContents("found-in-page", (_event, result) => {
    sendToTabFrames(tab, "tweb-find-result", result);
  });
  // The document exists and the page is now fetching what it references. Nothing is scheduled
  // here: if the delay has not elapsed the pending first step just carries the higher value,
  // and a page that reached this within the delay still shows nothing.
  onContents("dom-ready", () => {
    if (loadingTimersByTab.has(tab)) scheduleLoadingProgress(tab, 0.7);
    else sendLoadingProgress(tab, 0.7);
    // Attach to out-of-process frames as soon as the document can have one, rather than when the
    // first click arrives. Waiting for the click meant that click went out before any session
    // existed and reached nobody — measured: the second click landed, the first never did.
    if (ensureDebugger(tab)) watchOopifSessions(tab);
    void measurePopupSize(tab);
  });
  // Gone on the way out, whether the load worked or not. `did-stop-loading` covers the
  // ordinary end, a stop, and a failure alike — a bar left behind by an error page would be
  // the most annoying form of this feature.
  onContents("did-stop-loading", () => sendLoadingProgress(tab, null));
  // A navigation that starts prunes the main frame from the ready set (`did-start-navigation`),
  // and the new document registers when its preload runs. One that never commits — aborted,
  // replaced, turned into a download or a 204 — leaves the old document in place, alive and
  // unregistered, so every key to it is dropped. When loading ends, ask it to register again;
  // a frame that is already ready is left alone.
  onContents("did-stop-loading", () => reregisterMainFrame(tab));
  // A recorded navigation's keyframe is the page it loaded, not the blank one it left.
  onContents("did-stop-loading", () => settleNavigationKeyframe(tab));

  let showingLoadError = false;
  const recordNavigation = (url) => {
    if (showingLoadError || !isRestorableUrl(url)) return;
    tabSessionUrls.set(tab, url);
    recordNavigationHistory(url, contents.getTitle());
    scheduleWindowSessionSave();
  };
  onContents("did-navigate", (_event, url) => {
    // A prompt belongs to the page that asked; a new document never answers it.
    refusePermissionPrompts(tab);
    applyChromeSitePermissions(tab, url);
    // The Chrome engine cannot sign in to Google (see cdp/sign-in-block.cjs); replace the refusal,
    // whose only button fails the same way, with what to do instead.
    if (capability(contents, "blocksGoogleSignIn") && isGoogleSignInRejection(url)) {
      console.error("tweb: google sign-in refused in the chrome engine; pointing at `tweb chrome login`");
      void contents.loadURL(signInNoticePage(url));
      return;
    }
    recordNavigation(url);
    updatePaneTitle();
    noticePinnedNavigation(tab, url);
    // The engine badge reads the page's pin, which a navigation changes.
    if (tab === currentWindows().win) sendTabState(tab);
    recordTabNavigation(tab, url, false);
  });
  onContents("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (!isMainFrame) return;
    recordNavigation(url);
    updatePaneTitle();
    recordTabNavigation(tab, url, true);
    // Media held with f/v belongs to the page it was picked on (preload `mediaSurface`).
    sendToMainTabFrame(tab, "tweb-page-changed", url);
    // A same-document navigation (a hash or pushState change) puts the factor Electron reports
    // back to 1 while the page goes on rendering at the pane's zoom. Every click tweb places
    // reads that factor to turn a page point into a window point, so after a page changed its
    // own hash each `f` pick landed 1/zoom too far right and down — at 80%, a quarter past the
    // target, on nothing. Measured on the briefs index, whose tag buttons set `#t=`: the first
    // pick toggled its tag; from then on getZoomFactor() read 1 and every pick missed.
    const zoomFactor = effectiveZoomFactor(tab);
    if (contents.getZoomFactor() !== zoomFactor) contents.setZoomFactor(zoomFactor);
  });

  let initialZoomApplied = false;
  onContents("did-finish-load", () => {
    showingLoadError = false;
    const zoomFactor = effectiveZoomFactor(tab);
    contents.setZoomFactor(zoomFactor);
    contents.invalidate();
    // Autofocused fields report their caret before this zoom lands.
    if (tab === currentWindows().win) {
      broadcastCellMetrics(tab);
      reparkTerminalCaret();
    }
    if (!initialZoomApplied) {
      initialZoomApplied = true;
      if (debugLogging) console.error(`tweb: default zoom ${zoomFactor.toFixed(3)}`);
    }
    installPageEnhancements(tab);
    sendToTabFrames(tab, "tweb-shortcuts-mode", shortcutModeMessage());
    if (debugLogging) {
      console.error(`tweb: loaded ${contents.getURL()} (${contents.getTitle()})`);
    }
  });
  onTab("page-title-updated", (_event, title) => {
    const url = tabSessionUrls.get(tab) || contents.getURL();
    recordNavigationHistory(url, title);
    sendTabState();
    if (debugLogging) console.error(`tweb: title ${title}`);
  });
  onContents("did-fail-load", (_event, code, description, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3 || showingLoadError) return;
    showingLoadError = true;
    console.error(`tweb: failed to load ${failedUrl}: ${description} (${code})`);
    const shown = errorPage(failedUrl || contents.getURL(), code, description);
    tabLoadFailures.set(tab, { url: failedUrl || contents.getURL(), code, description, errorPageUrl: shown });
    void contents.loadURL(shown);
  });
  // A lost render process leaves an offscreen tab dead but silent: the bytes are released, the
  // engine keeps answering `tweb status` with a healthy pid, and the pane holds the last image
  // it was sent. Chromium restarts a *visible* window's renderer on its next paint; an
  // offscreen one has no such trigger, so nothing ever comes back without this.
  onContents("render-process-gone", (_event, details) => {
    const reason = details?.reason;
    searchBarOwnerByTab.delete(tab);
    setFindSession(tab, endStep().state);
    const decision = recoveryDecision(reason, tabRendererRecoveries.get(tab), Date.now());
    tabRendererRecoveries.set(tab, decision.recent);
    if (decision.action === "ignore") return;
    const url = tabSessionUrls.get(tab) || contents.getURL();
    if (decision.action === "report") {
      console.error(`tweb: renderer gone (${reason}), giving up on ${url}`);
      showingLoadError = true;
      void contents.loadURL(errorPage(url, reason, "This page keeps crashing"));
      return;
    }
    console.error(`tweb: renderer gone (${reason}), reloading ${url}`);
    // reload() on a webContents whose process died replays the current entry, which is the
    // page the user was on — reloadIgnoringCache would additionally refetch, turning a
    // recoverable crash into a network round trip the user did not ask for.
    contents.reload();
  });
}

// `insertAt` places the tab at that index instead of at the end: an engine switch puts the new
// tab where the one it replaces was (see switchTabEngine).
function adoptTab(tab, url, activate = true, initialZoomFactor = paneZoomFactor(), insertAt = null) {
  // The pane whose scope we were called in — `attachPane` establishes it, and a tab opened from an
  // existing tab inherits it through that tab's bound handlers. Recorded before `configureTab` so
  // the handlers it registers can resolve this tab the first time they fire.
  const record = currentPane();
  tabPanes.set(tab, record);
  if (currentWindows().tabs.includes(tab)) return tab;
  // Every tab, popups included, comes through here right after its window was built from
  // `browserWindowOptions()`, so the setting read now is the one that window was created with.
  if (newTabsTransparent(pageBackend.kindOf(tab))) transparentTabs.add(tab);
  configureTab(tab, initialZoomFactor);
  tabSessionUrls.set(tab, url || "about:blank");
  const { tabs } = currentWindows();
  let index = tabs.length;
  if (Number.isInteger(insertAt) && insertAt >= 0 && insertAt < tabs.length) {
    index = insertAt;
    tabs.splice(index, 0, tab);
    if (!activate && index <= currentWindows().activeTabIndex) currentWindows().activeTabIndex += 1;
  } else {
    tabs.push(tab);
  }

  tab.on("closed", bindPane(() => tabPanes.get(tab), () => {
    refusePermissionPrompts(tab);
    tabPanes.delete(tab);
    // A floating tab taking its viewer down with it. Ordered before the early return
    // below: a tab can be closed while floating whether or not it is still in the list.
    floatingTabs.delete(tab);
    closeDisplayWindow(tab);
    const closedIndex = currentWindows().tabs.indexOf(tab);
    if (closedIndex < 0) {
      // Not in the pane `tabPanes` named. Whichever pane does hold it must not keep it — least
      // of all as its active tab (see `reconcileDestroyedTabs`).
      forEachPane(() => reconcileDestroyedTabs());
      return;
    }
    const wasActive = tab === currentWindows().win;
    tabFrames.delete(tab);
    tabZoomFactors.delete(tab);
    tabSessionUrls.delete(tab);
    tabRendererRecoveries.delete(tab);
    currentWindows().tabs.splice(closedIndex, 1);
    if (currentWindows().tabs.length === 0) {
      currentWindows().win = null;
      currentWindows().activeTabIndex = -1;
      // One pane running out of tabs is that pane closing, not the process ending. A per-pane
      // engine serves exactly one, so its last tab IS the last tab and quitting is right; a host
      // serving others would take them all down with it.
      if (quitting) return;
      if (hostedRuntime && paneRegistry.size > 1) closePane(record, "last tab closed");
      else app.quit();
      return;
    }
    if (wasActive) {
      // Let go of the closed tab first, so nothing on the way treats it as the one being left.
      currentWindows().win = null;
      activateTab(Math.min(closedIndex, currentWindows().tabs.length - 1));
    }
    else {
      if (closedIndex < currentWindows().activeTabIndex) currentWindows().activeTabIndex -= 1;
      sendTabState();
    }
    if (refreshTabListAfterClose) {
      refreshTabListAfterClose = false;
      sendToTabFrames(currentWindows().win, "tweb-tabs", tabListModel());
    }
    scheduleWindowSessionSave();
  }));

  if (activate) activateTab(index);
  else {
    // A tab opened in the background never becomes active, so nothing else would
    // reconcile it and it would keep a full-size surface for the life of the window.
    // Loading a page into an already-collapsed surface is safe: measured on a Wikipedia
    // article, a page loaded at width x 1 and then restored reported the same
    // scrollHeight and the same number of loaded images as one loaded at full size.
    updatePaintingState();
    sendTabState();
    scheduleWindowSessionSave();
  }
  if (debugLogging) console.error(`tweb: tab opened ${index + 1} ${url}`);
  return tab;
}

// `engine` must already be started (`pageBackend.ensureEngine`) unless it is Electron or the
// pane's own; `createTabOn` is the form that starts it.
function createTab(
  url = "about:blank",
  activate = true,
  initialZoomFactor = paneZoomFactor(),
  showInitialPlaceholder = currentWindows().tabs.length === 0,
  { engine = pageBackend.kind, insertAt = null } = {}
) {
  const tab = adoptTab(
    new BrowserWindow(browserWindowOptions(undefined, engine)),
    url,
    activate,
    initialZoomFactor,
    insertAt
  );
  const load = () => {
    // did-fail-load owns user-visible failures. loadURL also rejects for a normal
    // client-side redirect with ERR_ABORTED, which must not replace the new page.
    void tab.loadURL(url).catch((error) => {
      if (debugLogging) console.error(`tweb: navigation superseded ${url}: ${error.message}`);
    });
  };
  // Chromium paints nothing until a page commits, and a real site takes seconds:
  // measured on google.com, the first frame arrived 5.5s in, and until then the
  // pane was simply black. A placeholder commits in about half of one second, and
  // paint holding keeps it up while the real page loads. Only the first tab needs
  // it — any later one has the previous page on screen to hold.
  // Local files commit immediately, and navigating away from the placeholder can
  // race Chromium's file load into a spurious ERR_FILE_NOT_FOUND error page.
  if (showInitialPlaceholder && isRestorableUrl(url) && !url.startsWith("file:")
    && !process.env.TWEB_NO_PLACEHOLDER) {
    tab.webContents.once("did-finish-load", load);
    void tab.loadURL(placeholderPage(url)).catch(load);
  } else {
    load();
  }
  return tab;
}

// Deliberately plain: it exists to put *something* on the pane within the first
// half second, not to be looked at.
function placeholderPage(target) {
  let host = target;
  try {
    host = new URL(target).host || target;
  } catch (error) {
    void error;
  }
  const escaped = String(host).replace(/[&<>]/g, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]);
  return `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<meta charset="utf-8"><title>${escaped}</title>
<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
background:#161616;color:#9aa0a6;font:13px ui-monospace,SFMono-Regular,Menlo,monospace">
Opening ${escaped}…</body>`)}`;
}

// The start page (start-page.cjs): this machine's localhost servers and the recent pages. Drawn at
// once from what is known, then again when a fresh port list arrives — `lsof` takes ~200ms, too
// long to hold the first paint for.
function noWindowSessionPage() {
  return startPageUrl({ ports: listeningPorts, recent: readGlobalHistory(8), restoring: true });
}

// A tab opened with nothing in it: the same page, without the "nothing to restore" line.
function newTabPage() {
  return startPageUrl({ ports: listeningPorts, recent: readGlobalHistory(8), restoring: false });
}

let listeningPorts = [];
let listeningPortsAt = 0;
let listeningPortsPending = null;
const LISTENING_PORTS_TTL_MS = 5000;

function refreshListeningPorts() {
  if (listeningPortsPending) return listeningPortsPending;
  if (Date.now() - listeningPortsAt < LISTENING_PORTS_TTL_MS) return Promise.resolve(listeningPorts);
  listeningPortsPending = new Promise((resolve) => {
    execFile("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8", timeout: 3000, maxBuffer: 4 << 20 }, (error, stdout) => {
      listeningPortsPending = null;
      listeningPortsAt = Date.now();
      // lsof exits 1 when one of the sockets it walked vanished mid-walk; what it printed still holds.
      if (stdout) listeningPorts = parseListeningPorts(stdout);
      else if (error && debugLogging) console.error(`tweb: lsof failed: ${error.message}`);
      resolve(listeningPorts);
    });
  });
  return listeningPortsPending;
}

// By what the tab was asked to load, not `getURL()`: an Electron tab whose first load has not
// committed reports "", and the redraw was skipped there (Chrome tabs report the data URL at once).
function refreshStartPage(tab) {
  const record = currentPane();
  void refreshListeningPorts().then(bindPane(() => record, () => {
    if (tab.isDestroyed()) return;
    const shown = tab.webContents.getURL() || tabSessionUrls.get(tab) || "";
    if (!isStartPage(shown) && !(!shown && isStartPage(tabSessionUrls.get(tab)))) return;
    // Redrawn as the same kind it was: a new tab has no "nothing to restore" line.
    const restoring = String(shown || tabSessionUrls.get(tab)).includes(encodeURIComponent("No previous page"));
    void tab.webContents.loadURL(restoring ? noWindowSessionPage() : newTabPage());
  }));
}

function applyViewport(vp, origin = currentFrames().origin, frames = currentFrames(), record = currentPane()) {
  if (!vp) return;
  // What changed, and whether anything did, is decided in `frame-context.cjs` — including the
  // generation bump, which is the thing every drop below keys on.
  const change = applyFrameViewport(frames, vp, origin);
  if (!change) return;

  inputState().clicks.reset();
  if (frames.pendingFrameTimer) {
    clearTimeout(frames.pendingFrameTimer);
    frames.pendingFrameTimer = null;
  }
  frames.pendingFrame = null;
  frames.pendingGfxFrame = null;
  tabFrames.clear();
  // A patch is positioned in cells of the pane it was cut for. Once the grid changes it
  // describes the wrong region, and unlike the base image it cannot be re-placed into the
  // new one — so it goes now rather than waiting for the next whole frame.
  deletePatches(frames);
  // A moved pane leaves a placement at the old anchor, and a shrunk one leaves
  // the rows it gave up still covered — usually hiding the pane that just
  // appeared there. Neither is fixed by replacement, so both need a delete;
  // growing is, so it gets none. The delete rides along with the next transfer.
  if (change.originChanged || change.shrank) frames.pendingImageDelete = true;
  // The record is what a host reads back; the context is what this file reads on every frame.
  record.viewport = vp;
  record.origin = frames.origin;
  const logical = logicalContentSize(vp);
  if (debugLogging) {
    const anchor = frames.origin ? `${frames.origin.left},${frames.origin.top}` : "none";
    console.error(
      `tweb: resize generation=${frames.generation} cells=${vp.cols}x${vp.rows} `
      + `pixels=${vp.width}x${vp.height} logical=${logical.width}x${logical.height} origin=${anchor}`
    );
  }
  if (change.sizeChanged) {
    // Through the same policy as everything else: resizing every tab to the new pane
    // size unconditionally would re-inflate the collapsed surface of every background
    // tab, and nothing would collapse them again until the next tab switch. A pane
    // resize is exactly when a hidden pane is most likely to be resized.
    for (const tab of currentWindows().tabs) {
      if (tab.isDestroyed()) continue;
      const isActive = tab === currentWindows().win;
      const isFloating = isActive && inputState().floating;
      // Same reason as updatePaintingState: floating is the active tab's toggle, not
      // every tab's. Passing it unconditionally opened a display window per tab on resize.
      // Fullscreen float uses the fullscreen display's size so the pane resize does not
      // clobber the fullscreen resolution.
      const resizeLogical = (isFloating && fullscreenFloat && fullscreenSize) ? fullscreenSize : logical;
      applySurfacePlan(tab, surfacePlan(isActive, record.visible, resizeLogical, surfaceHeldForAgent(), isFloating,
        keepsSizeInStandby(tab)));
    }
  }
  currentWindows().win?.webContents.invalidate();
  if (record.visible) replacePlacement(frames);
  broadcastCellMetrics();
  reparkTerminalCaret();
}

// `explicit`: the pane was opened with this URL, rather than handed the example.com placeholder.
function createWindow(url, frames = currentFrames(), { explicit = false } = {}) {
  // A hosted pane's geometry came in its ATTACH; a per-pane engine measures its own terminal.
  // Querying the terminal under hosting would measure the DAEMON's, which has no pane.
  const vp = frames.viewport || queryViewportSize();
  frames.cells = { cols: vp.cols, rows: vp.rows };
  frames.viewport = vp;

  // Given a URL, the pane still keeps the window's saved tabs, with the URL shown among them.
  // Restoring as well — a pane that fell back from the daemon after a lost session restores, and
  // used to drop the URL it was opened with.
  const opening = explicit && isRestorableUrl(url);
  const session = opening ? sessionWithOpenedUrl(readWindowSession({ opening }), url) : readWindowSession();
  if (!session) {
    // Nothing to open is the start page, never about:blank: a bare open with no saved tabs, and a
    // pane given nothing at all.
    const initialUrl = !isRestorableUrl(url) && !/^data:/i.test(url) ? noWindowSessionPage() : url;
    const tab = createTab(initialUrl, true);
    if (isStartPage(initialUrl)) refreshStartPage(tab);
    // A new pane takes focus as it opens, before any focus hook could have seen it as tweb's.
    syncInputSource();
    return tab;
  }

  const moves = [];
  // A session saved before zoom was per pane can hold a different zoom per tab; the active tab's
  // is the one the person last looked at, so the whole pane comes back at it.
  const zoom = session.tabs[session.activeIndex]?.zoom ?? defaultZoomFactor();
  for (const [index, tab] of session.tabs.entries()) {
    const restored = createTab(tab.url, false, zoom, index === session.activeIndex);
    if (tab.engine && tab.engine !== pageBackend.kind) moves.push([restored, tab.engine]);
  }
  activateTab(session.activeIndex);
  // A tab that was on another engine comes back on the pane's own and is moved once that engine
  // has started — the move is the same one the engine badge makes, at the same place.
  for (const [restored, engine] of moves) void switchTabEngine(restored, engine);
  if (debugLogging) {
    console.error(`tweb: restored ${session.tabs.length} tabs for tmux window`);
  }
  syncInputSource();
  return currentWindows().win;
}

// --- browser input ---

// This pane's input-stream state, on its record.
//
// One buffer for N panes crosses input, and not subtly: `ESC [` is an incomplete sequence, so the
// parser keeps it and waits for the final byte — and the next pane's INPUT line appends to that same
// buffer. Measured with three panes, sending `ESC [` to %10 and `jjj` to %11: %11's page received
// `[Escape` and no `j` at all, while %10 received nothing. The flush timer is per-pane for the same
// reason: armed in one pane's scope, it delivers a leftover ESC to whichever pane's bytes are in the
// buffer when it fires.
//
// The paste body, the UTF-8 decoder's split-codepoint carry, and the click-count state are all the
// same input stream and cross the same way — a paste in one pane swallowing another's typing, a
// multi-byte character split across panes, a double-click assembled from two panes' clicks.
const paneInputStates = new Map();

// A pane's tmux identity between its `SESSION` line and the `ATTACH` that follows. Keyed by pane id
// rather than pane key because the key includes a generation the SESSION line does not carry — it
// is written immediately before the attach it belongs to and consumed by it.
const pendingSessionIdentities = new Map();
// A pane's first-tab engine between its `ENGINE` line and the `ATTACH` that follows; see above.
const pendingFirstTabEngines = new Map();

function inputState() {
  const record = currentPane();
  let state = paneInputStates.get(record.key);
  if (!state) {
    state = {
      raw: Buffer.alloc(0),
      flushTimer: null,
      paste: new PasteState(),
      decoder: new StringDecoder("utf8"),
      clicks: new MouseClickState(),
      // Where this pane's terminal cursor is parked for IME preedit, and whether it is showing.
      caretCell: null,
      caretPoint: null,
      caretHidden: false,
      // The shortcut mode, and the mirror of the preload's insert mode that key dispatch reads.
      // `TWEB_START_VIMIUM=0` starts it off: `tweb devtools` opens DevTools that way, since its
      // own keys (Esc, arrows, Cmd-F, every letter in the console) are what the pane is for.
      // `Ctrl-/` turns the shortcuts back on.
      vimium: process.env.TWEB_START_VIMIUM !== "0",
      bypass: false,
      insertMode: false,
      // The top frame's preload has one of tweb's own text overlays open (the omnibox, `/` search,
      // `:`); typed Hangul there is text, not commands. See input-source.cjs.
      textMode: false,
      // Whether this pane's page is shown as an OS desktop window (floating mode).
      floating: false,
      // The last point a motion report produced, for filling in the gap tmux leaves between
      // two of them. Null outside a drag; see pointer-interpolation.cjs.
      lastDragPoint: null,
      // This pane's share of the native pointer and trackpad; see native-input.cjs.
      native: createPaneNative(),
    };
    paneInputStates.set(record.key, state);
  }
  return state;
}

function electronModifiers(mask) {
  const bits = Math.max(0, mask - 1);
  const modifiers = [];
  if (bits & 1) modifiers.push("shift");
  if (bits & 2) modifiers.push("alt");
  if (bits & 4) modifiers.push("control");
  if (bits & 8 || bits & 32) modifiers.push("meta");
  return modifiers;
}

function mouseModifiers(cb) {
  const modifiers = [];
  if (cb & 4) modifiers.push("shift");
  if (cb & 8) modifiers.push("alt");
  if (cb & 16) modifiers.push("control");
  return modifiers;
}

// The "this button is currently held" modifier, which is the only thing that puts a bit in
// `MouseEvent.buttons` on the page side. Chromium names them lowercase.
const BUTTON_DOWN_MODIFIER = {
  left: "leftbuttondown",
  middle: "middlebuttondown",
  right: "rightbuttondown",
};

function withButtonDown(modifiers, button) {
  const held = BUTTON_DOWN_MODIFIER[button];
  return held ? [...modifiers, held] : modifiers;
}

function logicalMousePoint(rawX, rawY) {
  const vp = currentFrames().viewport || queryViewportSize();
  const logical = tabLogicalSize(currentWindows().win, vp);
  if (paneIsInTmux()) {
    // tmux delivers pane-relative cell coordinates even when 1016 was requested.
    return {
      x: Math.min(logical.width - 1, Math.max(0, Math.floor((rawX - 0.5) * logical.width / vp.cols))),
      y: Math.min(logical.height - 1, Math.max(0, Math.floor((rawY - 0.5) * logical.height / vp.rows))),
    };
  }
  const scale = screen.getPrimaryDisplay().scaleFactor || 1;
  // A popup's frame is stretched over the pane, so a pane point is that fraction of the popup.
  const pane = logicalContentSize(vp);
  return {
    x: Math.max(0, Math.floor(((rawX - 1) / scale) * (logical.width / pane.width))),
    y: Math.max(0, Math.floor(((rawY - 1) / scale) * (logical.height / pane.height))),
  };
}

/// The zoom every tab of the current pane is at, which a new tab starts at too.
///
/// One per pane, not per tab: a zoom is about how much of the page fits the pane, which is the
/// same for every tab in it, and tabs that each kept their own came back at a different size on
/// every J/K. Read off the active tab because every tab of the pane holds the same value.
function paneZoomFactor() {
  const tab = currentWindows().win;
  return (tab && tabZoomFactors.get(tab)) ?? defaultZoomFactor();
}

function setBrowserZoom(action) {
  if (!currentWindows().win) return;
  const contents = currentWindows().win.webContents;
  // Chromium keeps zoom per origin, so getZoomFactor() reports whatever another
  // tab on the same host last set. Step from the pane's own remembered value.
  const current = tabZoomFactors.get(currentWindows().win) ?? contents.getZoomFactor();
  const next = action === "reset"
    ? defaultZoomFactor()
    : Math.min(2, Math.max(0.5, current * (action === "in" ? 1.2 : 1 / 1.2)));
  // The user's own factor is what is remembered and what a later pin restores; what is applied
  // carries any fullscreen surface compensation on top of it. Every tab of the pane takes it —
  // see `paneZoomFactor` — and a background tab applies it when it is activated.
  for (const tab of currentWindows().tabs) tabZoomFactors.set(tab, next);
  contents.setZoomFactor(effectiveZoomFactor(currentWindows().win));
  contents.invalidate();
  broadcastCellMetrics();
  reparkTerminalCaret();
  scheduleWindowSessionSave();
  if (debugLogging) console.error(`tweb: zoom ${next.toFixed(3)}`);
}

function hasZoomModifier(modifiers) {
  // Cmd +/- is consumed by Ghostty's font zoom first, so it is not used as a browser shortcut.
  return modifiers.includes("control") && !modifiers.includes("meta");
}

function dispatchMouse(cb, rawX, rawY, release) {
  if (!currentWindows().win || currentWindows().win.isDestroyed()) return;
  const contents = currentWindows().win.webContents;
  // Inside tmux the report is a cell. Where the native pointer agrees with it, the point is the
  // pointer's real one instead — see native-input.cjs. Outside tmux the report is already pixels.
  const native = nativeReportPoint(rawX, rawY, (cb & 32) !== 0);
  const { x, y } = native && paneIsInTmux() ? native : logicalMousePoint(rawX, rawY);
  const clicks = inputState().clicks;
  const modifiers = mouseModifiers(cb);
  const buttonCode = cb & 3;
  const motion = (cb & 32) !== 0;
  const wheel = (cb & 64) !== 0;
  // A bare pointer move is not the person acting on the page; a press, a drag or a wheel is.
  if (!release && !(motion && buttonCode === 3)) noteUserInput();

  if (wheel) {
    const direction = buttonCode === 0 ? 1 : buttonCode === 1 ? -1 : 0;
    if (inputState().vimium && direction !== 0 && hasZoomModifier(modifiers)) {
      setBrowserZoom(direction > 0 ? "in" : "out");
      return;
    }
    // A trackpad gesture over this pane is scrolled from the helper's own deltas, and the notches
    // the terminal made of the same gesture would scroll it a second time. See `wheelClaim`.
    const paneNative = inputState().native;
    const claim = nativeEnabled() ? nativeInput.wheelClaim(paneNative, nativeGeometry()) : "pass";
    if (claim === "drop") {
      paneNative.wheel.dropped += 1;
      return;
    }
    if (claim === "hold") {
      const record = currentPane();
      nativeInput.hold(paneNative, () => withPaneScope(record, () => dispatchTerminalWheel(buttonCode, direction, x, y, modifiers)));
      return;
    }
    dispatchTerminalWheel(buttonCode, direction, x, y, modifiers);
    return;
  }
  const button = buttonCode === 0 ? "left" : buttonCode === 1 ? "middle" : buttonCode === 2 ? "right" : undefined;
  let type = "mouseMove";
  if (!motion && button) type = release ? "mouseUp" : "mouseDown";
  // What the terminal says is held, which is what a native move between two reports may drag.
  const paneNative = inputState().native;
  paneNative.modifiers = modifiers;
  paneNative.held = type === "mouseUp" || !button ? null : button;
  paneNative.lastSent = { x, y };
  let clickCount = 0;
  if (type === "mouseDown") {
    clickCount = clicks.press(button, x, y);
  } else if (type === "mouseUp") {
    clickCount = clicks.release(button).count;
  } else {
    clicks.move(button, x, y);
  }

  // Inside tmux the point just computed is snapped to the cell grid, so a drag arrives as a
  // staircase — about 11 to 19 CSS px between vertical samples — and anything drawing from it
  // draws a staircase. The gap is filled here, on the line between this point and the last.
  //
  // Only while a button is held: a pointer merely travelling is quantised too, but nothing
  // reads the path of a hover, and a page doing hit-testing per move would get three times the
  // work for nothing. Only inside tmux, since elsewhere the coordinates are already pixels. And
  // not when the point came from the native pointer: the helper's moves already filled the path
  // with real points, and a straight line drawn over them would bend it.
  const state = inputState();
  if (type === "mouseMove" && button && paneIsInTmux() && !native) {
    const vp = currentFrames().viewport || queryViewportSize();
    const logical = tabLogicalSize(currentWindows().win, vp);
    const cell = { x: logical.width / vp.cols, y: logical.height / vp.rows };
    for (const point of interpolatePoints(state.lastDragPoint, { x, y }, cell)) {
      sendPointerEvent(currentWindows().win, {
        type: "mouseMove", x: point.x, y: point.y, button, modifiers, held: true, clickCount: 0,
      });
    }
  }
  // Remembered for the next report, and cleared when the button is not down: the first motion of
  // a drag must not be joined to wherever the pointer was before it started.
  state.lastDragPoint = type === "mouseUp" || !button ? null : { x, y };

  sendPointerEvent(currentWindows().win, {
    type,
    x,
    y,
    button,
    modifiers,
    // A page tells a drag from a travelling pointer by `event.buttons`, which is filled in from
    // the held-button state rather than from the event's `button` field. With none set, every
    // move during a drag arrived as `buttons: 0` and any site implementing its own drag — a
    // canvas, a slider, a whiteboard, a text selection — saw nothing at all. The terminal
    // encodes the held button in the motion report itself, so no state of ours is needed.
    //
    // Not on mouseUp: by then that button is no longer down.
    held: type !== "mouseUp",
    clickCount,
  });
  // Some offscreen Chromium paths do not raise contextmenu from a right mouseUp alone.
  if (type === "mouseUp" && button === "right") {
    contents.sendInputEvent({
      type: "contextMenu",
      x,
      y,
      button: "right",
      modifiers,
    });
    // The menu is built from the `context-menu` event instead: Chromium reports
    // what is under the pointer there (link, image, selection, editability).
    // Opening one here as well replaced that menu with a coordinates-only one,
    // losing every entry that depends on the target.
  }
  if (debugLogging && type !== "mouseMove") {
    console.error(`tweb: ${type} ${button} ${x},${y}${native ? " (native)" : ""}`);
  }
}

/// One terminal wheel notch, as the terminal reported it.
function dispatchTerminalWheel(buttonCode, direction, x, y, modifiers) {
  if (!currentWindows().win) return;
  {
    // Both deltas in `sendInputEvent`'s sign, a positive delta being the way the CONTENT moves:
    // wheel up (64) is +deltaY and wheel left (66) is +deltaX. xterm numbers the horizontal
    // buttons 6 = left, 7 = right. The CDP route converts this to the DOM's sign in one place
    // (mouseEventParams), so both axes have to be stated the same way here.
    // `scroll.invert` flips both axes, as macOS's own setting does; `scroll.distance` is one notch.
    const sign = settings.get("scroll.invert") ? -1 : 1;
    const distance = settings.get("scroll.distance");
    const horizontal = (buttonCode === 2 ? 1 : buttonCode === 3 ? -1 : 0) * sign;
    const vertical = direction * sign;
    const deltaX = horizontal * distance;
    const deltaY = vertical * distance;
    sendPointerEvent(currentWindows().win, {
      type: "mouseWheel",
      x,
      y,
      deltaX,
      deltaY,
      modifiers,
      // What the direct path needs on top; CDP takes the deltas alone.
      wheel: {
        deltaX,
        deltaY,
        wheelTicksX: horizontal,
        wheelTicksY: vertical,
        accelerationRatioX: 0.5,
        accelerationRatioY: 0.5,
        hasPreciseScrollingDeltas: false,
        canScroll: true,
      },
    });
  }
}

// --- native pointer and trackpad (macOS) ---

// One helper per engine, shared by every pane it hosts: it reports the one pointer there is, and
// each pane decides from its own geometry and its own reports whether that pointer is over it.
const nativeInput = new NativeInput({
  log: (message) => console.error(`tweb: ${message}`),
});

function nativeEnabled() {
  return process.platform === "darwin" && settings.get("input.native") === true;
}

// This pane's cell grid in screen points, on the display the pointer is on.
function nativeGeometry() {
  return paneGeometry({
    viewport: currentFrames().viewport || queryViewportSize(),
    origin: currentFrames().origin,
    inTmux: paneIsInTmux(),
  }, nativeInput.window?.scale);
}

// A fraction of the pane as the window point `sendInputEvent` takes. Kept fractional: the CDP route
// carries sub-pixel positions, and rounding here would put back a grid, only a finer one.
function nativePanePoint(hit) {
  const logical = tabLogicalSize(currentWindows().win, currentFrames().viewport || queryViewportSize());
  return {
    x: Math.min(logical.width - 1, Math.max(0, hit.fx * logical.width)),
    y: Math.min(logical.height - 1, Math.max(0, hit.fy * logical.height)),
  };
}

// A terminal report, seen by the native side: it locates the pane, arms the helper, and answers
// where the pointer really is when the two agree. Null leaves the report's own point.
function nativeReportPoint(rawX, rawY, motion) {
  if (!nativeEnabled() || !nativeInput.arm()) return null;
  const hit = nativeInput.report(inputState().native, nativeGeometry(), rawX - 1, rawY - 1, { motion });
  return hit ? nativePanePoint(hit) : null;
}

// AppKit modifier bits as Electron's modifier names.
function nativeModifiers(flags) {
  const modifiers = [];
  if (flags & (1 << 17)) modifiers.push("shift");
  if (flags & (1 << 18)) modifiers.push("control");
  if (flags & (1 << 19)) modifiers.push("alt");
  if (flags & (1 << 20)) modifiers.push("meta");
  return modifiers;
}

// The pane the native pointer is over, in its own scope: one that has been reported through the
// window the pointer is over, is shown, and contains the point. `allowOutside` keeps a drag that
// started in a pane delivered to it after the pointer leaves, as the terminal does.
function withNativePane(x, y, fn, { allowOutside = false } = {}) {
  let handled = false;
  forEachPane(() => {
    if (handled) return;
    const paneNative = inputState().native;
    if (!paneNative.latched || !currentWindows().win || !currentPane().visible) return;
    const geometry = nativeGeometry();
    const hit = nativeInput.hit(paneNative, geometry, x, y);
    if (!hit) {
      // Over some other window now: the pane is not under the pointer, and coming back to it is
      // the terminal's to report, as leaving its rect is below.
      if (nativeInput.window?.id !== paneNative.windowId) {
        paneNative.latched = false;
        writePointerShape("default");
      }
      return;
    }
    if (!hit.inside && !(allowOutside && paneNative.held)) {
      // The pointer left. It is this pane's again once the terminal reports it here, not before:
      // a popup, another client's window or a neighbouring pane may be what it entered.
      paneNative.latched = false;
      writePointerShape("default");
      return;
    }
    handled = true;
    fn(paneNative, hit, geometry);
  });
}

// A pointer move the terminal did not report: inside a cell, or between two of its reports.
// Inside tmux only — outside it the terminal's own reports are already pixels.
// The physical key went up: end every hold on it. A press made again since is a new watch.
nativeInput.on("keyup", (code) => {
  const ids = heldByCode.get(code);
  if (!ids) return;
  heldByCode.delete(code);
  for (const id of ids) heldKeys.release(id);
});
// Without the helper no release will come: let go now rather than wait out the safety timer.
nativeInput.on("keys-lost", () => {
  heldByCode.clear();
  heldKeys.releaseAll();
});

nativeInput.on("move", (event) => {
  if (!nativeEnabled()) return;
  withNativePane(event.x, event.y, (paneNative, hit) => {
    if (!paneIsInTmux()) return;
    // A button counts as held only while both say so: the terminal, which saw where it went down,
    // and the hardware, which knows it is still down.
    const button = event.buttons ? paneNative.held || undefined : undefined;
    const point = nativePanePoint(hit);
    if (paneNative.lastSent && paneNative.lastSent.x === point.x && paneNative.lastSent.y === point.y) return;
    paneNative.lastSent = point;
    inputState().clicks.move(button, point.x, point.y);
    if (button) inputState().lastDragPoint = point;
    sendPointerEvent(currentWindows().win, {
      type: "mouseMove",
      x: point.x,
      y: point.y,
      button,
      modifiers: paneNative.modifiers,
      held: Boolean(button),
      clickCount: 0,
    });
  }, { allowOutside: true });
});

// A scroll event from the real device. A precise one (trackpad, Magic Mouse) is scrolled here by
// its own deltas, momentum events included — that is the inertia, generated by macOS and carried
// as more events. A mouse wheel's is left to the terminal's notches, which `scroll.distance` sizes.
nativeInput.on("scroll", (event) => {
  if (!nativeEnabled()) return;
  withNativePane(event.x, event.y, (paneNative, hit, geometry) => {
    const precise = NativeInput.scrollsNatively(event);
    nativeInput.noteNativeScroll(paneNative, precise);
    if (!precise) return;
    // Points to the window's DIPs. The pane's page is laid out at its logical size, which is the
    // pane's points only when the render scale matches the display's.
    const logical = tabLogicalSize(currentWindows().win, currentFrames().viewport || queryViewportSize());
    const perPoint = logical.width / (geometry.cols * geometry.cellW);
    // `scrollingDeltaY` already follows the natural-scrolling setting and is positive when the
    // content moves down — `sendInputEvent`'s sign, as the terminal's notches are.
    const sign = settings.get("scroll.invert") ? -1 : 1;
    const deltaX = event.dx * perPoint * sign;
    const deltaY = event.dy * perPoint * sign;
    // A phase change with no movement (fingers down, fingers up) is marked `phaseOnly`: the CDP
    // route has no phases to give it and skips it, WebKit reads the phases and gets every one.
    const point = nativePanePoint(hit);
    sendPointerEvent(currentWindows().win, {
      type: "mouseWheel",
      x: point.x,
      y: point.y,
      deltaX,
      deltaY,
      modifiers: nativeModifiers(event.modifiers),
      wheel: {
        deltaX,
        deltaY,
        wheelTicksX: 0,
        wheelTicksY: 0,
        accelerationRatioX: 1,
        accelerationRatioY: 1,
        hasPreciseScrollingDeltas: true,
        canScroll: true,
        phase: event.phase,
        momentumPhase: event.momentum,
      },
      phaseOnly: !deltaX && !deltaY,
    });
    paneNative.wheel.delivered += 1;
  });
});

const KITTY_KEYS = new Map([
  [27, "Escape"], [13, "Enter"], [9, "Tab"], [127, "Backspace"],
  [57344, "Escape"], [57345, "Enter"], [57346, "Tab"], [57347, "Backspace"],
  [57348, "Insert"], [57349, "Delete"], [57350, "ArrowLeft"], [57351, "ArrowRight"],
  [57352, "ArrowUp"], [57353, "ArrowDown"], [57354, "PageUp"], [57355, "PageDown"],
  [57356, "Home"], [57357, "End"],
]);

function keyName(codepoint) {
  if (KITTY_KEYS.has(codepoint)) return KITTY_KEYS.get(codepoint);
  if (codepoint >= 32 && codepoint <= 0x10ffff) {
    try { return String.fromCodePoint(codepoint); } catch (e) {}
  }
  return null;
}

// Half of a `gg`, kept next to the key path rather than in the pure mapping so the
// mapping stays a function of its arguments.
// Tabs currently mirrored into an OS desktop window (floating mode, see float-display.cjs).
let floatingTabs = new Set();
// The viewer window each floating tab's frames are relayed to, and the reverse lookup the
// input IPC needs — an input message arrives from the viewer's webContents and has to find
// the page it belongs to. Kept as two maps rather than a search so a pane with several
// floating tabs costs nothing per event.
const displayWindows = new Map();
const displayWindowTabs = new Map();
// `browser-window-created` fires from inside the BrowserWindow constructor, so a display
// window cannot be registered before the hidden-window watchdog first sees it. The latch is
// what tells that handler the window being born is a viewer, not a page.
let creatingDisplayWindow = false;

/// Whether this window is a floating tab's viewer rather than a page's offscreen window.
/// The watchdog hides everything it does not recognise, and a hidden viewer is the whole
/// feature failing silently.
function isDisplayWindow(window) {
  return creatingDisplayWindow || displayWindowTabs.has(window);
}

/// Opens the viewer window for a tab entering floating mode.
///
/// The window shows `float-viewer.html`, which draws the relayed frames on a canvas and
/// sends input back. The tab's own window is never shown — see `applySurfacePlan`.
function openDisplayWindow(tab, plan) {
  if (displayWindows.has(tab)) return;
  // The offscreen tab sits at (-10000, -10000), so getDisplayMatching returns the
  // display the terminal is on — the right anchor for a centered float window, but
  // the WRONG one for fullscreen: fullscreen should take a different monitor so the
  // terminal stays visible. If there is no other monitor (single display), the same
  // one is used — the user explicitly asked for that case to just enlarge.
  const terminalDisplay = screen.getDisplayMatching(tab.getBounds());
  let anchor = terminalDisplay;
  if (fullscreenFloat) {
    const others = screen.getAllDisplays().filter((d) => d.id !== terminalDisplay.id);
    if (others.length > 0) anchor = others[0];
  }
  const bounds = centeredDisplayBounds(anchor.bounds, plan.width, plan.height);
  let display;
  creatingDisplayWindow = true;
  try {
    display = new BrowserWindow(displayWindowOptions(bounds, path.join(__dirname, "float-preload.cjs")));
  } finally {
    creatingDisplayWindow = false;
  }
  displayWindows.set(tab, display);
  displayWindowTabs.set(display, tab);
  // The viewer window's title reflects the float state so the user can tell at a glance
  // what the window is showing — "TWeb (floating)" or "TWeb (fullscreen)" — not the page's
  // own <title>, which is often a site name that says nothing about the view mode.
  const floatLabel = fullscreenFloat ? "TWeb (fullscreen)" : "TWeb (floating)";
  display.setTitle(floatLabel);

  // Registered for the window's whole life rather than once for the transition that opened it.
  // Fullscreen is also reached by toggling it on a viewer that is ALREADY floating (the
  // `toggle-fullscreen` shortcut calls `setFullScreen` directly), and a one-shot listener had
  // been consumed by then — so that path never learned its content size and, now, never
  // measured the monitor it landed on.
  display.on("enter-full-screen", () => {
    if (display.isDestroyed() || tab.isDestroyed()) return;
    fullscreenFloat = true;
    const [w, h] = display.getContentSize();
    fullscreenSize = { width: w, height: h };
    // Read from where the window ENDED UP, not from the anchor picked before it was shown:
    // the user can send a fullscreen window to another monitor, and the scale that matters is
    // the one it is being displayed on.
    fullscreenScale = fullscreenScaleFor(screen.getDisplayMatching(display.getBounds()));
    display.setTitle("TWeb (fullscreen)");
    withPaneScope(tabPanes.get(tab), () => {
      applyFullscreenSurface(tab, fullscreenSize);
      sendDisplayPageSize(tab);
      tab.webContents.invalidate();
      // The label changes with the mode, and this transition is reachable without going
      // through `toggleFloat` at all.
      writeFloatStatus();
    });
    updatePaneTitle();
  });

  // Leaving fullscreen without pinning — the green button, or the shortcut toggled off. The
  // surface goes back to the pane's own size, which `updatePaintingState` decides, and the
  // compensation must be gone before it reads the zoom.
  display.on("leave-full-screen", () => {
    if (display.isDestroyed()) return;
    fullscreenFloat = false;
    fullscreenSize = null;
    fullscreenScale = 1;
    display.setTitle("TWeb (floating)");
    withPaneScope(tabPanes.get(tab), () => {
      updatePaintingState();
      sendDisplayPageSize(tab);
      writeFloatStatus();
      updatePaneTitle();
    });
  });

  display.loadFile(path.join(__dirname, "float-viewer.html")).then(() => {
    if (display.isDestroyed()) return;
    // Fullscreen keeps terminal focus: the viewer is on a different monitor and the
    // user is still driving the terminal. showInactive displays the window without
    // stealing OS focus, and `app.hide` is skipped so the terminal stays where it is.
    if (fullscreenFloat) {
      display.showInactive();
      display.setFullScreen(true);
      // Sizing is handled by the `enter-full-screen` listener above, which covers this
      // transition and the one the `toggle-fullscreen` shortcut starts on an already-floating
      // viewer. What is left here is focus, which is specific to opening straight into
      // fullscreen: setFullScreen can steal OS focus even after showInactive. Blur the viewer
      // so macOS hands focus back to the terminal — the user is still driving it. app.hide
      // withdraws all Electron windows (including the fullscreen viewer, which showInactive
      // opened), then app.show brings them back. The net effect is that macOS re-evaluates
      // focus from scratch and gives it to the terminal — the app the user launched tweb from
      // — rather than to the re-shown viewer.
      display.once("enter-full-screen", () => {
        if (display.isDestroyed()) return;
        display.blur();
        app.hide();
        app.show();
      });
    } else {
      display.show();
    }
    sendDisplayPageSize(tab);
    // Nothing may have changed on the page since the last paint, and the viewer starts
    // blank — so the first frame is asked for rather than waited for.
    if (!tab.isDestroyed()) tab.webContents.invalidate();
  }).catch((error) => {
    console.error(`tweb: float viewer failed to load: ${error.message}`);
  });

  // The user closing the viewer means "pin", not "leave the pane thinking it floats".
  // Without this the state stays floating with no window to show it, and the `w` toggle
  // then reads as turning floating *off* when the user is trying to turn it on.
  display.on("closed", bindPane(() => tabPanes.get(tab), () => {
    displayWindowTabs.delete(display);
    if (displayWindows.get(tab) === display) displayWindows.delete(tab);
    if (!floatingTabs.has(tab)) return;
    floatingTabs.delete(tab);
    inputState().floating = false;
    const wasFullscreen = fullscreenFloat;
    fullscreenFloat = false;
    fullscreenSize = null;
    fullscreenScale = 1;
    if (!tab.isDestroyed()) keepWindowHidden(tab);
    updatePaintingState();
    updatePaneTitle();
    // Only for the tab the pane shows: a background tab's window closing changes nothing on screen.
    if (tab === currentWindows().win && !quitting) showPageBackInPane();
    restoreFocusFromFloat({ skipHide: wasFullscreen });
  }));
}

/// A floating tab's viewer content size in DIPs, or null when it has no live viewer.
function viewerContentSize(tab) {
  const display = displayWindows.get(tab);
  if (!display || display.isDestroyed()) return null;
  const [width, height] = display.getContentSize();
  return { width, height };
}

/// Tears the viewer down: on pin, on the tab closing, and on the pane detaching.
function closeDisplayWindow(tab) {
  const display = displayWindows.get(tab);
  displayWindows.delete(tab);
  if (!display) return;
  displayWindowTabs.delete(display);
  if (!display.isDestroyed()) display.destroy();
}

/// Sizes a fullscreen float's surface and applies the zoom that keeps the page's layout
/// unchanged. Both halves belong together: the resize alone would lay the page out at a
/// fraction of the monitor, and the zoom alone would render the same pixels at a different size.
function applyFullscreenSurface(tab, logical) {
  // `scaledSurfaceSize` is identity at scale 1, so there is no branch to keep in step here.
  const surface = scaledSurfaceSize(logical, fullscreenScale);
  tab.setContentSize(surface.width, surface.height);
  // After `setContentSize`, because Chromium resets the zoom factor on a content resize.
  const zoomFactor = effectiveZoomFactor(tab);
  if (tab.webContents.getZoomFactor() !== zoomFactor) tab.webContents.setZoomFactor(zoomFactor);
}

/// The page's logical size, which is the space the viewer maps a click into.
///
/// In CSS pixels rather than DIPs. Those are the same number until a fullscreen float shrinks
/// its surface and zooms to compensate — and then `getContentSize` is the shrunken DIP count
/// while the document is still laid out at the monitor's size, so sending it raw would put every
/// click at a fraction of the distance across the page it was aimed at.
function sendDisplayPageSize(tab) {
  const display = displayWindows.get(tab);
  if (!display || display.isDestroyed() || tab.isDestroyed()) return;
  const size = tab.getContentSize();
  const scale = floatingTabs.has(tab) ? fullscreenScale : 1;
  display.webContents.send("tweb-float-page-size", {
    width: Math.max(1, Math.round(size[0] / scale)),
    height: Math.max(1, Math.round(size[1] / scale)),
  });
}

/// Relays one painted frame to a floating tab's viewer.
///
/// Called from the same `paint` handler that feeds the pane, so the viewer and the Kitty
/// channel see the same frames — this is a second consumer, not a second renderer.
function relayFrameToDisplay(tab, image) {
  const display = displayWindows.get(tab);
  if (!display || display.isDestroyed() || !image || image.isEmpty()) return;
  try {
    display.webContents.send("tweb-float-frame", image.toJPEG(RELAY_JPEG_QUALITY));
  } catch (error) {
    if (debugLogging) console.error(`tweb: float relay failed: ${error.message}`);
  }
}

// Input from a viewer window goes to the page it mirrors. The viewer has already mapped the
// point into page coordinates — it is the only side that knows how its canvas is laid out.
ipcMain.on("tweb-float-input", (event, kind, data) => {
  const display = BrowserWindow.fromWebContents(event.sender);
  const tab = display && displayWindowTabs.get(display);
  if (!tab || tab.isDestroyed() || !floatingTabs.has(tab)) return;
  // `w` is the float toggle. The viewer sends it like any other key, but it must
  // not reach the page — and because `relayInputEvents` expands it into keyDown,
  // char, and keyUp, the keyDown would toggle float off (via before-input-event)
  // while the char still lands in the page as a literal "w". Catch it here, before
  // expansion, so neither the keyDown nor the trailing char is sent.
  if (kind === "key" && String(data?.key) === "w" && !(data?.modifiers || []).some(
    (m) => m === "control" || m === "meta",
  )) {
    withPaneScope(tabPanes.get(tab), () => toggleFloat());
    return;
  }
  // `W` hands focus back to the terminal WITHOUT pinning — the window stays where it is. It is
  // intercepted here for the same reason `w` is: the relay would otherwise expand it into a
  // keyDown/char pair and type a literal W into the page. Mirrors the pane's own `W`, which
  // goes the other way.
  if (kind === "key" && String(data?.key) === "W" && !(data?.modifiers || []).some(
    (m) => m === "control" || m === "meta",
  )) {
    withPaneScope(tabPanes.get(tab), () => {
      const outcome = focusTerminalFromFloat();
      if (!outcome.ok) console.error(`tweb: focus terminal failed: ${outcome.reason}`);
    });
    return;
  }
  withPaneScope(tabPanes.get(tab), () => {
    if (kind === "key" && routeHintShortcut(tab, String(data?.key || ""), data?.modifiers || [])) {
      markInteractionActivity();
      return;
    }
    // Input through the viewer is interaction, exactly as input through the pane is. Only the
    // tmux paths called this, so scrolling or typing in a floating window left the pane at
    // whatever tier the last settle chose — the one case where the user is unambiguously
    // looking at the page was the one case that could not raise its own frame rate.
    // `move` is excluded: the viewer forwards hover continuously (throttled to one per animation
    // frame), and treating a pointer crossing the window as interaction would hold the maximum
    // rate for as long as the mouse was anywhere over it.
    if (kind !== "move") markInteractionActivity();
    for (const input of relayInputEvents(kind, scaleRelayInput(tab, kind, data))) {
      // A pointer event goes by the route that reaches an out-of-process frame; a key event
      // has no such problem and keeps the direct path. The viewer is a real window over the
      // same page, so a click through it has to land where a click through the pane does.
      if (input.type === "mouseMove" || input.type === "mouseDown" || input.type === "mouseUp") {
        sendPointerEvent(tab, {
          ...input,
          held: input.type === "mouseDown" || (input.type === "mouseMove" && Boolean(input.button)),
        });
      } else if (input.type === "mouseWheel") {
        sendPointerEvent(tab, { ...input, wheel: input });
      } else {
        tab.webContents.sendInputEvent(input);
      }
    }
  });
});

/// Converts a viewer's page coordinates into the DIPs `sendInputEvent` takes.
///
/// The viewer maps a click into the page's CSS size (what `sendDisplayPageSize` gives it). That
/// equals the DIP size except while a fullscreen float is compensating for a coarse monitor, at
/// which point the surface is deliberately smaller than the layout — so a click at the bottom of
/// a 1440-tall page would arrive at y=1440 against a 720-DIP surface and be clamped to the
/// bottom edge. Scaling here rather than in the viewer keeps the compensation entirely inside
/// the main process, which is the only side that knows the surface was shrunk.
function scaleRelayInput(tab, kind, data) {
  const scale = floatingTabs.has(tab) ? fullscreenScale : 1;
  if (scale === 1 || !data || kind === "key") return data;
  const scaled = { ...data };
  if (typeof data.x === "number") scaled.x = Math.round(data.x * scale);
  if (typeof data.y === "number") scaled.y = Math.round(data.y * scale);
  // Wheel deltas are a distance in the same space as the coordinates, so they scale too —
  // otherwise one notch of the wheel scrolls the page twice as far as the pointer moved.
  if (typeof data.deltaX === "number") scaled.deltaX = data.deltaX * scale;
  if (typeof data.deltaY === "number") scaled.deltaY = data.deltaY * scale;
  return scaled;
}

// A resized viewer window re-lays out the page at its new size. The pane's own surface
// reconciler owns the offscreen window's size, so this only takes effect while floating —
// and `updatePaintingState` puts it back to the pane's size the moment the tab pins.
ipcMain.on("tweb-float-resized", (event, size) => {
  const display = BrowserWindow.fromWebContents(event.sender);
  const tab = display && displayWindowTabs.get(display);
  if (!tab || tab.isDestroyed() || !floatingTabs.has(tab)) return;
  const width = Math.max(1, Math.round(size?.width || 1));
  const height = Math.max(1, Math.round(size?.height || 1));
  // While fullscreen, the surface is deliberately smaller than the size the viewer reports —
  // so compare against what that size resolves to rather than against the report itself, or
  // every viewer resize event would undo the compensation and put the surface back to 4x.
  const wanted = scaledSurfaceSize({ width, height }, fullscreenScale);
  const current = tab.getContentSize();
  if (current[0] === wanted.width && current[1] === wanted.height) return;
  withPaneScope(tabPanes.get(tab), () => {
    applyFullscreenSurface(tab, { width, height });
    sendDisplayPageSize(tab);
    // The pane's cached frames are the old size and `queueFrame` drops mismatched ones, so
    // the viewer would sit on a stale image until the page happened to paint by itself.
    tab.webContents.invalidate();
  });
});

let pdfPendingG = false;
let pdfPendingGTimer = null;

/// Runs a key inside Chromium's PDF viewer when the tab is showing one.
///
/// Returns true when the key was consumed. The reasoning, the measurements behind it, and
/// what stays out of reach are in electron/pdf-frame.cjs: every input path Chromium offers
/// leaves the viewer's rendered bytes identical, and calling the viewer's own viewport API
/// is the only thing that moves it.
///
/// Deliberately not awaited by the caller. The script resolves a frame round-trip later,
/// and a keystroke that waited for it would make held keys stutter; each call reads the
/// position inside the frame, so two in flight still compose.
function routePdfKey(key, modifiers) {
  if (!currentWindows().win || currentWindows().win.isDestroyed()) return false;
  const frame = findPdfFrame(currentWindows().win.webContents.mainFrame);
  if (!frame) {
    pdfPendingG = false;
    return false;
  }
  const next = pdfKeyAction(key, modifiers, { vimium: inputState().vimium, pendingG: pdfPendingG });
  clearTimeout(pdfPendingGTimer);
  pdfPendingG = next.pendingG;
  // The same 800ms the preload gives `g`, so a `g` typed alone does not silently arm a
  // jump-to-start for the next keystroke minutes later.
  if (pdfPendingG) pdfPendingGTimer = setTimeout(() => { pdfPendingG = false; }, 800);
  // A pane nobody is watching has its offscreen surface collapsed, so the viewer's own
  // viewport height is not the height the user reads the PDF at. See pdf-frame.cjs.
  const script = pdfViewportScript(next.action, logicalContentSize(currentViewport()).height);
  if (!script) return next.pendingG;
  frame.executeJavaScript(script, true).then((result) => {
    if (debugLogging) console.error(`tweb: pdf key ${key} -> ${JSON.stringify(result)}`);
  }).catch((error) => {
    if (debugLogging) console.error(`tweb: pdf key ${key} failed: ${error.message}`);
  });
  return true;
}

// The name sent to the preload is the web-standard KeyboardEvent.key, but
// sendInputEvent's keyCode only accepts Electron Accelerator names. The arrow keys
// are named differently in the two schemes, so passing them straight through makes
// Chromium ignore them silently — why ArrowUp/Down did nothing in Slack's search box.
const ACCELERATOR_KEYS = new Map([
  ["ArrowUp", "Up"], ["ArrowDown", "Down"], ["ArrowLeft", "Left"], ["ArrowRight", "Right"],
]);
// A letter under Cmd must NOT be rewritten to its "KeyX" Accelerator name.
// Measured in offscreen Chromium: keyDown with "KeyK" reaches the page as
// key="" keyCode=0, while "k" arrives as key="k" keyCode=75. Only the arrow
// keys genuinely need translating.
// Keys with no release event of their own are held across autorepeat (see held-keys.cjs). The
// windows come from the OS repeat settings so a double tap and a first autorepeat can be told
// apart; both are in units of 15 ms on macOS.
function keyRepeatSettings() {
  if (process.platform !== "darwin") return {};
  const read = (name) => {
    try {
      const value = Number(execFileSync("defaults", ["read", "-g", name], { timeout: 1000, encoding: "utf8" }).trim());
      return Number.isFinite(value) && value > 0 ? value * 15 : undefined;
    } catch {
      // Unset means the system default, which createHeldKeys already assumes.
      return undefined;
    }
  };
  return { initialMs: read("InitialKeyRepeat"), intervalMs: read("KeyRepeat") };
}
const heldKeys = createHeldKeys(Object.fromEntries(Object.entries(keyRepeatSettings()).filter(([, v]) => v !== undefined)));
// A chord with Ctrl or Cmd is a command, not something held; it keeps its instant keyUp so a
// shortcut never lingers as a stuck modifier combination.
const holdable = (modifiers) => !modifiers.includes("control") && !modifiers.includes("meta");
const heldId = (contents, key) => `${contents.id}:${key}`;
// Held key ids by macOS key code, for the native helper's release reports.
const heldByCode = new Map();

/// Holds a key with no release event of its own. When the native helper can read the keyboard
/// (Input Monitoring granted), the real release ends the hold; otherwise the repeat timing does.
function holdKey(contents, key, down, up) {
  const id = heldId(contents, key);
  const code = macKeyCode(key);
  const native = code !== undefined && nativeEnabled() && nativeInput.watchKey(code);
  if (native) {
    if (!heldByCode.has(code)) heldByCode.set(code, new Set());
    heldByCode.get(code).add(id);
  }
  heldKeys.press(id, down, up, { native });
}

function dispatchNativeKey(contents, key, text, modifiers, eventKind) {
  const keyCode = ACCELERATOR_KEYS.get(key) || key;
  const event = {
    keyCode,
    modifiers,
  };
  const up = () => { if (!contents.isDestroyed()) contents.sendInputEvent({ ...event, type: "keyUp" }); };
  if (eventKind === 3) {
    if (!heldKeys.release(heldId(contents, key), up)) up();
    return;
  }
  if (holdable(modifiers)) {
    holdKey(contents, key, (repeat) => {
      if (contents.isDestroyed()) return;
      contents.sendInputEvent({ ...event, modifiers: repeat ? [...modifiers, "isAutoRepeat"] : modifiers, type: "keyDown" });
      if (text) contents.sendInputEvent({ type: "char", keyCode: text, modifiers });
    }, up);
    return;
  }
  // Cmd combinations go out as keyDown so Chromium runs its shortcut path.
  // rawKeyDown skips shortcut handling, leaving the page blind to the shortcut.
  //
  // keyDown gets the same resolved keyCode as keyUp. Passing the raw web name
  // here instead sent "ArrowDown", which Chromium does not recognise, so arrow
  // keys silently did nothing while a suggestion list was open.
  contents.sendInputEvent({ ...event, type: "keyDown" });
  if (text && !modifiers.includes("control") && !modifiers.includes("meta")) {
    contents.sendInputEvent({ type: "char", keyCode: text, modifiers });
  }
  if (eventKind === 1) contents.sendInputEvent({ ...event, type: "keyUp" });
}

/// One key in edit mode, delivered as a real key to whichever frame has focus.
///
/// Native delivery is what makes an editor inside an iframe usable: the renderer path reaches only
/// the focused frame's preload, where it becomes an untrusted, keyCode-0 synthetic event plus
/// `execCommand` — the shape a claude.ai artifact or Google Docs editor was getting, and why
/// editing there was close to impossible. A native key is routed by the browser itself.
///
/// It goes out as a CDP `Input.dispatchKeyEvent` carrying the AppKit editing `commands` for the
/// combination (cdp/input.cjs `editCommands`). A synthetic key never passes through AppKit's key
/// bindings, so without them Ctrl-A, Option-Left or Cmd-Z only fire keydown and change nothing.
/// The Chrome engine already sends every key this way; an Electron tab sends it through its own
/// debugger, and falls back to `sendInputEvent` (no commands) if the debugger is taken.
function dispatchEditKey(tab, key, text, modifiers, eventKind) {
  if (!tab || tab.isDestroyed()) return;
  const contents = tab.webContents;
  if (capability(contents, "keyEventsRunEditCommands") || !ensureDebugger(tab)) {
    dispatchNativeKey(contents, key, text, modifiers, eventKind);
    return;
  }
  const send = (params) => contents.debugger.sendCommand("Input.dispatchKeyEvent", params).catch((error) => {
    if (debugLogging) console.error(`tweb: edit key ${key} failed: ${error.message}`);
  });
  const keyCode = ACCELERATOR_KEYS.get(key) || key;
  const event = { keyCode, modifiers };
  const up = () => { if (!contents.isDestroyed()) void send(toCdpKey({ ...event, type: "keyUp" })); };
  if (eventKind === 3) {
    if (!heldKeys.release(heldId(contents, key), up)) up();
    return;
  }
  if (holdable(modifiers)) {
    holdKey(contents, key, (repeat) => {
      if (contents.isDestroyed()) return;
      void send({ ...toCdpKey({ ...event, type: "keyDown" }, text || undefined), autoRepeat: repeat });
    }, up);
    return;
  }
  void send(toCdpKey({ ...event, type: "keyDown" }, text || undefined));
  if (eventKind === 1) void send(toCdpKey({ ...event, type: "keyUp" }));
}

/// The two keys a hint round needs the engine for, shared by the pane and the float viewer.
///
/// A hint round has badges up in several frames at once, and only one of them has focus — so
/// while a round is open a keystroke cannot go to the focused frame alone or a label in any other
/// frame would be untypeable. Every keystroke goes to every frame instead.
///
/// `f`/`F` open a round before the key is delivered. The round has to exist first: the key then
/// reaches EVERY frame, each answers with its count, and the engine divides the labels once they
/// are all in. Opening it afterwards would drop the counts of whichever frames answered quickest.
///
/// The float viewer used to skip this and hand `f` straight to the page. The preload still started
/// its hints and reported a count, but `noteHintCount` found no round open and dropped it, so no
/// badge was ever drawn: `f` did nothing in a floating window on either engine.
function routeHintShortcut(tab, key, modifiers) {
  if (!tab || !inputState().vimium || inputState().insertMode || modifiers.includes("meta")) {
    return false;
  }
  // With a find bar open, `f` and `v` are letters of the query. Opening a round here sent the
  // letter to every frame, so a frame without the bar handed it to the bar as well and the
  // query got it twice ("ssrf" became "ssrff"); the frames that had typed it never answered
  // the round either.
  if (liveSearchBarOwner(tab)) return false;
  if ((key.length === 1 || key === "Escape" || key === "Backspace") && routeHintKey(tab, key)) {
    return true;
  }
  if ((key !== "f" && key !== "F" && key !== "v") || modifiers.includes("control")) return false;
  startHintRound(tab);
  sendToTabFrames(tab, "tweb-terminal-key", {
    key, code: "", event: "keydown", text: key,
    shiftKey: modifiers.includes("shift"), altKey: false, ctrlKey: false, metaKey: false,
    synthesizeKeyUp: true,
  });
  return true;
}

function dispatchNamedKey(key, modifierMask = 1, eventKind = 1, textCodepoints = []) {
  // While a carry asks, every key from the tty is the person's answer and none reaches the page.
  // This is the only way in for an answer: an agent's `press`/`type` goes through
  // `sendInputEvent`, never here, and is refused before that anyway (`handleAgentCommand`).
  const carryPrompt = key ? currentPane().carryPrompt : null;
  if (carryPrompt) {
    if (eventKind !== 3) answerCarryKey(carryPrompt, key, electronModifiers(modifierMask));
    return;
  }
  if (!currentWindows().win || !key) return;
  const modifiers = electronModifiers(modifierMask);
  const pressed = eventKind !== 3;
  if (pressed) noteUserInput();
  const control = modifiers.includes("control");
  const shift = modifiers.includes("shift");
  if (debugLogging && modifiers.length) {
    console.error(`tweb: key ${key} [${modifiers.join("+")}] kind=${eventKind}`);
  }

  // `w` toggles float. Intercept it here — before `dispatchNativeKey` expands it
  // into keyDown/char/keyUp — so the char event does not leak into the page as a
  // literal "w" after the keyDown already toggled float off. The `before-input-event`
  // safety net catches the same key but only the keyDown; this catches the press
  // before any of the three events is sent. Only the press matters: the release is
  // harmless once float has toggled.
  if (pressed && key === "w" && !control && !modifiers.includes("meta")
      && floatingTabs.has(currentWindows().win)) {
    toggleFloat();
    return;
  }

  // Where tmux does not strip the modifiers, standard CSI-u is supported too.
  // The release is consumed as well, so no orphan keyUp reaches the page.
  if (control && key === ";") {
    if (pressed) toggleBrowserShortcuts();
    return;
  }

  // Edit mode: the page gets every key, as the key it is. Nothing below may claim one — not
  // Ctrl-C (quit), Ctrl-W (close tab), Ctrl-P, the zoom keys, Cmd-A/C/V/X through the renderer,
  // `w`, hint labels — because each of those is also an editor's key. Ctrl-; above is the one
  // way out, and the tmux side keeps it working (see `ensureTmuxPassthroughTable`).
  if (inputState().bypass) {
    const text = pressed
      ? textCodepoints.length > 0
        ? textCodepoints.map((value) => keyName(value) || "").join("")
        : terminalKeyText(key, modifiers)
      : "";
    dispatchEditKey(currentWindows().win, key, text, modifiers, eventKind);
    return;
  }

  if (modifiers.includes("meta") && key.toLowerCase() === "a") {
    if (pressed) sendToTabFrames(currentWindows().win, "tweb-select-all");
    return;
  }

  // Editing commands are driven directly rather than dispatched as key events:
  // the renderer knows the selection and the focused field, so this works while
  // typing (mode E) where it matters most. Ghostty's own Cmd-C/V act on the
  // terminal selection instead, which is why these need a passthrough entry.
  if (modifiers.includes("meta") && ["c", "v", "x"].includes(key.toLowerCase())) {
    if (pressed) {
      const contents = currentWindows().win.webContents;
      if (key.toLowerCase() === "c") contents.copy();
      else if (key.toLowerCase() === "v") contents.paste();
      else contents.cut();
    }
    return;
  }

  // Ctrl-C quits the pane only in browser shortcut mode. In web passthrough mode it goes to
  // the page as an ordinary KeyboardEvent.
  if (inputState().vimium && key.toLowerCase() === "c" && control) {
    if (pressed) app.quit();
    return;
  }

  if (inputState().vimium) {
    const tabCycle = control && (key === "Tab" || key === "PageDown" || key === "PageUp");
    const tabClose = control && key.toLowerCase() === "w";
    const print = control && key.toLowerCase() === "p";
    // Ctrl-D only belongs to a transfer while one is running. Claiming it unconditionally
    // would take a key away from the page for a feature that has nothing to cancel.
    const cancel = control && key.toLowerCase() === "d"
      && transfers.some((entry) => entry.state === "progressing");
    const zoom = hasZoomModifier(modifiers) && ["+", "=", "-", "0"].includes(key);
    if (tabCycle || tabClose || print || cancel || zoom) {
      if (pressed) {
        if (key === "Tab") cycleTab(shift ? -1 : 1);
        else if (key === "PageDown") cycleTab(1);
        else if (key === "PageUp") cycleTab(-1);
        else if (tabClose) closeTab();
        else if (print) void printPageToPdf();
        else if (cancel) cancelTransfer();
        else if (key === "+" || key === "=") setBrowserZoom("in");
        else if (key === "-") setBrowserZoom("out");
        else if (key === "0") setBrowserZoom("reset");
      }
      return;
    }
  }

  // A PDF is rendered by an extension frame the preload never reaches, so both the
  // passthrough and the vimium key paths below would deliver into an empty document.
  // Only the press is routed: the viewer has no notion of a key being held.
  if (pressed && routePdfKey(key, modifiers)) return;

  if (pressed && routeHintShortcut(currentWindows().win, key, modifiers)) return;

  // A permission prompt is answered here, not in the page: the key may be headed for a focused
  // iframe whose preload has no prompt, and the answer must not depend on the pane's input mode.
  if (routePermissionKey(currentWindows().win, key, modifiers, pressed)) return;

  const text = eventKind !== 3
    ? textCodepoints.length > 0
      ? textCodepoints.map((value) => keyName(value) || "").join("")
      : terminalKeyText(key, modifiers)
    : "";
  // Passthrough and insert mode both hand the page real keys. Anything routed
  // through the renderer arrives untrusted, and sites gate their shortcuts on
  // that. Escape still reaches TWeb: the preload's capture listener sees the
  // native key first and leaves insert mode.
  // Cmd combinations always go native: they exist only because the user wants
  // the web app's own shortcut, and those are exactly the handlers that check
  // isTrusted.
  if (!inputState().vimium || inputState().insertMode || modifiers.includes("meta")) {
    dispatchNativeKey(currentWindows().win.webContents, key, text, modifiers, eventKind);
    return;
  }
  // J/K are bound in the preload, which sends `previous-tab`/`next-tab` back here. A tab whose
  // page has no preload — a restored popup that never loaded, a page that crashed it — drops every
  // key, and then the one way off that tab was lost with it: the pane looked stuck. The engine
  // switches tabs itself then. With no preload there is no hint round or visual mode that could
  // have claimed the key for something else.
  if (pressed && (key === "J" || key === "K") && !control && !modifiers.includes("alt")
    && !mainFrameTakesShortcuts(currentWindows().win)) {
    if (debugLogging) console.error(`tweb: ${key} switched tabs without a preload`);
    cycleTab(key === "J" ? -1 : 1);
    return;
  }
  const payload = {
    key,
    code: "",
    event: eventKind === 3 ? "keyup" : "keydown",
    text,
    shiftKey: modifiers.includes("shift"),
    altKey: modifiers.includes("alt"),
    ctrlKey: control,
    metaKey: modifiers.includes("meta"),
    synthesizeKeyUp: eventKind === 1,
  };
  // An open copy menu takes the key, wherever focus is (see `copyMenuOwners`).
  const menuFrame = copyMenuOwnerFrame(currentWindows().win);
  if (menuFrame) {
    menuFrame.send("tweb-terminal-key", payload);
    return;
  }
  sendToFocusedTabFrame(currentWindows().win, "tweb-terminal-key", payload);
}

function dispatchKey(codepoint, modifierMask = 1, eventKind = 1, textCodepoints = []) {
  const key = keyName(codepoint);
  if (key) dispatchNamedKey(key, modifierMask, eventKind, textCodepoints);
}

function dispatchControlByte(byte, extraModifierBits = 0) {
  if (byte === 0) {
    dispatchKey(32, 1 + 4 + extraModifierBits);
    return true;
  }
  if (byte >= 1 && byte <= 26) {
    dispatchKey(96 + byte, 1 + 4 + extraModifierBits);
    return true;
  }
  const controlKeys = new Map([
    [28, "\\".codePointAt(0)],
    [29, "]".codePointAt(0)],
    [30, "^".codePointAt(0)],
    [31, "_".codePointAt(0)],
  ]);
  if (controlKeys.has(byte)) {
    dispatchKey(controlKeys.get(byte), 1 + 4 + extraModifierBits);
    return true;
  }
  return false;
}

// Cmd-V. Pastes into the page the bracketed-paste body that Ghostty's
// paste_from_clipboard wrote to the PTY. When the content matches the clipboard it
// uses webContents.paste() — pages like Slack read the real paste event to handle
// formatting and attachments, which insertText cannot deliver. Terminals commonly
// turn \n into \r on paste, so both sides are normalized before comparing.
function dispatchPaste(text) {
  // A paste is not typing the code: it would let a copied answer, or anything an agent put on the
  // clipboard, through the bar.
  if (currentPane().carryPrompt) return;
  if (!currentWindows().win || !text) return;
  noteUserInput();
  const contents = currentWindows().win.webContents;
  const normalize = (value) => value.replace(/\r\n?/g, "\n");
  const body = normalize(text);
  const fromClipboard = normalize(clipboard.readText()) === body;
  if (debugLogging) {
    console.error(`tweb: paste ${body.length} chars clipboard=${fromClipboard}`);
  }
  if (fromClipboard) {
    contents.paste();
    return;
  }
  // A different clipboard (a tmux buffer paste, say) means inserting the text as is.
  contents.insertText(body);
}

function dispatchText(buffer) {
  if (buffer.length) noteUserInput();
  let offset = 0;
  while (offset < buffer.length) {
    const byte = buffer[offset];
    if (byte === 10 || byte === 13) {
      dispatchNamedKey("Enter");
      offset += byte === 13 && buffer[offset + 1] === 10 ? 2 : 1;
      continue;
    }
    if (byte < 0x20 && byte !== 9) {
      if (!dispatchControlByte(byte)) dispatchKey(byte);
      offset += 1;
      continue;
    }
    const text = inputState().decoder.write(buffer.subarray(offset));
    const commands = !keysAreText(inputState());
    for (const char of text) {
      // Hangul in normal mode is a command typed under a Korean input source, often merged by the
      // IME (`f` `j` -> `러`): it is replayed as the keys that typed it. See hangul-keys.cjs.
      const keys = commands ? hangulKeys(char) : null;
      if (keys) {
        for (const key of keys) dispatchKey(key.codePointAt(0), /[A-Z]/.test(key) ? 2 : 1);
        continue;
      }
      const codepoint = char.codePointAt(0);
      const modifierMask = codepoint >= 65 && codepoint <= 90 ? 2 : 1;
      dispatchKey(codepoint, modifierMask);
    }
    break;
  }
}

// Ghostty produces no PTY encoding for Cmd combinations (a key probe confirmed that
// plain, modifyOtherKeys and Kitty modes all send zero bytes). They are carried as
// private sequences instead and turned back into the original key here. 5020 and up
// is the Cmd range, and each code must be registered in tmux user-keys[120+] or its
// ESC gets re-encoded. The codes have to match doctor's CMD_PASSTHROUGH_KEYS.
const CMD_PRIVATE_KEYS = new Map([
  [5020, "k"],
  [5021, "a"],
  [5022, "c"],
  [5023, "x"],
  // The editing shortcuts a text editor needs and Ghostty sends no bytes for (doctor's
  // CMD_PASSTHROUGH_KEYS binds them). Each one goes out as a native Cmd key; on the Chrome
  // engine, and in edit mode on both, it carries its AppKit command (undo, redo, ...).
  [5032, "z"],
  [5034, "b"],
  [5035, "i"],
  [5036, "u"],
  [5037, "Backspace"],
  [5038, "Delete"],
  [5039, "/"],
]);
// Cmd-Shift ones: the key and the shift bit. 1 + shift(1) + meta(8).
const CMD_SHIFT_PRIVATE_KEYS = new Map([
  [5033, "z"],
]);
// The caret motions as the arrow keys they are, for edit mode (see dispatchPrivateShortcut).
const CMD_CARET_KEYS = new Map([
  [5024, ["ArrowLeft", 9]], [5025, ["ArrowRight", 9]], [5026, ["ArrowUp", 9]], [5027, ["ArrowDown", 9]],
  [5028, ["ArrowLeft", 10]], [5029, ["ArrowRight", 10]], [5030, ["ArrowUp", 10]], [5031, ["ArrowDown", 10]],
]);

// Cmd motions inside a text field. macOS semantics: Cmd-Left/Right travel to the ends of
// the line, Cmd-Up/Down to the ends of the field, and Shift extends the selection to the
// same place. `Home`/`End` are reused for the line pair because the preload's movers
// already know what those mean in an input and a textarea.
const CMD_CARET_MOTIONS = new Map([
  [5024, { key: "Home", extend: false }],
  [5025, { key: "End", extend: false }],
  [5026, { key: "DocumentStart", extend: false }],
  [5027, { key: "DocumentEnd", extend: false }],
  [5028, { key: "Home", extend: true }],
  [5029, { key: "End", extend: true }],
  [5030, { key: "DocumentStart", extend: true }],
  [5031, { key: "DocumentEnd", extend: true }],
]);

function dispatchPrivateShortcut(code) {
  if (debugLogging) console.error(`tweb: private key ${code}`);
  // Ctrl-; — bypass toggle. Leaves vimium alone.
  if (code === 5001) {
    toggleBrowserShortcuts();
    return;
  }
  // Ctrl-: — vimium toggle. Leaves bypass alone.
  if (code === 5014) {
    setVimiumShortcutsEnabled(!inputState().vimium);
    return;
  }
  // The legacy forced ON/OFF sequences — under the new flags they force bypass.
  if (code === 5011 || code === 5012) {
    setCmdBypassEnabled(code === 5012);
    return;
  }
  // Driven through the renderer rather than as a key event, and this was measured rather
  // than assumed. Sending the combination straight to Electron does nothing at all — same
  // field, caret at offset 12, each key delivered by `sendInputEvent`:
  //
  //     Left               12 -> 11        moved
  //     Shift-Left         12 -> [11,12]   selected
  //     Cmd-Left           12 -> 12        nothing
  //     Cmd-Shift-Right    12 -> 12        nothing
  //     Cmd-Up (textarea)  20 -> 20        nothing
  //     Cmd-Left (in a contenteditable)    nothing
  //
  // The plain arrows work because Blink moves the caret itself. Cmd-arrow is not web
  // behaviour at all: on macOS, AppKit translates the key into an editing selector like
  // `moveToBeginningOfLine:` before the web content ever sees it, and a synthetic key
  // skips that translation entirely. Nothing downstream gives it meaning, which is the
  // same reason Cmd-C/V/X and Cmd-A are driven directly a few lines above.
  // In edit mode a Cmd-arrow is a real Cmd-arrow carrying its AppKit command, which reaches an
  // editor in any frame and an editor that keeps its own selection model. The renderer motion
  // below only moves a DOM selection, in the focused frame's document.
  const caretKey = CMD_CARET_KEYS.get(code);
  if (caretKey && inputState().bypass) {
    dispatchNamedKey(caretKey[0], caretKey[1]);
    return;
  }
  const motion = CMD_CARET_MOTIONS.get(code);
  if (motion) {
    sendToFocusedTabFrame(currentWindows().win, "tweb-caret-motion", motion);
    return;
  }
  const cmdShiftKey = CMD_SHIFT_PRIVATE_KEYS.get(code);
  if (cmdShiftKey) {
    dispatchNamedKey(cmdShiftKey, 10);
    return;
  }
  const cmdKey = CMD_PRIVATE_KEYS.get(code);
  if (cmdKey) {
    // 1 + meta(8). Sent to the page regardless of the bypass flag — in any mode,
    // what the user pressed is that web app's Cmd shortcut.
    dispatchNamedKey(cmdKey, 9);
    return;
  }
  if (inputState().vimium) {
    if (code === 5002 || code === 5007) setBrowserZoom("in");
    else if (code === 5003) setBrowserZoom("out");
    else if (code === 5004) setBrowserZoom("reset");
    else if (code === 5008) dispatchNamedKey("Enter", 2);
    else if (code === 5009) dispatchKey(",".codePointAt(0), 5);
    return;
  }

  if (code === 5002) dispatchKey("=".codePointAt(0), 5);
  else if (code === 5003) dispatchKey("-".codePointAt(0), 5);
  else if (code === 5004) dispatchKey("0".codePointAt(0), 5);
  else if (code === 5005) dispatchKey("H".codePointAt(0), 8);
  else if (code === 5006) dispatchKey("L".codePointAt(0), 8);
  else if (code === 5007) dispatchKey("+".codePointAt(0), 6);
  else if (code === 5008) dispatchNamedKey("Enter", 2);
  else if (code === 5009) dispatchKey(",".codePointAt(0), 5);
}

function scheduleRawInputFlush() {
  // Captured once, and the timer closes over it: the ambient scope carries into the callback, but
  // resolving again there would re-read a map for a pane we already have in hand.
  const input = inputState();
  if (input.flushTimer || input.raw.length === 0) return;
  input.flushTimer = setTimeout(() => {
    input.flushTimer = null;
    if (input.raw[0] === 0x1b) {
      // An ESC-prefixed sequence that ends without further bytes is a real Escape key. After a
      // short disambiguation window, deliver that first ESC and re-parse the rest.
      dispatchKey(27);
      input.raw = input.raw.subarray(1);
      consumeRawInput();
    }
  }, 35);
}

function consumeRawInput() {
  // One lookup for the whole parse: this pane's buffer, paste state and decoder.
  const input = inputState();
  for (;;) {
    if (input.raw.length === 0) return;

    // A paste body is never parsed as escape sequences. It can hold arbitrary bytes
    // including ESC, and everything up to the closing bracket is text to paste.
    if (input.paste.active) {
      const chunk = input.raw;
      input.raw = Buffer.alloc(0);
      const done = input.paste.push(chunk);
      if (!done) return;
      if (done.dropped) {
        if (debugLogging) console.error("tweb: paste exceeded limit, dropped");
        return;
      }
      input.raw = done.rest;
      dispatchPaste(done.text);
      continue;
    }

    const escape = input.raw.indexOf(0x1b);
    if (escape > 0) {
      dispatchText(input.raw.subarray(0, escape));
      input.raw = input.raw.subarray(escape);
      continue;
    }
    if (escape < 0) {
      dispatchText(input.raw);
      input.raw = Buffer.alloc(0);
      return;
    }

    const decoded = input.raw.toString("utf8");

    // Start of a bracketed paste. Ghostty never encodes Cmd-V as a key; the whole
    // event is paste_from_clipboard writing the clipboard into the PTY. On the
    // opening bracket, collect the body that follows and handle it as one paste.
    if (input.paste.begins(input.raw)) {
      // Stops the ESC-disambiguation timer from firing mid-paste and committing the
      // body's first byte as an Escape key.
      if (input.flushTimer) {
        clearTimeout(input.flushTimer);
        input.flushTimer = null;
      }
      input.paste.start();
      input.raw = input.raw.subarray(PASTE_START.length);
      continue;
    }

    // Focus reporting is not used. An ESC[I/ESC[O left over from a previous run or from
    // tmux/terminal state is never forwarded as browser text or a shell string either.
    const focus = /^\x1b\[[IO]/.exec(decoded);
    if (focus) {
      input.raw = input.raw.subarray(Buffer.byteLength(focus[0]));
      continue;
    }

    // 5001-5012 are the existing shortcuts, 5013-5019 the mode toggles
    // (5014 = Ctrl-:), and 5020 and up the Cmd combinations.
    let match = /^\x1b\[(50(?:0[1-9]|1[0-9]|[2-9][0-9]))~/.exec(decoded);
    if (match) {
      dispatchPrivateShortcut(Number(match[1]));
      input.raw = input.raw.subarray(Buffer.byteLength(match[0]));
      continue;
    }

    match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(decoded);
    if (match) {
      dispatchMouse(Number(match[1]), Number(match[2]), Number(match[3]), match[4] === "m");
      input.raw = input.raw.subarray(Buffer.byteLength(match[0]));
      continue;
    }

    match = /^\x1b\[([0-9]+)(?::[0-9]+)*(?:;([0-9]+)(?::([123]))?)?(?:;([0-9:]+))?u/.exec(decoded);
    if (match) {
      // A CSI sequence written as literal text — a `keybind = home=text:\x1b[1~`, or this
      // engine's own `ESC[5008~` Cmd codes coming back through the terminal — has its
      // leading ESC encoded as a key in its own right once modified keys are on. What
      // arrives is `ESC[91;3u` (Alt-`[`) with the rest of the sequence trailing behind it,
      // so Home read as Alt-`[` and the `1~` after it was dropped.
      //
      // Unfolding it here rather than at the source covers every leg: whatever did the
      // folding, the bytes are put back and the matchers below handle Home, End and the
      // private shortcuts as they always did. A real Alt-`[` with nothing after it still
      // dispatches — what is given up is a real Alt-`[` arriving in the same read as a
      // trailing CSI, which no keyboard produces.
      const folded = Buffer.byteLength(match[0]);
      if (Number(match[1]) === 91 && (Number(match[2] || 1) - 1) & 0b10 && input.raw.length > folded) {
        input.raw = Buffer.concat([Buffer.from("\x1b["), input.raw.subarray(folded)]);
        continue;
      }
      const text = match[4] ? match[4].split(":").map(Number).filter(Number.isFinite) : [];
      dispatchKey(Number(match[1]), Number(match[2] || 1), Number(match[3] || 1), text);
      input.raw = input.raw.subarray(folded);
      continue;
    }

    match = /^\x1b\[(?:1;([2-8]))?([ABCDHF])/.exec(decoded);
    if (match) {
      const keys = { A: "ArrowUp", B: "ArrowDown", C: "ArrowRight", D: "ArrowLeft", H: "Home", F: "End" };
      dispatchNamedKey(keys[match[2]], Number(match[1] || 1));
      input.raw = input.raw.subarray(Buffer.byteLength(match[0]));
      continue;
    }

    match = /^\x1b\[(\d+)(?:;([2-8]))?~/.exec(decoded);
    if (match) {
      const keys = {
        1: "Home", 2: "Insert", 3: "Delete", 4: "End", 5: "PageUp", 6: "PageDown",
        11: "F1", 12: "F2", 13: "F3", 14: "F4", 15: "F5", 17: "F6",
        18: "F7", 19: "F8", 20: "F9", 21: "F10", 23: "F11", 24: "F12",
      };
      if (keys[match[1]]) dispatchNamedKey(keys[match[1]], Number(match[2] || 1));
      input.raw = input.raw.subarray(Buffer.byteLength(match[0]));
      continue;
    }

    match = /^\x1bO([P-SABCDHF])/.exec(decoded);
    if (match) {
      const keys = {
        P: "F1", Q: "F2", R: "F3", S: "F4",
        A: "ArrowUp", B: "ArrowDown", C: "ArrowRight", D: "ArrowLeft", H: "Home", F: "End",
      };
      dispatchNamedKey(keys[match[1]]);
      input.raw = input.raw.subarray(Buffer.byteLength(match[0]));
      continue;
    }

    match = /^\x1b\[27;([2-8]);(\d+)~/.exec(decoded);
    if (match) {
      dispatchKey(Number(match[2]), Number(match[1]));
      input.raw = input.raw.subarray(Buffer.byteLength(match[0]));
      continue;
    }

    // Modified keys use modifyOtherKeys or Kitty CSI-u, both enabled by the
    // frontend. Treating ESC + printable as legacy Alt swallows a quick
    // Escape followed by a normal-mode key; the fallback below emits Escape
    // and then reparses the remaining printable input instead.

    // If the escape sequence is still incomplete, wait for the next INPUT chunk.
    // A lone ESC is settled as the Escape key once the short disambiguation window passes.
    if (/^\x1b(?:\[|\[<|O)?[0-9;:<]*$/.test(decoded)) {
      scheduleRawInputFlush();
      return;
    }

    // An unrecognized ESC is delivered as the Escape key, consuming just that one byte.
    dispatchKey(27);
    input.raw = input.raw.subarray(1);
  }
}

// --- resize/input control channel ---
// tweb-pane forwards SIGWINCH and raw terminal input over this pipe.

// What an ATTACH does, and what it refuses.
//
// Every refusal below records NOTHING. That asymmetry is the subject of this seam: a host that
// registered the pane, allocated its writer and handed back an agent socket without opening a
// window would be worse than one that refuses, because the supervisor would count the attach as
// accepted, the frontend would stop falling back, and the pane would sit blank forever with every
// check green. That state was produced once and observed exactly that way.
//
// A refusal leaves the frontend its own engine, which is a working browser.
function handleAttach(command) {
  if (!hostedRuntime) {
    // A per-pane engine already serves the pane it was started for. Accepting an attach would
    // give it a second registration it has no window for.
    console.error(`tweb: ignoring ATTACH for ${command.paneId}: this engine is not a host`);
    return;
  }
  if (!command.paneId) return;

  // The image id is the caller's, and a base that treads on a live pane's pool is refused rather
  // than used. An overlap does not fail loudly — it puts one pane's frame in another pane's
  // rectangle — and a pane that never appears is a better failure than two panes corrupting each
  // other, because the frontend still has its own engine to fall back to.
  const collision = collidingImageRange(paneRegistry.list(), command.imageId);
  if (collision) {
    console.error(`tweb: refusing ATTACH for ${command.paneId}: image id ${command.imageId}`
      + ` overlaps ${collision.paneId} (${collision.imageId})`);
    return;
  }

  // Two panes with the same id on different tmux servers cannot both be hosted here, because an
  // addressed control line carries `@%N` and no server — so a second one would make every VIS,
  // RESIZE and INPUT for that id ambiguous, and `resolveTarget` answers null rather than guessing.
  // Refusing the second is what keeps the answer unique; that frontend spawns its own engine and
  // works. The daemon refuses this too, which is the half that matters: an engine-only refusal
  // would leave the supervisor believing the pane was accepted.
  const sameId = paneRegistry.allById(command.paneId);
  if (sameId.length > 0 && sameId.some((record) => record.tmuxServer !== command.tmuxServer)) {
    const other = sameId.find((record) => record.tmuxServer !== command.tmuxServer);
    console.error(`tweb: refusing ATTACH for ${command.paneId}: already hosted for tmux server`
      + ` ${other.tmuxServer || "local"}, and an addressed line cannot tell them apart`);
    return;
  }

  // A second pane used to be refused here, because the window and tab plumbing reached for one
  // global context and a second attach would have drawn into the first pane's window. That plumbing
  // is per-pane now, and `bench/host-multipane.py` is what says so rather than this comment: 5 panes
  // in one engine, each rendering its own image id, no crossed frames, no pane resolved by falling
  // back to the first, each holding its own tmux placement and client set, input parsed per pane,
  // modes isolated, and a detached pane's windows torn down while the others keep running. Every one
  // of those gates was verified to fail when the state it guards is put back the way it was.
  //
  // `twebd` still refuses to use a host, independently, because `hostProtocolVersion()` returns
  // null. That is the gate that decides whether any of this is reached in a shipping build, and
  // opening it is a separate decision — the supervisor's READY handshake has to be confirmed
  // against a host that serves N panes, not just measured by a harness that speaks its protocol.
  if (!hostReady) {
    console.error(`tweb: refusing ATTACH for ${command.paneId}: the host is not started yet`);
    return;
  }

  let record;
  try {
    record = createPaneRecord({
      tmuxServer: command.tmuxServer,
      paneId: command.paneId,
      generation: command.generation,
      tty: command.tty,
      imageId: command.imageId,
      viewport: command.viewport,
      origin: command.origin ?? null,
      // A pane starts hidden and is revealed by its frontend's VIS push. Assuming visible would
      // have it paint into a pane nobody is looking at — and with tmux `allow-passthrough=all`,
      // into whatever window the client IS looking at.
      visible: false,
    });
  } catch (error) {
    console.error(`tweb: refusing ATTACH for ${command.paneId}: ${error.message}`);
    return;
  }

  const { superseded } = paneRegistry.attach(record);
  if (superseded) closePane(superseded, "superseded");

  // The identity its `SESSION` line carried, if it sent one. A frontend that did not — an older
  // build, or a pane outside tmux — leaves this null, and the pane simply has no window session,
  // which is what a host did for every pane until now.
  const sessionIdentity = pendingSessionIdentities.get(command.paneId) || null;
  pendingSessionIdentities.delete(command.paneId);
  if (sessionIdentity) {
    record.session.identity = sessionIdentity;
    withPaneScope(record, () => resolveWindowSessionPaths());
  }

  const frames = createFrameContext(record, { frameRate: command.frameRate });
  frameContexts.set(record.key, frames);
  if (command.viewport) applyFrameViewport(frames, command.viewport, command.origin);

  // The socket is named after the PANE. A daemon-started engine's own `TMUX_PANE` is the
  // daemon's — measured claiming `agent-%304.sock`, a name in an unrelated pane's namespace.
  const server = startAgentServer({
    paneId: record.paneId,
    // Scoped to this record: `tweb click`, `tweb screenshot` and the rest reach a window, and the
    // socket is what says which pane asked. A host has one socket per pane for exactly this.
    dispatch: (method, params) => withPaneScope(record, () => handleAgentCommand(method, params)),
    log: (message) => {
      if (debugLogging) console.error(`tweb: ${message}`);
    },
  });
  record.agentSocketPath = server.path;
  paneAgentServers.set(record.key, server);
  writeProtocolLine(formatOutbound("AGENT", record.paneId, server.path));

  // The ATTACH has carried this since the wire was written and nothing read it, because a host had
  // no session to restore. It does now: the `SESSION` line before this one gave the pane its tmux
  // window identity, and `resolveWindowSessionPaths` keyed a slot off it.
  record.session.restore = Boolean(command.restoreSession);

  const url = normalizeUrl(command.url || "https://example.com");
  // A pane asking to be restored is coming back — after a daemon restart, a lost session, a bare
  // `tweb open` — and the URL it carries is the one it was first opened with, hours ago perhaps.
  // Treated as a fresh request it was added to the restored tabs and made active: after a restart
  // every pane showed its first page again instead of the tab it had been on (measured: the active
  // tab B came back as A, the launch URL). With nothing saved to restore, it is still the first page.
  const explicitUrl = Boolean(command.url) && !command.restoreSession;
  // Everything below this line is the shipping path, run for the attached pane: the same
  // `applyViewport`, the same `createWindow`, the same input and agent handling. It reaches the
  // right pane because every one of them takes the record and the frame context, which is what
  // the extraction was for. What it does NOT yet do is run twice — see the refusal above.
  // Run as work belonging to this record, which is what makes `createWindow` reach THIS pane's
  // window context and what gives the tab it creates its `tabPanes` entry — every handler that tab
  // registers resolves back here from that entry, including `paint`.
  withPaneScope(record, () => {
    if (command.viewport) applyViewport(command.viewport, command.origin ?? null, frames, record);
    const firstTab = createWindow(url, frames, { explicit: explicitUrl });
    const engine = pendingFirstTabEngines.get(command.paneId);
    pendingFirstTabEngines.delete(command.paneId);
    // The same move the engine badge makes: the tab opens on the host's engine and moves once the
    // requested one has started, which is also how a restored Chrome tab comes back.
    if (engine && engine !== pageBackend.kind && firstTab && !firstTab.isDestroyed?.()) {
      void switchTabEngine(firstTab, engine);
    }
    markInteractionActivity();
  });

  console.error(`tweb: hosting ${record.paneId} generation=${record.generation}`
    + ` image=${record.imageId} tty=${record.tty || "-"} url=${url}`);
}

/** Tears a pane down: its window, its writer, its socket and its image on the terminal. */
const panesClosing = new Set();

function closePane(record, reason) {
  // Destroying this pane's tabs fires their `closed` handlers, and the "last tab closed" branch
  // there calls back into here for the same pane. The second pass would run against state the first
  // is halfway through dismantling, and measured, it let 10 frames out after the DETACH.
  if (panesClosing.has(record.key)) return;
  panesClosing.add(record.key);
  try {
    closePaneOnce(record, reason);
  } finally {
    panesClosing.delete(record.key);
  }
}

function closePaneOnce(record, reason) {
  // The pane's windows go first, and inside its own scope: they are per-pane now, and a window left
  // running keeps painting frames addressed to a pane the registry no longer holds. Measured with
  // three panes and a DETACH of the middle one: `%10` received a frame carrying `i=5242` — %11's
  // image id — 19 pane resolutions fell back to the first pane, and `%12` stopped painting
  // altogether. Destroying the windows is what stops all three.
  withPaneScope(record, () => {
    // The clients this pane put on the passthrough table go back to theirs; the pane process
    // clears the pane's `@tweb_edit` itself (crates/tweb-pane). Only this pane's: a host serves
    // others that keep theirs.
    restoreTmuxPassthroughClients(record.paneId);
    paneEditOptions.delete(record.paneId);
    // Before the tabs go: with none left there is nothing to save.
    try {
      settleWindowSession();
    } catch (error) {
      console.error(`tweb: window session settle failed for ${record.paneId}: ${error.message}`);
    }
    const windows = paneWindows.get(record.key);
    if (windows) {
      // `destroy()` fires `closed`, and that handler resolves its pane from `tabPanes` — so the
      // mapping has to outlive the destroy. Clearing it first sent the handler to the first pane
      // instead: measured on a DETACH of the middle pane, %10 received a frame carrying i=5242
      // (%11's image id), 20 resolutions fell back, and %12 stopped painting.
      for (const tab of windows.tabs.slice()) {
        if (tab.isDestroyed()) continue;
        tab.webContents.stopPainting();
        tab.destroy();
      }
      for (const tab of windows.tabs.slice()) {
        tabPanes.delete(tab);
        tabFrames.delete(tab);
        tabZoomFactors.delete(tab);
        tabSessionUrls.delete(tab);
        tabRendererRecoveries.delete(tab);
        floatingTabs.delete(tab);
        closeDisplayWindow(tab);
      }
      windows.tabs.length = 0;
      windows.win = null;
      windows.activeTabIndex = -1;
      if (windows.frameIdleTimer) {
        clearTimeout(windows.frameIdleTimer);
        windows.frameIdleTimer = null;
      }
      paneWindows.delete(record.key);
    }
    paneInputStates.delete(record.key);
  });

  const frames = frameContexts.get(record.key);
  if (frames) {
    try {
      // In this pane's scope: `terminalCleanup` writes the image delete through `paneWrite`, which
      // picks the writer from the ambient pane. Unscoped it addressed the delete to the first pane,
      // leaving this pane's image on its terminal.
      withPaneScope(record, () => terminalCleanup(record));
    } catch (error) {
      void error;
    }
    // And straight to the terminals that were showing it. A pane closes because tmux killed it,
    // so the delete above goes to a frontend whose pty is already gone and never arrives; the
    // frontend's own exit delete asks tmux which clients view the pane, and tmux has forgotten
    // the pane by then. The image stayed on screen over whatever took the pane's place — seen as
    // a closed office pane still drawn across the window. The ids are this pane's own, so this
    // cannot touch another pane's picture whichever window the client is on now.
    try {
      withPaneScope(record, () => {
        for (const tty of vis()?.clientTtys || []) deleteImageFromClientTty(tty);
      });
    } catch (error) {
      void error;
    }
    frameContexts.delete(record.key);
  }
  const server = paneAgentServers.get(record.key);
  if (server) {
    server.close();
    paneAgentServers.delete(record.key);
  }
  const writer = paneWriters.get(record.key);
  if (writer) {
    void writer.close();
    paneWriters.delete(record.key);
  }
  paneRegistry.detach(record.key);
  // Before the registry forgets it, since the id is how its files are named. A host serving
  // panes for hours would otherwise accumulate the frames of every pane it has ever served —
  // up to 20MB each, and the startup sweep only collects files whose *engine* is gone.
  cleanupPaneFrameFiles(record);
  if (debugLogging) console.error(`tweb: closed ${record.paneId}: ${reason}`);
}

// Lines wait at the gate until the app is ready: see control-gate.cjs for the dialog an early
// RESIZE used to raise.
const controlGate = createControlGate(handleControlLine);
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => controlGate.push(chunk));
app.whenReady().then(() => controlGate.open());

function handleControlLine(line) {
  // Parsed by `pane-control.cjs`, and addressed lines resolve through the registry. An
  // unaddressed line means "the implicit sole pane", which is what the shipping frontend has
  // always meant by it — so a frontend that never learns the `@%N` prefix keeps working.
  const command = parseControlLine(line);
  if (!command) return;

  // SESSION carries the pane's tmux window identity and arrives immediately before its ATTACH,
  // so like ATTACH it cannot resolve through the registry — the pane it names is not registered
  // yet. It is held until the attach claims a slot with it.
  if (command.kind === "session") {
    pendingSessionIdentities.set(command.paneId, command.identity);
    return;
  }
  // Held the same way: the ATTACH that follows opens its first tab on this engine. A Chrome- or
  // WebKit-first pane is hosted like any other instead of starting an engine of its own on this
  // profile (tweb-pane `first_tab_engine`).
  if (command.kind === "engine") {
    pendingFirstTabEngines.set(command.paneId, command.engine);
    return;
  }

  // ATTACH is dispatched before resolution, because resolution is what it *creates*: the pane
  // it names is by definition not registered yet, so `resolveTarget` answers null for it and
  // the line would be dropped in silence. Left below the guard — which is where it sat — a
  // perfectly well-formed attach did nothing at all, with no error and no log.
  if (command.kind === "attach") {
    handleAttach(command);
    return;
  }

  // A line addressed to a pane this runtime does not hold is dropped rather than applied to
  // whichever pane happened to be first. With one registration the sole pane always resolves.
  const target = resolveTarget(command, paneRegistry, tmuxServerIdentity);
  if (!target) return;

  // A detach carrying a stale generation is a message from a pane that has already been
  // replaced, and `resolveTarget` has already turned that into a miss rather than delivering
  // it to the successor.
  if (command.kind === "detach") {
    closePane(target, "detached");
    return;
  }

  // From here the line is addressed to a known pane, so it is handled as that pane's work: a
  // RESIZE reads that pane's origin, a VIS flips that pane's visibility, and INPUT is delivered
  // to that pane's active tab.
  withPaneScope(target, () => handleTargetedCommand(command, target));
}

/**
 * A control line whose pane is already resolved.
 *
 * Called inside that pane's scope, which is why nothing here takes the record: `applyViewport`,
 * `applyVisibilityPush` and the input path all reach it the same way every other pane-owned
 * function does.
 */
function handleTargetedCommand(command, target) {
  void target;
  if (command.kind === "resize") {
    markInteractionActivity();
    // An absent origin means "leave the anchor where it is". Normalising it to 0,0 would
    // re-anchor the pane at the window's top-left, i.e. draw it over its neighbours.
    const record = currentPane();
    if (command.viewport) record.paneViewport = command.viewport;
    // While a person watches, the page keeps their layout; the pane's new size waits in
    // `paneViewport` for them to leave. The origin still moves with the pane.
    applyViewport(record.watchViewport || command.viewport,
      command.origin === undefined ? currentFrames().origin : command.origin);
    return;
  }

  // The frontend's pane visibility push — see the pane visibility section. It is not
  // interaction, so unlike RESIZE/INPUT it deliberately does not mark activity: a
  // client attaching elsewhere must not count as someone using this pane.
  if (command.kind === "visibility") {
    applyVisibilityPush(command.hex);
    return;
  }

  if (command.kind === "input") {
    feedPaneInput(command.hex);
  }
}

// Bytes from a keyboard at this pane: its own terminal, or a person watching with control.
function feedPaneInput(hex) {
  reconcileDestroyedTabs();
  inputTrace.mark("in", { hex });
  markInteractionActivity();
  if (isKeyboardInput(hex)) boostKeyEcho();
  const input = inputState();
  if (input.flushTimer) {
    clearTimeout(input.flushTimer);
    input.flushTimer = null;
  }
  // The escape sequence's raw bytes. Being pre-decoding, it separates "the
  // terminal never sent it" from "it arrived but was not understood" — this log
  // is how tmux re-encoding ESC[5020~ into ESC[91;3u5020~ was found. Logging
  // ordinary typing too would drown it, so only sequences are kept.
  if (debugLogging && hex.startsWith("1b")) {
    console.error(`tweb: input ${hex}`);
  }
  input.raw = Buffer.concat([input.raw, Buffer.from(hex, "hex")]);
  consumeRawInput();
}
process.stdin.resume();

// --- app lifecycle ---

app.on("browser-window-created", (_event, window) => {
    // A floating tab's viewer is shown on purpose. This fires from inside the constructor,
    // before the window can be registered, which is what `creatingDisplayWindow` covers.
    if (!isDisplayWindow(window)) keepWindowHidden(window);
  });

// Clear the regenerable half of the profile when it has grown past what any amount of ordinary
// use explains. See profile-hygiene.cjs for the hang this exists to prevent; the short version is
// that a 1.9GB profile came up, failed to open its quota database, and stopped without painting.
//
// Runs before any window exists, because Chromium opens these directories when one does.
function sweepOversizedCaches() {
  const userData = app.getPath("userData");
  const sizes = {};
  for (const name of DISPOSABLE_CACHES) {
    try { sizes[name] = directorySize(path.join(userData, name)); } catch (error) { void error; }
  }
  const { clear, total } = cachesToClear(sizes);
  if (!clear.length) return;
  for (const target of cachePaths(userData, clear)) {
    try { rmSync(target, { recursive: true, force: true }); } catch (error) {
      // A cache we cannot remove is not worth failing startup over; the next run tries again.
      if (debugLogging) console.error(`tweb: cache sweep failed for ${target}: ${error.message}`);
    }
  }
  console.error(`tweb: cleared ${clear.length} oversized caches (${Math.round(total / 1e6)}MB);`
    + " cookies and local storage kept");
}

// Recursive, and deliberately not `du`: this runs before the first window and a subprocess here
// would add startup latency to every pane for a check that is almost always a no-op.
function directorySize(directory) {
  let total = 0;
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch (error) { return 0; }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    try {
      if (entry.isDirectory()) total += directorySize(full);
      else if (entry.isFile()) total += statSync(full).size;
    } catch (error) { void error; }
  }
  return total;
}

// Local Markdown opens rendered. The engine answers file: itself and renders a Markdown document
// requested as a page; every other file request goes to Chromium's own loader unchanged. See
// markdown-page.cjs for why at the scheme (relative links and images keep resolving against the
// file) and why marked. Before the first tab and on a host alike, since both open local files.
//
// Electron tabs only: Chrome pages load in Chrome and WebKit pages in WKWebView, and neither
// consults this protocol. Registered in every pane because a tab can move to Electron later.
function serveLocalMarkdown() {
  try {
    session.defaultSession.protocol.handle("file", (request) => handleFileRequest(request, {
      passThrough: (passed) => electron.net.fetch(passed, { bypassCustomProtocolHandlers: true }),
      readFile: (file) => require("node:fs/promises").readFile(file),
    }));
  } catch (error) {
    // A file: handler that failed to register leaves Chromium's own loader in place — Markdown as
    // text, everything else as before. Logged: it is the only sign the feature is missing.
    console.error(`tweb: markdown rendering unavailable: ${error.message}`);
  }
}

app.whenReady().then(async () => {
  if (process.platform === "darwin") app.dock?.hide();
  // Before any window exists, because this deletes directories Chromium opens when one does.
  sweepOversizedCaches();
  // A supervisor started this process to host panes and this build cannot. Say so and stop, rather
  // than doing what a per-pane engine would do next.
  //
  // What a per-pane engine does next is the failure mode, not a harmless one: it would open its
  // own default page and paint it — into stdout, which here is the supervisor's control pipe
  // rather than any terminal. The requesting pane stays blank while megabytes of graphics go
  // into a line parser. The supervisor kills an engine that has not declared itself within
  // READY_TIMEOUT and every frontend falls back to spawning its own engine, which works; this
  // exits first so nothing is painted anywhere in the meantime.
  //
  // Unreachable in this build, where `hostProtocolVersion()` is 2. Kept because it is the answer
  // for any build where it is not — a version bump the daemon has not learned, or a host that is
  // deliberately disabled — and because an early exit here is what preserves the fallback.
  if (hostedRuntime && hostProtocolVersion() === null) {
    console.error("tweb: started as a pane host, but this build has no page host — exiting so"
      + " the supervisor falls back to per-pane engines");
    app.quit();
    return;
  }
  configureDownloads();
  configureSitePermissions();
  // Warmed so the first omnibox already lists the servers.
  void refreshListeningPorts();
  watchNetwork();
  serveLocalMarkdown();
  // A backstop, not the mechanism: `browser-window-created` above and the per-tab
  // show/focus/move listeners in `configureTab` are what actually keep a window hidden.
  // This caught anything they missed, twenty times a second, forever — a second is plenty
  // for a safety net whose job is to correct a window nobody can see anyway.
  // Nothing in the OS ties this process to whoever owns it: a frontend killed with SIGKILL,
  // or a supervisor that crashes, cannot send the SIGTERM that normally stops us. The
  // engine then keeps painting into a pane that has moved on — observed drawing a stale page
  // over two other panes for four hours. Quitting through the normal path is what matters
  // here, because that is what deletes the image from the terminal.
  //
  // The owner is resolved once rather than per tick: it cannot change over this process's
  // life, and re-reading it every second only invites the reading to differ from the one the
  // rest of startup used.
  //
  // On its own thread (orphan-reaper.cjs), because a main-thread timer was found not to run: a
  // hosted engine stuck in a microtask loop sat orphaned at ppid 1 for thirteen days. The quit is
  // still asked for here first; the reaper kills the process only if it is alive after the grace.
  orphanWatchdog = startOrphanReaper({
    ownerPid: watchedPid(process.env),
    onOrphaned: () => {
      console.error("tweb: owner is gone, quitting");
      app.quit();
    },
  });
  hiddenWindowWatchdog = setInterval(() => {
    enforceHiddenWindows();
    // Its own try: a failure reading metrics must not stop the hidden-window reconciler.
    try {
      enforceRendererMemory();
    } catch (error) {
      console.error(`tweb: memory guard failed: ${error.message}`);
    }
  }, 1000);
  hiddenWindowWatchdog.unref();
  enforceHiddenWindows();
  getTmuxPaneOrigin();

  // The first argument after the Electron app path is the URL. A bare host with no scheme is allowed.
  const rawUrl = process.env.TWEB_URL
    || commandLineUrl()
    || "https://example.com";
  const currentUrl = normalizeUrl(rawUrl);

  compactHistory();
  sweepAbandonedFrameFiles();
  sweepAbandonedClaimFiles();

  // A host has no pane at startup and must not act as though it does: no terminal setup (there is
  // no terminal), no window (there is no url or geometry yet), no visibility poll (the pane it
  // would poll is the daemon's) and no agent socket (a socket named after this process is a name
  // in some other pane's namespace). Everything arrives with the first ATTACH.
  if (hostedRuntime) {
    // The options a Chrome started later for a hosted pane is launched with. Without them a host's
    // Chrome had no forced scale at all — a headless 1 under tabs emulated at 1.6 — so the input
    // skew and the blurred frames `chromeStartOptions` exists for were the hosted panes' normal.
    // The host's own engine is Electron, so this starts nothing.
    void pageBackend.start(chromeStartOptions());
    // `hostReady` first, then the declaration, in that order and in this tick. stdin was resumed
    // before `whenReady` ran, so the daemon's first ATTACH can arrive as soon as READY is out —
    // declaring first would race it into the `!hostReady` refusal below.
    hostReady = true;
    const protocol = hostProtocolVersion();
    if (protocol === null) {
      // Unreachable from the guard above, which exits when the version is null. Kept because the
      // two answers must not drift: an engine that got here without a version to declare would
      // sit silent until the supervisor's READY_TIMEOUT, which is a ten-second stall rather than
      // the immediate fallback that guard buys.
      console.error("tweb: pane host cannot declare a protocol version");
      app.quit();
      return;
    }
    writeProtocolLine(`READY ${protocol}\n`);
    console.error(`tweb: pane host ready (protocol ${protocol}), waiting for attach`);
    return;
  }

  // Refused rather than ignored: the Chrome engine's browser is shared by every Chrome pane and the
  // WebKit host has no per-pane proxy, so either would load this pane's pages on the LOCAL network
  // while the user believes they are on the remote one. The CLI refuses first; this is the floor.
  if (remote && pageBackend.kind !== "electron") {
    console.error(`tweb: --ssh needs the Electron engine (this one is ${pageBackend.kind})`);
    app.quit();
    return;
  }
  // Awaited before the first navigation for the same reason the extension rules below are: a
  // request that starts before the proxy is set goes out direct, from the local machine.
  if (remote) {
    await session.defaultSession.setProxy(proxyConfig(remote));
    console.error(`tweb: network through ssh ${remote.destination} (${remote.proxyRules})`);
  }
  terminalSetup();
  // Chrome has to be up before the first tab asks it for a target. A Chrome that cannot start
  // is not something to fall back from silently — the user chose it for a site Electron cannot
  // open — so it is reported and the engine stops.
  try {
    await pageBackend.start(chromeStartOptions());
  } catch (error) {
    console.error(`tweb: chrome engine failed to start: ${error.message}`);
    app.quit();
    return;
  }
  // Before the first navigation, not after: a DNR rule enabled once a page has begun loading
  // does not retroactively block that page's requests, so an ad blocker wired up after
  // `createWindow` would miss the very first page the user opens. The await is why
  // `whenReady` is async — a few tens of milliseconds of startup buys a session whose rules
  // are armed for request one.
  await setUpExtensions();
  // Before the window either way: it is what keys the window session, and a pane opened with a URL
  // reads the saved tabs too. Deferred, the first save overwrote them with the URL alone.
  initializeTmuxVisibility();
  // The same rule for a pane's own engine: restoring is coming back, not opening its first URL again.
  createWindow(currentUrl, currentFrames(), {
    explicit: Boolean(process.env.TWEB_URL || commandLineUrl()) && process.env.TWEB_RESTORE_SESSION !== "1",
  });
  markInteractionActivity();
  agentServer = startAgentServer({
    // The pane, not the process. `solePaneId` is this pane's registered identity — the same
    // `%3` on a tmux pane and `pid-<pid>` on a bare terminal that the socket was named after
    // before, so the shipping path's socket name is unchanged. What changes is where it comes
    // from: a host resolves the record first and names each pane's socket after that pane.
    paneId: currentPane().paneId,
    socketOverride: process.env.TWEB_AGENT_SOCKET || null,
    dispatch: handleAgentCommand,
    log: (message) => {
      if (debugLogging) console.error(`tweb: ${message}`);
    },
  });
  currentPane().agentSocketPath = agentServer.path;
  // Chromium startup may reset the terminal modified-key mode after the Rust
  // frontend enabled it. Re-declare it from the PTY-owning parent once startup
  // has settled.
  scheduleTrackedKeyboardModeRestore();
  startAudioCoordination();
  // The resolved settings used to be flashed into tmux's status line at startup, which
  // belongs to the session rather than to this pane. They are reachable where they are
  // asked for instead: `tweb diag` reports `frames.tiers` and the zoom, and the line
  // below goes to the engine log.
  console.error(`tweb: started ${modeLabel()} — toggle Ctrl-; · frame ${adaptiveFrameRate
    ? `adaptive ${idleFrameRate}/≤${maxActiveFrameRate} (playback ≤${
      Math.round(PLAYBACK_BYTE_BUDGET / 1e6)}MB/s)`
    : `fixed ${maxActiveFrameRate}`}fps`
    + ` · frames ${frameTransport}${remoteTerminal
      ? ` (remote, ≤${(REMOTE_BYTE_BUDGET / 1e6).toFixed(1)}MB/s on the link)` : ""}`
    + ` · zoom ${Math.round(defaultZoomFactor() * 100)}%`);
  console.error(`tweb: frame medium ${frameTransport}: ${frameTransportReason}`);
});

// The frame files a set of panes owns, as paths. The naming rule and the enumeration live in
// pane-registry.cjs and teardown.cjs — pure, and tested there; this only joins them to the
// userData directory, which is the one part that needs Electron.
function paneFrameFilePaths(records) {
  return paneFrameFileList(records, process.pid)
    .map((name) => path.join(app.getPath("userData"), name));
}

function removeFrameFiles(paths) {
  for (const filePath of paths) {
    try { unlinkSync(filePath); } catch (error) {
      if (error.code !== "ENOENT" && debugLogging) {
        console.error(`tweb: frame file cleanup failed ${filePath}: ${error.message}`);
      }
    }
  }
}

// A detaching pane drops its files now rather than at process exit: a host that serves panes
// for hours would otherwise hold the frames of every pane it has ever served.
function cleanupPaneFrameFiles(record) {
  removeFrameFiles(paneFrameFilePaths([record]));
}

function cleanupFrameFiles() {
  // Every live pane, plus the sole pane: it is attached to the registry on the default path and not
  // on the hosted one (see the `attach` guarded by `!hostedRuntime`), and `paneFrameFileList` dedupes
  // by image id, so naming it both ways costs nothing while forgetting it leaks. The enumeration is
  // pure and tested because it is only ever reached from `before-quit` and the exit handler — no
  // test and no measurement exercises it here, which is how a dead identifier once survived a green
  // suite and took the whole teardown with it.
  removeFrameFiles(paneFrameFilePaths([...paneRegistry.list(), solePane]));
}

// This engine's own shared-memory objects and markers. The terminal unlinks every object it read,
// so normally only the markers are left; the objects matter when a pane was hidden with a frame in
// flight. Done here as well as in the worker because a worker torn down with the process is not
// guaranteed to run its own exit handler.
function cleanupShmFrames() {
  if (!shmAddon) return;
  const seen = new Set();
  for (const frames of [...frameContexts.values(), soleFrames]) {
    const imageId = frames?.imageIds?.base;
    if (!frames?.shmMarked || seen.has(imageId)) continue;
    seen.add(imageId);
    for (const name of paneShmNames(process.pid, imageId)) {
      try { shmAddon.unlinkShm(name); } catch {}
    }
    try { unlinkSync(path.join(app.getPath("userData"), shmMarkerName(process.pid, imageId))); } catch {}
  }
}

// The above only removes this engine's own files, and only if it reaches its exit path. An
// engine that is SIGKILLed — or orphaned, which is the case `orphan-watch.cjs` exists for —
// leaves its last whole frame behind at up to 20MB, and nothing collects it. Observed: four
// abandoned files in a real userData directory, the oldest five hours old.
//
// Sweeping at startup rather than on a timer: the files are named after the pid that wrote
// them, so a dead one stays collectable indefinitely, and doing it once means never racing
// a sibling that is mid-write.
function sweepAbandonedFrameFiles() {
  const directory = app.getPath("userData");
  let names;
  try {
    names = readdirSync(directory);
  } catch (error) {
    if (debugLogging) console.error(`tweb: frame sweep failed: ${error.message}`);
    return;
  }
  let removed = 0;
  for (const name of abandonedFrameFiles(names, process.pid, processAlive)) {
    try {
      unlinkSync(path.join(directory, name));
      removed += 1;
    } catch (error) {
      if (error.code !== "ENOENT" && debugLogging) {
        console.error(`tweb: frame sweep failed ${name}: ${error.message}`);
      }
    }
  }
  if (removed > 0) console.error(`tweb: swept ${removed} frame files from dead engines`);
  sweepAbandonedShmFrames(directory, names);
}

// The shared-memory objects a dead engine's panes may have left, found through their markers.
// Without the addon they cannot be unlinked, so the markers stay for an engine that can.
function sweepAbandonedShmFrames(directory, names) {
  if (!shmAddon) return;
  let unlinked = 0;
  for (const { marker, objects } of abandonedShmFrames(names, process.pid, processAlive)) {
    for (const object of objects) {
      try {
        if (shmAddon.unlinkShm(object)) unlinked += 1;
      } catch (error) {
        if (debugLogging) console.error(`tweb: shm sweep failed ${object}: ${error.message}`);
      }
    }
    try { unlinkSync(path.join(directory, marker)); } catch {}
  }
  if (unlinked > 0) console.error(`tweb: swept ${unlinked} shm frames from dead engines`);
}

// The claim counterpart to `sweepAbandonedFrameFiles`, and here for the same reason: the slot
// reclaim in `takeSlot` only runs for a slot a pane asks for again, and a pane whose tmux window
// is gone is asked for by nobody. See `abandonedClaimFiles` for why an unparseable claim is left
// alone rather than swept.
function sweepAbandonedClaimFiles() {
  const directory = path.join(app.getPath("userData"), "window-sessions");
  let names;
  try {
    names = readdirSync(directory);
  } catch (error) {
    // ENOENT is the first-run case, not a failure: no directory means no claims to sweep.
    if (error.code !== "ENOENT" && debugLogging) {
      console.error(`tweb: claim sweep failed: ${error.message}`);
    }
    return;
  }
  const parse = (name) => {
    try {
      return parseSlotClaim(readFileSync(path.join(directory, name), "utf8"));
    } catch (_) {
      return null;
    }
  };
  let removed = 0;
  for (const name of abandonedClaimFiles(names, parse, processAlive, process.pid)) {
    try {
      unlinkSync(path.join(directory, name));
      removed += 1;
    } catch (error) {
      if (error.code !== "ENOENT" && debugLogging) {
        console.error(`tweb: claim sweep failed ${name}: ${error.message}`);
      }
    }
  }
  if (removed > 0) console.error(`tweb: swept ${removed} claim files from dead engines`);
}

// The Chrome engine's tabs live in another process, which an exit does not take with it. Quitting is
// held once — long enough to close this engine's tabs, and Chrome too when no other pane uses it —
// then let go. Bounded, because a wedged Chrome must not keep a dead pane's engine alive.
// Every engine a tab started is stopped, not only the pane's own: an Electron pane with one Chrome
// tab has a Chrome to let go of too.
let pageBackendStopped = false;
app.on("will-quit", (event) => {
  if (pageBackendStopped || pageBackend.startedKinds().length === 1) return;
  pageBackendStopped = true;
  event.preventDefault();
  const done = () => app.quit();
  const timer = setTimeout(done, 3000);
  pageBackend.stopAll().finally(() => {
    clearTimeout(timer);
    done();
  });
});

app.on("window-all-closed", () => {
  // A floating viewer is a real BrowserWindow, so closing it fires window-all-closed.
  // But the offscreen tab window is still alive — quitting here takes down the
  // whole process including Ghostty. Only quit when no non-display window remains.
  const liveWindows = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && !isDisplayWindow(w));
  if (!quitting && liveWindows.length === 0) app.quit();
});

// Every step guarded, and every failure logged. A throw out of this listener is not contained by
// anything: Electron may cancel the quit outright — an orphaned engine was observed logging "owner
// is gone, quitting" and then living on at ppid=1 with its window up, its image still placed on the
// terminal and its 1.5MB frame file on disk — and where the quit does survive the throw, everything
// after the throwing step is simply skipped, silently. Both were measured. On this Electron the
// second is what reproduces: one dead identifier in the frame-file enumeration cut the teardown
// from 532 bytes to 413, so `terminalCleanup`, all ten image deletes and the title restore never
// ran, with nothing in the log to say why. A stranded image on a real terminal is invisible from
// inside the process, so the failure is logged rather than swallowed. The steps are independent
// effects on different surfaces, so each is attempted whether or not the one before it worked; see
// `teardown.cjs`.
let teardownRan = false;
app.on("before-quit", () => {
  // Once. The Chrome engine holds the quit in `will-quit` and quits again, which raises this a
  // second time; the teardown has already written its deletes and must not write them twice.
  if (teardownRan) return;
  teardownRan = true;
  runTeardown([
    ["agent server", () => {
      if (agentServer) {
        agentServer.close();
        agentServer = null;
      }
    }],
    // A clean exit hands audio back immediately rather than making the survivors wait out
    // the TTL. The TTL is what covers the exit that is not clean.
    ["audio claim", () => {
      if (audioTimer) {
        clearInterval(audioTimer);
        audioTimer = null;
      }
      clearAudioClaim();
    }],
    ["watchdog timers", () => {
      if (hiddenWindowWatchdog) {
        clearInterval(hiddenWindowWatchdog);
        hiddenWindowWatchdog = null;
      }
    }],
    // Every pane's, not the first one's.
    ["window session", () => {
      forEachPane(() => settleWindowSession());
    }],
    ["graphics worker", () => {
      quitting = true;
      void gfxWorker.terminate();
    }],
    // Per pane: each has its own pending frame, its own tabs still painting, and its own image on
    // the terminal. Running this once for the first pane would leave every other pane's image drawn
    // over the terminal after the engine is gone — the four-hour stale-page failure, N-1 times over.
    // Guarded per pane and per surface for the same reason it is per pane: one pane whose window is
    // already destroyed must not take the remaining panes' images down with it.
    ["panes", () => forEachPane((record) => {
      const label = `pane ${record?.imageId ?? "?"}`;
      runTeardown([
        [`${label} pending frame`, () => {
          inputState().clicks.reset();
          if (currentFrames().pendingFrameTimer) {
            clearTimeout(currentFrames().pendingFrameTimer);
            currentFrames().pendingFrameTimer = null;
            currentFrames().pendingFrame = null;
          }
          currentFrames().pendingGfxFrame = null;
          if (debugLogging && currentFrames().droppedGfxFrames > 0) {
            console.error(
              `tweb: dropped ${currentFrames().droppedGfxFrames} superseded graphics frames`);
          }
        }],
        [`${label} frame files`, cleanupFrameFiles],
        [`${label} shm frames`, cleanupShmFrames],
        [`${label} stop painting`, () => {
          for (const tab of currentWindows().tabs) {
            if (!tab.isDestroyed()) tab.webContents.stopPainting();
          }
        }],
        [`${label} terminal`, () => terminalCleanup()],
        // Each pane's image is placed on the clients watching THAT pane's window, which after the
        // move to per-pane visibility state are a different set per pane.
        [`${label} client images`, () => {
          for (const tty of vis().clientTtys) deleteImageFromClientTty(tty);
        }],
      ]);
    })],
    ["tmux passthrough", () => restoreTmuxPassthroughClients()],
    ["edit flag", () => setEditFlagFile(false)],
    ["pane title", restorePaneTitle],
  ]);
});

// Delete the image on process exit too (safety net). Guarded for the same reason as `before-quit`:
// this is the handler that runs when the quit path did not, so a throw out of its first step is a
// backstop that fails exactly when it is needed. It was — the enumeration it shares with the quit
// path threw the same ReferenceError, so the net had the same hole as the thing it was catching.
process.on("exit", () => {
  runTeardown([
    ["exit frame files", cleanupFrameFiles],
    ["exit shm frames", cleanupShmFrames],
    // The delete that takes each pane's image off the terminal. An exit handler cannot await, so
    // this only works because every pane writer has a synchronous sink — see `fdSink`. Give a
    // writer an async sink and these deletes are dropped, stranding the images.
    // The record is already in hand, so the delete is written in that pane's scope: `writeGfx` picks
    // the writer from the ambient pane, and unscoped it would address every pane's delete to the
    // first one — leaving N-1 images on the terminal, which is precisely what this handler is for.
    ["exit image deletes", () => runTeardown(paneRegistry.list().map((record) => [
      `exit image ${record.imageId}`,
      () => withPaneScope(record, () => writeGfx(`a=d,d=I,i=${record.imageId}`, "")),
    ]))],
  ]);
});
