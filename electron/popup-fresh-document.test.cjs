"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { looseSite, popupNeedsFreshDocument, retryLoad } = require("./popup-fresh-document.cjs");

// The Naver Pay password keypad, as the engine log recorded it: a GET `window.open` with window
// features, from the checkout page on the same registrable domain.
const naver = {
  url: "https://pay.naver.com/authentication/pw/check?hideButton=true&sessionKey=a0af",
  referrer: { url: "https://orders.pay.naver.com/order/checkout/mall/1", policy: "strict-origin-when-cross-origin" },
  disposition: "new-window",
};

test("a same-site popup loads its first page over a fresh document", () => {
  assert.equal(popupNeedsFreshDocument(naver), true);
  // Same origin, as in the local repro.
  assert.equal(popupNeedsFreshDocument({
    url: "http://127.0.0.1:5000/popup.html",
    referrer: { url: "http://127.0.0.1:5000/opener.html" },
  }), true);
});

test("a cross-site popup gets a renderer of its own and is left alone", () => {
  // Measured: 127.0.0.1 -> localhost paints at full size without help.
  assert.equal(popupNeedsFreshDocument({
    url: "http://localhost:5000/popup.html",
    referrer: { url: "http://127.0.0.1:5000/opener.html" },
  }), false);
  assert.equal(popupNeedsFreshDocument({
    url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=x",
    referrer: { url: "https://meet.google.com/" },
  }), true, "google.com is one site: Meet and accounts share a renderer");
  assert.equal(popupNeedsFreshDocument({
    url: "https://accounts.google.com/signin",
    referrer: { url: "https://www.example.org/" },
  }), false);
  // http and https are different sites, so different renderers.
  assert.equal(popupNeedsFreshDocument({
    url: "http://pay.naver.com/x",
    referrer: { url: "https://orders.pay.naver.com/" },
  }), false);
});

test("an opener that sends no referrer is treated as same-site", () => {
  // Wrongly treating it as same-site costs one needless fresh document; the other way is a blank
  // popup.
  assert.equal(popupNeedsFreshDocument({ url: naver.url }), true);
  assert.equal(popupNeedsFreshDocument({ url: naver.url, referrer: { url: "", policy: "no-referrer" } }), true);
});

test("a popup this cannot replay keeps the old path", () => {
  // A body cannot be sent again from the main process.
  assert.equal(popupNeedsFreshDocument({ ...naver, postBody: { data: [], contentType: "x" } }), false);
  // `window.open('')`: the page arrives later through a navigation the opener starts.
  assert.equal(popupNeedsFreshDocument({ url: "about:blank", referrer: naver.referrer }), false);
  assert.equal(popupNeedsFreshDocument({ url: "" }), false);
  assert.equal(popupNeedsFreshDocument({ url: "data:text/html,hi" }), false);
  assert.equal(popupNeedsFreshDocument(), false);
});

test("the loose site never splits one registrable domain", () => {
  assert.equal(looseSite("https://orders.pay.naver.com/a"), "https://naver.com");
  assert.equal(looseSite("https://pay.naver.com/b"), "https://naver.com");
  assert.equal(looseSite("https://naver.com"), "https://naver.com");
  assert.equal(looseSite("HTTPS://Pay.Naver.COM"), "https://naver.com");
  // Hosts that are not domain names compare whole.
  assert.equal(looseSite("http://127.0.0.1:9/x"), "http://127.0.0.1");
  assert.equal(looseSite("http://10.0.0.1/"), "http://10.0.0.1");
  assert.equal(looseSite("http://[::1]:8080/"), "http://::1");
  assert.equal(looseSite("http://localhost:3000/"), "http://localhost");
  assert.equal(looseSite("not a url"), null);
  assert.equal(looseSite(""), null);
});

test("the about:blank load is retried until the cancelled navigation lets go", async () => {
  // The first attempt loses the race with ERR_FAILED; the second lands.
  let calls = 0;
  const waits = [];
  const result = await retryLoad(async () => {
    calls += 1;
    if (calls === 1) throw new Error("ERR_FAILED (-2) loading 'about:blank'");
    return "loaded";
  }, { wait: async (ms) => waits.push(ms) });
  assert.equal(result, "loaded");
  assert.equal(calls, 2);
  assert.deepEqual(waits, [50]);
});

test("the retry gives up, with the last error, once spent or once the tab is gone", async () => {
  let calls = 0;
  const waits = [];
  await assert.rejects(retryLoad(async () => {
    calls += 1;
    throw new Error(`fail ${calls}`);
  }, { attempts: 3, wait: async (ms) => waits.push(ms) }), /fail 4/);
  assert.equal(calls, 4);
  assert.deepEqual(waits, [50, 100, 150]);

  calls = 0;
  await assert.rejects(retryLoad(async () => {
    calls += 1;
    throw new Error("closed");
  }, { gone: () => true, wait: async () => assert.fail("no wait for a closed tab") }), /closed/);
  assert.equal(calls, 1);
});
