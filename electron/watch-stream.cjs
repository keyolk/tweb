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

// The rate caps whole frames. A patch (see PATCH_MAX_AREA) goes as soon as it is painted: it is
// a few KB, and it is what a key's echo is, so pacing it would put the rate back into the latency.
// A whole frame is 200KB-2MB of PNG and seconds of encode at this rate's top, so it is paced.
const DEFAULT_FPS = 10;
const MAX_FPS = 30;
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

// A watcher's screen, as the viewer reports it: the cells it has for the page and their pixels.
// Anything else (a missing field, a negative or absurd size) is no screen, and the pane keeps its own.
function watchView(view) {
  const cols = Number(view?.cols);
  const rows = Number(view?.rows);
  const width = Number(view?.width);
  const height = Number(view?.height);
  const cells = (n) => Number.isInteger(n) && n >= 1 && n <= 2000;
  const pixels = (n) => Number.isFinite(n) && n >= 1 && n <= 50_000;
  if (!cells(cols) || !cells(rows) || !pixels(width) || !pixels(height)) return null;
  return { cols, rows, width, height };
}

// The viewport a pane takes while a person watches it: the screen of the watcher holding control,
// else of whoever attached or resized last. A person who attached on purpose is the one looking,
// so the page is laid out for their screen rather than shrunk from the agent pane's shape.
//
// The page is laid out at the watcher's own pixels whenever its cells are no wider than the pane's
// (`cellPixels`): the frame is then exactly what the viewer draws, with no resize here and with
// dirty rectangles that map 1:1 onto the viewer's image, so patches work. A Retina laptop pane is
// that case (about 10 device pixels a cell against the workspace pane's 16): the page reads as it
// does in the person's own tweb pane. Wider cells than the pane's (a scale-1 engine watched from a
// high-DPI screen) would lay the page out at twice the CSS width and read as 50%, so those keep the
// pane's cell width, and only the height follows the watcher's aspect.
function personViewport(watchers, controlToken, cellPixels) {
  let chosen = null;
  for (const watcher of watchers || []) {
    if (!watcher?.view) continue;
    if (controlToken && watcher.token === controlToken) {
      chosen = watcher;
      break;
    }
    if (!chosen || (watcher.viewAt || 0) > (chosen.viewAt || 0)) chosen = watcher;
  }
  if (!chosen) return null;
  const { cols, rows, width, height } = chosen.view;
  if (width / cols <= cellPixels) return { cols, rows, width, height };
  const pixelWidth = Math.max(2, Math.round(cols * cellPixels));
  return { cols, rows, width: pixelWidth, height: Math.max(2, Math.round(pixelWidth * height / width)) };
}

// Patches: a watcher whose viewer can edit its image in place (`patches: true`) is sent only the
// part of the page that changed, cut from the paint's dirty rectangle. A whole frame is a PNG of
// every pixel, and its encode is the slow step of a watch: 400ms p50 for 2560x1312 on a loaded
// workspace (#325), so a key's echo waited on it. A caret or a hint label is a few KB.
//
// Damage larger than this share of the frame goes as a whole frame: the encode saved is small,
// and the viewer replaces its image rather than editing most of it.
const PATCH_MAX_AREA = 0.4;
const FULL_DAMAGE = "full";

function rectOf(dirty) {
  const x = Math.floor(Number(dirty?.x));
  const y = Math.floor(Number(dirty?.y));
  const width = Math.ceil(Number(dirty?.width));
  const height = Math.ceil(Number(dirty?.height));
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

/// The damage still to send after another paint's dirty rectangle: their bounding box, or
/// FULL_DAMAGE when either is unknown. A paint with no dirty rectangle may have changed anything.
function addDamage(damage, dirty) {
  if (damage === FULL_DAMAGE) return FULL_DAMAGE;
  const next = rectOf(dirty);
  if (!next) return FULL_DAMAGE;
  if (!damage) return next;
  const left = Math.min(damage.x, next.x);
  const top = Math.min(damage.y, next.y);
  const right = Math.max(damage.x + damage.width, next.x + next.width);
  const bottom = Math.max(damage.y + damage.height, next.y + next.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/// The rectangle to send as a patch, clipped to the frame, or null for a whole frame. `base` is the
/// size of the image the viewer holds; a patch only edits an image of the frame's own size.
function patchRect(damage, frameSize, base) {
  if (!damage || damage === FULL_DAMAGE || !base) return null;
  const { width, height } = frameSize || {};
  if (!(width > 0 && height > 0) || base.width !== width || base.height !== height) return null;
  const left = Math.max(0, damage.x);
  const top = Math.max(0, damage.y);
  const right = Math.min(width, damage.x + damage.width);
  const bottom = Math.min(height, damage.y + damage.height);
  if (right <= left || bottom <= top) return null;
  const rect = { x: left, y: top, width: right - left, height: bottom - top };
  if (rect.width * rect.height > PATCH_MAX_AREA * width * height) return null;
  return rect;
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
  watchView,
  personViewport,
  PATCH_MAX_AREA,
  FULL_DAMAGE,
  addDamage,
  patchRect,
};
