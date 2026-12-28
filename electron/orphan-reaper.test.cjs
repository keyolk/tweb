"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const { execFileSync, spawn } = require("node:child_process");
const path = require("node:path");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

// The engine as it was found on 2026-12-28: its owner gone (ppid 1), its main thread in a loop of
// microtasks that never yields — so a `setInterval` watchdog never runs and `onOrphaned` (main.cjs
// calls `app.quit()`) is never delivered. The child arms the reaper and then spins forever; only a
// reaper that does not need the main thread can end it.
function busyOrphanScript(reaperPath) {
  return `
    const { startOrphanReaper } = require(${JSON.stringify(reaperPath)});
    startOrphanReaper({ ownerPid: 4242, onOrphaned: () => {}, intervalMs: 50, graceMs: 300 });
    const spin = () => Promise.reject(new Error("CDP connection closed")).catch(spin);
    spin();
  `;
}

// Started through a shell that exits at once, so the child is reparented to init — what happens to
// a hosted engine when twebd dies — without this test process ever being its parent.
function spawnOrphan(script) {
  return new Promise((resolve, reject) => {
    const shell = spawn("/bin/sh", ["-c", '"$0" -e "$1" >/dev/null 2>&1 & echo $!', process.execPath, script], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    shell.stdout.on("data", (chunk) => { out += chunk; });
    shell.on("error", reject);
    shell.on("exit", () => {
      const pid = Number.parseInt(out.trim(), 10);
      if (Number.isSafeInteger(pid) && pid > 1) resolve(pid);
      else reject(new Error(`no pid from the shell: ${JSON.stringify(out)}`));
    });
  });
}

// Who adopted `pid`, or null once it is gone.
function parentOf(pid) {
  try {
    const out = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
    const ppid = Number.parseInt(out.trim(), 10);
    return Number.isSafeInteger(ppid) ? ppid : null;
  } catch (_) {
    return null;
  }
}

test("an orphaned engine whose main thread is spinning still exits within a bounded time", async (t) => {
  const pid = await spawnOrphan(busyOrphanScript(path.join(__dirname, "orphan-reaper.cjs")));
  t.after(() => { if (alive(pid)) process.kill(pid, "SIGKILL"); });
  // Linux hands an orphan to the nearest subreaper when there is one (a container init, a
  // `systemd --user`), not to init, and `isOrphaned` only knows init. That is the rule under test's
  // own limit, not this fix's, so such a machine cannot run this check.
  const adopter = parentOf(pid);
  if (adopter !== null && adopter !== 1) {
    console.error(`skipped: pid ${pid} was adopted by subreaper ${adopter}, not init`);
    return;
  }
  const deadline = Date.now() + 5000;
  while (alive(pid) && Date.now() < deadline) await wait(50);
  assert.strictEqual(alive(pid), false, `pid ${pid} was still running 5s after it was orphaned`);
});

// Ownership: a busy engine whose owner is alive is left alone. Busy is not orphaned, and an engine
// killed for being slow would take every hosted pane with it.
test("a spinning engine whose owner is alive is not killed", async (t) => {
  const child = spawn(process.execPath, ["-e", busyOrphanScript(path.join(__dirname, "orphan-reaper.cjs"))], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  await wait(1000);
  assert.strictEqual(alive(child.pid), true);
  assert.strictEqual(child.exitCode, null);
  assert.strictEqual(child.signalCode, null);
});

const { reaperStep, startOrphanReaper } = require("./orphan-reaper.cjs");

test("the reaper asks once, waits out the grace, and only then kills", () => {
  const state = { orphanedAt: null };
  assert.strictEqual(reaperStep(state, { orphaned: false, now: 0, graceMs: 5000 }), null);
  assert.strictEqual(reaperStep(state, { orphaned: true, now: 1000, graceMs: 5000 }), "notify");
  assert.strictEqual(reaperStep(state, { orphaned: true, now: 2000, graceMs: 5000 }), null);
  assert.strictEqual(reaperStep(state, { orphaned: true, now: 5999, graceMs: 5000 }), null);
  assert.strictEqual(reaperStep(state, { orphaned: true, now: 6000, graceMs: 5000 }), "kill");
});

test("an engine with no owner pid starts no reaper", () => {
  for (const ownerPid of [null, undefined, 0, 1, Number.NaN]) {
    const reaper = startOrphanReaper({ ownerPid, onOrphaned: () => assert.fail("orphaned with no owner") });
    reaper.stop();
  }
});
