"use strict";

// `web.session.carry` in the engine: which cookies go, how the person answers, and what an agent
// may do meanwhile. Design: docs/design/session-carry.md. Pure, so the rules are testable without
// Electron; main.cjs does the reading, the bar and the push.

// How long the bar waits. `reachable` means the person is at the laptop but this pane is not in
// front (another window, or a detached session), so they get a banner and time to switch.
const PRESENT_TIMEOUT_MS = 30_000;
const REACHABLE_TIMEOUT_MS = 60_000;

// Letters a person reads off the bar without confusing them (no i/l/o), lower case so no Shift.
const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz";
const CODE_LENGTH = 2;
// A wrong pair three times ends the question as refused, so guessing through `tmux send-keys`
// (529 pairs) has three tries, not all of them.
const MAX_WRONG = 3;

// What an agent socket may still call while the bar is up. Everything else is refused: input
// would answer the bar, and a screenshot, snapshot or eval would read the code off it.
const PROMPT_ALLOWED_METHODS = new Set(["status", "link"]);
const PROMPT_REFUSAL = "a carry is waiting for the person's answer in this pane";

function newCode(random = Math.random) {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    code += CODE_ALPHABET[Math.floor(random() * CODE_ALPHABET.length) % CODE_ALPHABET.length];
  }
  return code;
}

function validCode(code) {
  return typeof code === "string" && code.length === CODE_LENGTH
    && [...code].every((char) => CODE_ALPHABET.includes(char));
}

function hostOf(entry) {
  return String(entry || "").toLowerCase().replace(/^\./, "");
}

// Whether a cookie's domain falls under an allowed entry: `.example.com` is the domain and every
// subdomain, `example.com` that host alone. Rust's `carry::decide` already checked the entries.
function cookieMatches(cookieDomain, entry) {
  const domain = String(cookieDomain || "").toLowerCase();
  const wanted = String(entry || "").toLowerCase();
  if (!domain || !wanted) return false;
  if (wanted.startsWith(".")) {
    const cookieHost = hostOf(domain);
    const base = wanted.slice(1);
    return cookieHost === base || cookieHost.endsWith(`.${base}`);
  }
  // A domain cookie would authorize subdomains beyond an exact-host entry.
  return domain === wanted;
}

// The `cookies.set` details for one carried cookie.
//
// No `expirationDate`: on the workspace the cookie is a session cookie and goes when that engine
// does. The workspace has no keyring, so a persistent cookie would sit in its profile readable by
// anyone who can read the file (Chromium's fallback key is a constant).
function importDetails(cookie) {
  const host = hostOf(cookie.domain);
  const details = {
    url: `${cookie.secure ? "https" : "http"}://${host}${cookie.path || "/"}`,
    name: cookie.name,
    value: cookie.value,
    path: cookie.path || "/",
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
  };
  if (cookie.sameSite && cookie.sameSite !== "unspecified") details.sameSite = cookie.sameSite;
  // A host-only cookie is set without a domain, so it stays host-only there too.
  if (!cookie.hostOnly && String(cookie.domain || "").startsWith(".")) details.domain = cookie.domain;
  return details;
}

// The cookies to carry for the allowed entries, deduplicated by (domain, path, name). A
// partitioned (CHIPS) cookie is counted and left behind: its partition is another site's.
function selectCookies(cookies, entries) {
  const seen = new Set();
  const carry = [];
  let skipped = 0;
  for (const cookie of cookies || []) {
    if (!cookie || typeof cookie.name !== "string") continue;
    if (!entries.some((entry) => cookieMatches(cookie.domain, entry))) continue;
    const key = `${cookie.domain}\u0000${cookie.path}\u0000${cookie.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (cookie.partitionKey) {
      skipped += 1;
      continue;
    }
    carry.push(importDetails(cookie));
  }
  return { carry, skipped };
}

// What to do for an agent's request, by `presence.py`'s `human` (§4.2 escalation): ask, ask and
// ring a banner, or refuse at once rather than show a bar nobody sees.
function presencePlan(human) {
  if (human === "present") return { ask: true, banner: false, timeoutMs: PRESENT_TIMEOUT_MS };
  if (human === "absent") return { ask: false, banner: false, timeoutMs: 0 };
  // `reachable`, and anything presence could not say: a banner costs one notification, a refusal
  // costs the agent its sign-in.
  return { ask: true, banner: true, timeoutMs: REACHABLE_TIMEOUT_MS };
}

// One key the person typed while the bar is up, as the next state. Only keys from the pane's tty
// reach this (main.cjs `dispatchNamedKey`); the agent socket is refused before it gets here.
function answerKey(state, key) {
  if (key === "Escape" || key === "ctrl-c") return { ...state, outcome: "refused" };
  if (typeof key !== "string" || key.length !== 1) return state;
  const typed = (state.typed + key.toLowerCase()).slice(-CODE_LENGTH);
  if (typed.length < CODE_LENGTH) return { ...state, typed };
  if (typed === state.code) return { ...state, typed, outcome: "confirmed" };
  const wrong = state.wrong + 1;
  return { ...state, typed: "", wrong, outcome: wrong >= MAX_WRONG ? "refused" : null };
}

function newPrompt(code) {
  return { code, typed: "", wrong: 0, outcome: null };
}

function promptText({ domains, count, workspace, code, secondsLeft, requester, grantSeconds = 0 }) {
  const who = requester === "agent" ? "an agent asks: " : "";
  // A grant request says so on the bar: the same two letters then allow every carry of these
  // domains to this workspace for that long, and the person has to know that before typing them.
  const allow = grantSeconds > 0 ? `allow this and the next ${formatDuration(grantSeconds)} of carries` : "allow";
  return `${who}carry ${count} cookie${count === 1 ? "" : "s"} (${domains.join(", ")}) → ${workspace}`
    + ` · type ${code} to ${allow}, Esc to refuse · ${secondsLeft}s`;
}

// --- Grants: one confirmation that covers later carries ----------------------------------------
//
// A carry asks the person every time, which an agent working alone cannot get through: the bar
// waits 30 seconds for a person who may be at another window. A grant is the person's answer
// given once for a while: confirmed on the same bar, it lets carries of the same domains to the
// same workspace go without a bar until it expires.
//
// Grants live in the laptop engine's memory and nowhere else. A file would be a new thing on disk
// that turns an agent's request into a carry without the person, readable and writable by anything
// running as the user; memory dies with the engine, as the carried cookies die with the workspace
// engine. Only the bar creates one, and only a key from the pane's tty answers the bar.

// The longest grant: a working day. Past it the person is asked again.
const GRANT_MAX_SECONDS = 12 * 60 * 60;

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s % 3600 === 0 && s >= 3600) return `${s / 3600}h`;
  if (s % 60 === 0 && s >= 60) return `${s / 60}m`;
  return `${s}s`;
}

// A requested grant length, in whole seconds: 0 for none, an error past the cap. The CLI checks
// the same cap; this is the check that holds when something else sends the request.
function grantSeconds(value) {
  if (value === undefined || value === null || value === 0) return 0;
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < 0) throw new Error("a grant is a whole number of seconds");
  if (seconds > GRANT_MAX_SECONDS) throw new Error(`a grant lasts at most ${formatDuration(GRANT_MAX_SECONDS)}`);
  return seconds;
}

function grantDomains(domains) {
  return [...new Set((domains || []).map((domain) => String(domain).trim().toLowerCase()))].sort();
}

function liveGrants(grants, now) {
  return (grants || []).filter((grant) => grant.expiresAt > now);
}

// The grant that covers a carry of `domains` to `workspace` now, or null. Every requested domain
// has to be in the grant: a grant for `.airbusan.com` says nothing about a request that adds
// another site, however the request is worded.
function grantCovers(grants, workspace, domains, now) {
  const wanted = grantDomains(domains);
  if (!wanted.length) return null;
  return liveGrants(grants, now).find((grant) => grant.workspace === workspace
    && wanted.every((domain) => grant.domains.includes(domain))) || null;
}

// The grants after the person confirmed one: a grant for the same workspace and domains is
// replaced, not stacked, so the list and its expiry say what the person last chose.
function addGrant(grants, workspace, domains, seconds, now) {
  const granted = { workspace, domains: grantDomains(domains), grantedAt: now, expiresAt: now + seconds * 1000 };
  const key = granted.domains.join(",");
  const kept = liveGrants(grants, now).filter((grant) => !(grant.workspace === workspace && grant.domains.join(",") === key));
  return { grants: [...kept, granted], grant: granted };
}

// Revokes every grant for `workspace`, or every grant when it is empty.
function revokeGrants(grants, workspace, now) {
  const live = liveGrants(grants, now);
  const kept = workspace ? live.filter((grant) => grant.workspace !== workspace) : [];
  return { grants: kept, revoked: live.length - kept.length };
}

// What `tweb session grants` shows: no values ever lived here, only names and times.
function grantSummary(grants, now) {
  return liveGrants(grants, now).map((grant) => ({
    workspace: grant.workspace,
    domains: grant.domains,
    secondsLeft: Math.ceil((grant.expiresAt - now) / 1000),
  }));
}

// The `cookies.set` details the workspace engine accepts from a carried list: the fields §2.3
// names and nothing else, so an `expirationDate` (or anything a newer laptop adds) never makes a
// cookie persistent on a machine with no keyring.
const IMPORT_FIELDS = ["url", "name", "value", "domain", "path", "secure", "httpOnly", "sameSite"];
const SAME_SITE = new Set(["no_restriction", "lax", "strict"]);

function importableDetails(cookie) {
  if (!cookie || typeof cookie !== "object") return null;
  if (typeof cookie.url !== "string" || !/^https?:\/\//.test(cookie.url)) return null;
  if (typeof cookie.name !== "string" || typeof cookie.value !== "string") return null;
  const details = {};
  for (const field of IMPORT_FIELDS) {
    if (cookie[field] === undefined || cookie[field] === null) continue;
    details[field] = cookie[field];
  }
  if (details.sameSite !== undefined && !SAME_SITE.has(details.sameSite)) delete details.sameSite;
  for (const flag of ["secure", "httpOnly"]) if (flag in details) details[flag] = Boolean(details[flag]);
  return details;
}

function refusesDuringPrompt(method, prompt) {
  return Boolean(prompt) && !PROMPT_ALLOWED_METHODS.has(method);
}

function importCounts(reply, count) {
  const { imported, failed } = reply;
  if (!Number.isSafeInteger(imported) || imported < 0 ||
      !Number.isSafeInteger(failed) || failed < 0 || imported + failed !== count) {
    throw new Error("the workspace reported invalid import counts");
  }
  return { imported, failed, ok: failed === 0 };
}

module.exports = {
  PRESENT_TIMEOUT_MS,
  REACHABLE_TIMEOUT_MS,
  CODE_ALPHABET,
  MAX_WRONG,
  PROMPT_REFUSAL,
  newCode,
  validCode,
  cookieMatches,
  importDetails,
  selectCookies,
  presencePlan,
  answerKey,
  newPrompt,
  promptText,
  refusesDuringPrompt,
  importableDetails,
  importCounts,
  GRANT_MAX_SECONDS,
  formatDuration,
  grantSeconds,
  grantCovers,
  addGrant,
  revokeGrants,
  grantSummary,
};
