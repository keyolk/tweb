"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const carry = require("./carry.cjs");

test("cookies under an allowed entry are chosen; others are not", () => {
  assert.equal(carry.cookieMatches(".airbusan.com", ".airbusan.com"), true);
  assert.equal(carry.cookieMatches("www.airbusan.com", ".airbusan.com"), true);
  assert.equal(carry.cookieMatches("airbusan.com", ".airbusan.com"), true);
  assert.equal(carry.cookieMatches("evilairbusan.com", ".airbusan.com"), false);
  assert.equal(carry.cookieMatches("www.example.com", "example.com"), false);
  assert.equal(carry.cookieMatches(".example.com", "example.com"), false);
  assert.equal(carry.cookieMatches("example.com", "example.com"), true);
});

test("a carried cookie loses its expiry and keeps its scope", () => {
  const details = carry.importDetails({
    domain: ".carry-test.example", path: "/a", name: "sid", value: "v", secure: true, httpOnly: true,
    sameSite: "lax", expirationDate: 1999999999, hostOnly: false,
  });
  assert.deepEqual(details, {
    url: "https://carry-test.example/a", name: "sid", value: "v", path: "/a", secure: true, httpOnly: true,
    sameSite: "lax", domain: ".carry-test.example",
  });
  const hostOnly = carry.importDetails({ domain: "carry-test.example", path: "/", name: "h", value: "v", hostOnly: true });
  assert.equal(hostOnly.domain, undefined);
  assert.equal(hostOnly.url, "http://carry-test.example/");
  assert.equal("expirationDate" in hostOnly, false);
});

test("partitioned cookies are counted and left behind, duplicates once", () => {
  const cookies = [
    { domain: ".carry-test.example", path: "/", name: "a", value: "1" },
    { domain: ".carry-test.example", path: "/", name: "a", value: "1" },
    { domain: ".carry-test.example", path: "/", name: "p", value: "2", partitionKey: { topLevelSite: "https://x" } },
    { domain: ".other.example", path: "/", name: "o", value: "3" },
  ];
  const { carry: chosen, skipped } = carry.selectCookies(cookies, [".carry-test.example"]);
  assert.deepEqual(chosen.map((c) => c.name), ["a"]);
  assert.equal(skipped, 1);
});

test("presence decides between asking, asking with a banner, and refusing", () => {
  assert.deepEqual(carry.presencePlan("present"), { ask: true, banner: false, timeoutMs: 30_000 });
  assert.deepEqual(carry.presencePlan("reachable"), { ask: true, banner: true, timeoutMs: 60_000 });
  assert.deepEqual(carry.presencePlan("absent"), { ask: false, banner: false, timeoutMs: 0 });
  assert.equal(carry.presencePlan(undefined).banner, true);
});

test("the bar confirms on the code, refuses on Escape or three wrong pairs", () => {
  let state = carry.newPrompt("kq");
  state = carry.answerKey(state, "k");
  assert.equal(state.outcome, null);
  state = carry.answerKey(state, "Q");
  assert.equal(state.outcome, "confirmed");

  assert.equal(carry.answerKey(carry.newPrompt("kq"), "Escape").outcome, "refused");
  let wrong = carry.newPrompt("kq");
  for (const key of ["a", "b", "c", "d"]) wrong = carry.answerKey(wrong, key);
  assert.equal(wrong.outcome, null);
  assert.equal(wrong.wrong, 2);
  wrong = carry.answerKey(carry.answerKey(wrong, "e"), "f");
  assert.equal(wrong.outcome, "refused");
  // Named keys other than Escape do nothing.
  assert.equal(carry.answerKey(carry.newPrompt("kq"), "Enter").typed, "");
});

test("codes come from the unambiguous alphabet", () => {
  for (let i = 0; i < 200; i += 1) {
    const code = carry.newCode();
    assert.match(code, /^[abcdefghjkmnpqrstuvwxyz]{2}$/);
    assert.equal(carry.validCode(code), true);
  }
  for (const bad of ["", "k", "kqq", "KQ", "il", null]) assert.equal(carry.validCode(bad), false, String(bad));
});

test("while the bar is up only status answers an agent", () => {
  const prompt = carry.newPrompt("kq");
  for (const method of ["press", "type", "act", "screenshot", "snapshot", "eval", "navigate", "carry"]) {
    assert.equal(carry.refusesDuringPrompt(method, prompt), true, method);
  }
  assert.equal(carry.refusesDuringPrompt("status", prompt), false);
  assert.equal(carry.refusesDuringPrompt("press", null), false);
});

test("only a complete import is successful", () => {
  assert.deepEqual(carry.importCounts({ imported: 3, failed: 0 }, 3), { imported: 3, failed: 0, ok: true });
  assert.deepEqual(carry.importCounts({ imported: 2, failed: 1 }, 3), { imported: 2, failed: 1, ok: false });
  assert.deepEqual(carry.importCounts({ imported: 0, failed: 3 }, 3), { imported: 0, failed: 3, ok: false });
  assert.throws(() => carry.importCounts({ imported: 0, failed: 0 }, 3), /invalid import counts/);
});

test("the workspace keeps only the carried fields, so no cookie becomes persistent", () => {
  const details = carry.importableDetails({
    url: "https://carry-test.example/", name: "sid", value: "v", domain: ".carry-test.example", path: "/",
    secure: 1, httpOnly: true, sameSite: "lax", expirationDate: 1999999999, partitionKey: { topLevelSite: "x" },
  });
  assert.deepEqual(details, {
    url: "https://carry-test.example/", name: "sid", value: "v", domain: ".carry-test.example", path: "/",
    secure: true, httpOnly: true, sameSite: "lax",
  });
  assert.equal(carry.importableDetails({ url: "file:///etc/passwd", name: "a", value: "b" }), null);
  assert.equal(carry.importableDetails({ url: "https://x.example/", name: "a" }), null);
  assert.equal(carry.importableDetails({ url: "https://x.example/", name: "a", value: "b", sameSite: "bogus" }).sameSite, undefined);
});

test("a grant covers its workspace and a subset of its domains until it expires", () => {
  const now = 1_000_000;
  const { grants, grant } = carry.addGrant([], "default", ["www.airbusan.com", ".AirBusan.com"], 60, now);
  assert.deepEqual(grant.domains, [".airbusan.com", "www.airbusan.com"]);
  assert.equal(grant.expiresAt, now + 60_000);
  assert.equal(carry.grantCovers(grants, "default", [".airbusan.com"], now + 1), grant);
  assert.equal(carry.grantCovers(grants, "default", ["www.airbusan.com", ".airbusan.com"], now + 1), grant);
  // A request that adds a domain is not covered, nor one for another workspace.
  assert.equal(carry.grantCovers(grants, "default", [".airbusan.com", ".example.com"], now + 1), null);
  assert.equal(carry.grantCovers(grants, "other", [".airbusan.com"], now + 1), null);
  assert.equal(carry.grantCovers(grants, "default", [], now + 1), null);
  // Expired at the instant it runs out.
  assert.equal(carry.grantCovers(grants, "default", [".airbusan.com"], now + 60_000), null);
});

test("a second grant for the same domains replaces the first; revoke takes them back", () => {
  const now = 5_000;
  let { grants } = carry.addGrant([], "default", [".a.example"], 60, now);
  ({ grants } = carry.addGrant(grants, "default", [".a.example"], 600, now + 10));
  ({ grants } = carry.addGrant(grants, "other", [".a.example"], 60, now + 10));
  assert.equal(grants.length, 2);
  assert.equal(carry.grantSummary(grants, now + 10).find((g) => g.workspace === "default").secondsLeft, 600);

  const one = carry.revokeGrants(grants, "default", now + 20);
  assert.equal(one.revoked, 1);
  assert.deepEqual(one.grants.map((g) => g.workspace), ["other"]);
  const all = carry.revokeGrants(grants, "", now + 20);
  assert.equal(all.revoked, 2);
  assert.deepEqual(all.grants, []);
  // An expired grant is not counted as revoked: it was already gone.
  assert.equal(carry.revokeGrants(grants, "", now + 10_000_000).revoked, 0);
});

test("a grant length is whole seconds and stops at twelve hours", () => {
  assert.equal(carry.grantSeconds(undefined), 0);
  assert.equal(carry.grantSeconds(null), 0);
  assert.equal(carry.grantSeconds(90), 90);
  assert.equal(carry.grantSeconds(carry.GRANT_MAX_SECONDS), 43_200);
  assert.throws(() => carry.grantSeconds(carry.GRANT_MAX_SECONDS + 1), /at most 12h/);
  assert.throws(() => carry.grantSeconds(-1), /whole number/);
  assert.throws(() => carry.grantSeconds(1.5), /whole number/);
  assert.throws(() => carry.grantSeconds("forever"), /whole number/);
});

test("the bar says when the code also grants later carries", () => {
  const base = { domains: [".airbusan.com"], count: 6, workspace: "default", code: "kq", secondsLeft: 30 };
  assert.match(carry.promptText(base), /type kq to allow, Esc/);
  assert.match(carry.promptText({ ...base, grantSeconds: 43_200 }), /type kq to allow this and the next 12h of carries, Esc/);
  assert.match(carry.promptText({ ...base, grantSeconds: 90 }), /next 90s of carries/);
  assert.equal(carry.formatDuration(1800), "30m");
});
