"use strict";

// `tweb watch`: a person on another machine looks at the page an agent is driving here.
//
// The watcher does not receive this pane's terminal output. That output is escape sequences
// placed for THIS pane's tty: its cell size, its tmux, its anchor. Relaying it to a laptop meant
// re-wrapping it for every tmux on the way and correcting every absolute address, which is what
// #321 had to do for one nested tmux. A watcher gets the page instead: PNG frames of the active
// tab, scaled to fit the watcher's own pane. The laptop's tweb draws them with its own terminal's
// rules, so whatever tmux it runs in is its business.
//
// Pure, so the pacing and sizing rules are testable without Electron.

// Frames are a view, not the agent's working surface, so the rate is capped low. The link a watch
// crosses (a warren gateway) carries ~6MB/s, and a 1280-wide page PNG is 200-700KB.
const DEFAULT_FPS = 4;
const MAX_FPS = 15;
// A watch connection whose socket has this much unsent data skips frames until it drains. The
// newest frame is kept, so a slow link shows the page late, never a backlog of old ones.
const BACKLOG_BYTES = 2 * 1024 * 1024;
// The surface hold a watch keeps open is renewed on this cadence, well inside the hold's TTL, so a
// watch longer than the TTL is not reported as a leaked hold. The TTL still collapses the surface
// if this engine stops renewing it.
const HOLD_TTL_MS = 30_000;
const HOLD_RENEW_MS = 10_000;

function clampFps(value) {
  const fps = Number(value);
  if (!Number.isFinite(fps) || fps <= 0) return DEFAULT_FPS;
  return Math.min(MAX_FPS, Math.max(1, Math.round(fps)));
}

/// The largest size with `size`'s aspect that fits in `max`, never larger than `size` itself: a
/// watcher on a big screen gets the page's own pixels, not an upscaled copy of them.
function fitWithin(size, max) {
  const width = Math.max(1, Math.round(size?.width || 0));
  const height = Math.max(1, Math.round(size?.height || 0));
  const maxWidth = Number(max?.maxWidth) > 0 ? Number(max.maxWidth) : width;
  const maxHeight = Number(max?.maxHeight) > 0 ? Number(max.maxHeight) : height;
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

/// Milliseconds until a frame may go, given when the last one went. 0 means now.
function sendDelay(now, lastSentAt, fps) {
  if (!lastSentAt) return 0;
  const interval = 1000 / clampFps(fps);
  return Math.max(0, Math.ceil(lastSentAt + interval - now));
}

/// A window point for a watcher's click, from the fraction of the frame it landed on. Fractions,
/// not pixels: the watcher's frame is scaled, and only this side knows the window's own size.
function windowPoint(fraction, contentSize) {
  const clamp = (value) => Math.min(1, Math.max(0, Number(value) || 0));
  const [width, height] = contentSize || [0, 0];
  return {
    x: Math.round(clamp(fraction?.fx) * Math.max(0, width - 1)),
    y: Math.round(clamp(fraction?.fy) * Math.max(0, height - 1)),
  };
}

// The agent commands that change the page or type into it. While a person holds control through a
// watch, these are refused: the person is in the middle of something (a sign-in, a form) and an
// agent click landing between their keystrokes is the collision the takeover exists to prevent.
// Reading the page (snapshot, text, eval, screenshot) stays allowed, so the agent can see what the
// person did.
const AGENT_INPUT_METHODS = new Set([
  "act", "press", "type", "navigate", "back", "forward", "reload",
  "tab", "tab-new", "tab-close", "action-target",
]);

function refusesAgentInput(method, control) {
  return Boolean(control) && AGENT_INPUT_METHODS.has(method);
}

const HUMAN_CONTROL_MESSAGE =
  "a person has control of this pane through `tweb watch`; wait until they release it";

// Whether a paint shows the surface as it is laid out now, so a watcher may be sent it.
//
// A watch restores a hidden pane's collapsed surface (width x 1, surface-policy.cjs) and asks for a
// paint at the same moment. The first paint can still be the collapsed strip: watching a hidden
// workspace pane, the viewer's first image was placed one row tall (`c=160,r=1`), a band across the
// pane until the next frame replaced it. A paint whose aspect differs from the window's content
// size is one from before a resize, and the paint after the resize follows on its own.
function paintMatchesSurface(imageSize, contentSize) {
  const [contentWidth, contentHeight] = contentSize || [];
  const { width, height } = imageSize || {};
  if (!(width > 0 && height > 0 && contentWidth > 0 && contentHeight > 1)) return false;
  const want = contentWidth / contentHeight;
  return Math.abs(width / height - want) / want <= 0.02;
}

module.exports = {
  DEFAULT_FPS,
  MAX_FPS,
  BACKLOG_BYTES,
  HOLD_TTL_MS,
  HOLD_RENEW_MS,
  AGENT_INPUT_METHODS,
  HUMAN_CONTROL_MESSAGE,
  clampFps,
  fitWithin,
  sendDelay,
  windowPoint,
  refusesAgentInput,
  paintMatchesSurface,
};
