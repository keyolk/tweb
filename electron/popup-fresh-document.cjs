"use strict";

// Which opener-kept popups must load their first page over a document of their own.
//
// WHY. Under Electron 43 an offscreen popup that keeps its opener and loads a page on the
// opener's site never paints: `innerWidth`/`innerHeight` read 0, `paint` never fires and
// `capturePage()` is empty, for as long as that first document lives. Measured in plain Electron
// 43.2.0, no tweb code: `window.open('/p', 'pw', 'width=400,height=600')` from an offscreen window
// gives the popup 0x0. The same popup on another site paints at full size, and so does a
// `noopener` one. The window it lives in has the right size all along (`getContentSize()` is the
// pane's), and nothing done to the window reaches the renderer: setContentSize, setBounds,
// invalidate, startPainting, showInactive, setFrameRate, enableDeviceEmulation, `show: true`,
// `sandbox: false`. CDP `Emulation.setDeviceMetricsOverride` fixes `innerWidth` and
// `capturePage()` but still produces no `paint` event, and the pane draws from `paint`.
//
// A popup starts on an initial empty document created inside the opener's renderer. A same-site
// first page commits into that same document's frame, so it keeps the widget Chromium made in
// the opener's process, which the offscreen view never sizes. A cross-site page swaps process
// and gets a widget of its own, which is why only same-site popups break. Any later
// cross-document navigation also gets a fresh widget: a `reload()` paints at full size with
// `window.opener` still set. Loading the page straight from the initial document does not help
// (measured: still 0x0) — the document it leaves must be a real one.
//
// So the popup's first navigation is stopped, `about:blank` is committed, and the same URL is
// loaded from there with the same referrer. The page is fetched once, not twice: Naver Pay's
// password keypad carries a `sessionKey` in its URL, and a second fetch of it is a risk a reload
// would take. Measured in plain Electron: one GET, 800x500, one paint, and a `postMessage` to
// the opener arrives.
//
// What this does not cover. A popup whose first page is a POST (the request body cannot be
// replayed from here), and `window.open('')` followed by a navigation the opener starts later
// (a form posted into the popup's name, say): those go through the old path and stay blank.

/// `scheme://host` reduced to what decides a shared renderer: the scheme and the host's last two
/// labels. Chromium groups by registrable domain (eTLD+1), which needs the public suffix list;
/// two hosts with the same registrable domain always share their last two labels, so this can
/// only call two different sites the same (`a.co.kr`, `b.co.kr`), never the reverse. Being wrong
/// that way costs a fresh document a popup did not need, not a blank popup.
function looseSite(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return null;
  const ip = /^[\d.]+$/.test(host) || host.includes(":");
  const labels = host.split(".").filter(Boolean);
  const site = ip || labels.length <= 2 ? host : labels.slice(-2).join(".");
  return `${parsed.protocol}//${site}`;
}

/// True when the popup `details` from `did-create-window` describe must load its first page over
/// a fresh document. The opener's location comes from the referrer: a page that sends none is
/// treated as same-site, for the reason `looseSite` errs the same way.
function popupNeedsFreshDocument({ url, referrer, postBody } = {}) {
  if (!/^https?:/i.test(String(url || ""))) return false;
  if (postBody) return false;
  const opener = looseSite(referrer && referrer.url);
  return opener === null || opener === looseSite(url);
}

/// Runs `load` until it resolves, waiting a little longer after each failure, and rethrows the
/// last error once `attempts` retries are spent or `gone()` says the tab is closed.
///
/// WHY. The `about:blank` load issued after the popup's first navigation was stopped fails with
/// ERR_FAILED when it starts before the renderer has dropped the navigation it was told to
/// cancel. Measured in plain Electron 43.2.0, issued straight from the handler it failed 3/3; on
/// `did-stop-loading`, which fires at once, 5/6 and 4/6; 50 ms later 3/3. No event marks the
/// moment, so the load is retried: 8/8 popups painted, never needing more than one retry.
async function retryLoad(load, { attempts = 8, stepMs = 50, wait = defaultWait, gone = () => false } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await load();
    } catch (error) {
      if (attempt >= attempts || gone()) throw error;
      await wait(stepMs * (attempt + 1));
    }
  }
}

function defaultWait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { looseSite, popupNeedsFreshDocument, retryLoad };
