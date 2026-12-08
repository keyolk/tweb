"use strict";

// Which tabs to silence so that the tab the person is looking at is the one heard.
//
// Asked 2026-12-09: with twenty-odd panes open, a background YouTube tab kept playing under
// whatever the person was watching. The rule here:
//
//   1. A tab the person is looking at (the active tab of a visible pane) that makes sound takes
//      the speakers: every other tab making sound is muted.
//   2. While that tab is making sound, any other tab that starts is muted too. A page starting
//      playback is not consent to talk over the one being watched.
//   3. A muted tab gets its sound back when the person goes to it (it becomes viewed) or presses
//      `ga` there. Nothing is unmuted on its own when the watched tab goes quiet: mute, never
//      pause, and taking sound back is the person's move.
//
// A muted tab still reports whether it would be audible (Electron's `isCurrentlyAudible()` stays
// true under `setAudioMuted`; the Chrome and WebKit probes count what TWeb muted), so rule 1 can
// see that a tab being returned to is playing.
//
// Keys are opaque: main.cjs passes the tab objects themselves.

/**
 * One settle pass.
 *
 * `entries` is every tab in this engine, `{ key, viewed, audible }`. `owner` is the tab holding
 * the speakers, `muted` the tabs this rule silenced, `viewed` and `audible` the tabs that were
 * viewed and audible on the previous pass. `force` is a tab the person explicitly gave the
 * speakers to (`ga`).
 *
 * Returns the next `{ owner, muted, viewed, audible }` and `took`, the tab that took the speakers
 * on this pass (null if none), so the caller can claim them from other engines too.
 */
function settleAudioFocus({
  entries, owner = null, muted = new Set(), viewed = new Set(), audible = new Set(), force = null,
}) {
  const present = new Set(entries.map((entry) => entry.key));
  const nextMuted = new Set([...muted].filter((key) => present.has(key)));
  let nextOwner = present.has(owner) ? owner : null;
  const nowViewed = new Set(entries.filter((entry) => entry.viewed).map((entry) => entry.key));
  const nowAudible = new Set(entries.filter((entry) => entry.audible).map((entry) => entry.key));

  // Going to a tab gives it its sound back. Only on arriving: two visible panes both playing
  // would otherwise unmute each other on every pass and trade the speakers back and forth.
  for (const key of nowViewed) {
    if (!viewed.has(key)) nextMuted.delete(key);
  }

  let took = null;
  if (force != null && present.has(force)) {
    took = force;
  } else {
    // A watched tab takes the speakers when it is arrived at playing, when it starts playing, or
    // when it plays unmuted and is not the owner yet. The first two hold even for the owner: a
    // per-pane engine whose speakers another engine took still names its own tab as owner, and
    // taking again is what claims them back across engines.
    const taker = entries.find((entry) => entry.viewed && entry.audible
      && (!viewed.has(entry.key) || !audible.has(entry.key)
        || (!nextMuted.has(entry.key) && entry.key !== nextOwner)));
    if (taker) took = taker.key;
  }

  if (took != null) {
    nextOwner = took;
    nextMuted.delete(took);
    for (const entry of entries) {
      if (entry.key !== took && entry.audible) nextMuted.add(entry.key);
    }
  } else if (nextOwner != null) {
    const ownerEntry = entries.find((entry) => entry.key === nextOwner);
    if (ownerEntry?.audible && !nextMuted.has(nextOwner)) {
      for (const entry of entries) {
        if (entry.key !== nextOwner && !entry.viewed && entry.audible) nextMuted.add(entry.key);
      }
    }
  }

  return { owner: nextOwner, muted: nextMuted, viewed: nowViewed, audible: nowAudible, took };
}

module.exports = { settleAudioFocus };
