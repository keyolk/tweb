"use strict";

// What `sendInputEvent` calls one agent `press` should turn into.
//
// The agent path (`tweb press Enter --mod shift`) and the real key path — a keystroke
// arriving over the PTY, `dispatchNativeKey` in main.cjs — reach the same page through the
// same Chromium API, and they disagreed on three points. All three were measured against
// the real path on a live pane, typing into an `<input>` and reading `.value` back:
//
//   press i --mod shift    field kept "h"     tmux send-keys h I x -> "hIx"
//   press ArrowLeft        keydown key=""     tmux send-keys Left  -> key="ArrowLeft"
//   press Space            field kept "ab"    tmux send-keys Space -> "ab "
//
// Each is silent: the keydown fires, `press` returns ok, and only the page's state shows
// that nothing happened. The rules below are `dispatchNativeKey`'s, restated for the agent
// path so the two cannot drift again.

// `sendInputEvent`'s keyCode takes Electron Accelerator names, not `KeyboardEvent.key`
// names. The two schemes agree on Enter/Tab/Escape/Home/F5 and disagree on the arrows,
// which Chromium then drops silently — the same defect #13 fixed for the real key path.
// A letter is deliberately absent: "KeyK" reaches the page as key="" keyCode=0 while "k"
// arrives correctly, so only these four are translated.
const ACCELERATOR_KEYS = new Map([
  ["ArrowUp", "Up"], ["ArrowDown", "Down"], ["ArrowLeft", "Left"], ["ArrowRight", "Right"],
]);

// Named keys that insert a character. Chromium fires the keydown for "Space" but inserts
// nothing without a matching char event, and no caller should have to know that pressing
// the space bar is spelled " " here while every other key is spelled by name.
//
// Enter is one too. Chromium runs a form's implicit submission, a textarea's newline and a
// contenteditable's paragraph break off the keypress, not the keydown, so an Enter with no
// char event reached the page as keydown/keyup only: Coupang's search box (a plain
// `<form action="/np/search">`) never searched, on the real key path and on `press Enter`
// alike. A real keyboard sends keydown, keypress '\r', keyup.
const CHAR_FOR_NAMED_KEY = new Map([["Space", " "], ["Enter", "\r"]]);

// Which modifiers suppress text insertion. Control and Meta make the keystroke a shortcut
// rather than typing; Shift and Alt still produce a character. Sending a char event under
// Control would type a literal letter into the field the shortcut was aimed at.
const NON_TEXT_MODIFIERS = new Set(["control", "meta"]);

/// The character a key press inserts, or null when it inserts nothing.
///
/// Shift is applied here because the char event carries the literal text: Chromium already
/// reports `key="I"` on the keydown for `i`+shift, but the char it inserts is whatever this
/// returns, so without the uppercasing the field kept the previous character.
///
/// Only case is derived. A shifted symbol (`shift+1` -> `!`) depends on the keyboard
/// layout, which is not knowable here — callers pass the shifted character directly
/// (`press !`), which already works because a single printable character needs no mapping.
function insertedText(key, modifiers = []) {
  if (modifiers.some((modifier) => NON_TEXT_MODIFIERS.has(modifier))) return null;
  const named = CHAR_FOR_NAMED_KEY.get(key);
  if (named !== undefined) return named;
  if ([...key].length !== 1) return null;
  return modifiers.includes("shift") ? key.toUpperCase() : key;
}

// Modifier spellings accepted inside a chord, mapped to the names `--mod` takes.
const CHORD_MODIFIERS = new Map([
  ["meta", "meta"], ["cmd", "meta"], ["command", "meta"],
  ["control", "control"], ["ctrl", "control"],
  ["alt", "alt"], ["option", "alt"], ["opt", "alt"],
  ["shift", "shift"],
]);

/// The text a key from the terminal inserts when the key report carried none of its own.
///
/// A printable key is its own text; Enter is '\r' (see CHAR_FOR_NAMED_KEY). Control and
/// Meta make it a shortcut, which inserts nothing. Unlike `insertedText`, Shift is not
/// applied: the terminal already reports the shifted character as the key.
function terminalKeyText(key, modifiers = []) {
  if (modifiers.some((modifier) => NON_TEXT_MODIFIERS.has(modifier))) return "";
  if (key === "Enter") return CHAR_FOR_NAMED_KEY.get("Enter");
  return key.length === 1 ? key : "";
}

/// Split a chord like "Meta+k" into its key and modifiers.
///
/// `tweb press Meta+k` is the spelling an agent reaches for first (it is Playwright's), and it
/// used to go out as one key literally named "Meta+k": the page saw a keydown for nothing,
/// `press` answered ok, and Upwind's Cmd-K palette never opened while `press k --mod meta`
/// opened it. A chord is split only when every part before the last is a known modifier, so a
/// lone "+" and a key name that merely contains "+" pass through unchanged. "Shift++" is
/// Shift and "+". Explicit `--mod` values are kept, and a modifier given both ways counts once.
function parseChord(key, modifiers = []) {
  const name = String(key ?? "");
  const mods = [...modifiers];
  if (name.length < 2 || !name.includes("+")) return { key: name, modifiers: mods };
  const plusKey = name.endsWith("++");
  const parts = (plusKey ? name.slice(0, -2) : name).split("+");
  const last = plusKey ? "+" : parts.pop();
  if (!last) return { key: name, modifiers: mods };
  const chordMods = parts.map((part) => CHORD_MODIFIERS.get(part.toLowerCase()));
  if (chordMods.length === 0 || chordMods.some((modifier) => !modifier)) {
    return { key: name, modifiers: mods };
  }
  for (const modifier of chordMods) if (!mods.includes(modifier)) mods.push(modifier);
  return { key: last, modifiers: mods };
}

/// The `sendInputEvent` payloads for one agent `press`, in order.
///
/// Returned as data rather than sent directly so the rules above are testable without a
/// live Chromium: the caller is a `for` loop over this array.
function pressEvents(key, modifiers = []) {
  const name = String(key ?? "");
  if (!name) return [];
  const mods = [...modifiers];
  const keyCode = ACCELERATOR_KEYS.get(name) || name;
  const events = [{ type: "keyDown", keyCode, modifiers: mods }];
  const text = insertedText(name, mods);
  // The char event carries the modifiers too, so a page reading `shiftKey` off the
  // keypress sees the same state the keydown reported.
  if (text !== null) events.push({ type: "char", keyCode: text, modifiers: mods });
  events.push({ type: "keyUp", keyCode, modifiers: mods });
  return events;
}

// Control characters a `type` text can carry that are keys rather than text.
const KEY_FOR_CONTROL_CHAR = new Map([["\n", "Enter"], ["\r", "Enter"], ["\t", "Tab"]]);

// Which characters go out as real keys. Printable ASCII has a key on every layout, so its
// keyDown/char/keyUp is the same thing a typist produces. Everything else (Hangul, emoji, accents)
// has no `keyCode` Chromium would accept, so it keeps `insertText`, which inserts the text
// faithfully but raises no keydown — the best a layout-independent path can do for those.
const isTypableKey = (char) => char.length === 1 && char >= " " && char <= "~";

/// The steps one agent `type` turns into, in order.
///
/// `type` used to be a single `insertText` call: it changed the field's value and raised no
/// keydown, keypress or beforeinput the way typing does, so a page that listens for keys (a
/// search box that debounces on keydown, a canvas app's tool keys) never heard a character.
/// Now each printable ASCII character is a key press, and a run of anything else stays one
/// `insertText`. A step is `{ events, key }` (send the events; `key` names what a pane shortcut
/// must let through) or `{ text }` (insert it).
function typeSteps(text) {
  const steps = [];
  let pending = "";
  const flush = () => {
    if (pending) steps.push({ text: pending });
    pending = "";
  };
  for (const char of String(text ?? "")) {
    const named = KEY_FOR_CONTROL_CHAR.get(char);
    if (named === undefined && !isTypableKey(char)) {
      pending += char;
      continue;
    }
    flush();
    const key = named ?? char;
    steps.push({ events: pressEvents(key, []), key });
  }
  flush();
  return steps;
}

/// Every key name a `typeSteps` result needs a pane shortcut to let through.
function typedKeys(steps) {
  return steps.filter((step) => step.key !== undefined).map((step) => step.key);
}

module.exports = { pressEvents, typeSteps, typedKeys, insertedText, terminalKeyText, parseChord, ACCELERATOR_KEYS };
