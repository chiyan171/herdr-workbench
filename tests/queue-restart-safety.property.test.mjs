import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  canDrainTerminal,
  claimNextItem,
  createQueueStore,
  enqueueItem,
  finishInFlight,
  holdQueueForRestart,
  normalizeQueueStore,
  observeTerminalStatus,
  trackGoneTerminals,
  queueCountsMap,
  releaseQueueRestartHold,
  resolveHandoffDestination,
  setPaused,
} from "../overlay/mods/agent-orchestrator/queue-core.js";
import { readActiveRestartLock } from "../overlay/mods/scheduler/scheduler-daemon.mjs";

test("QRS1: crash/reload mid-dispatch recovers inFlightItem paused at head with uncertainDispatch=true (never lost, never auto-re-sent)", () => {
  const store = createQueueStore();
  enqueueItem(store, "t10", "step 1", 1000);
  enqueueItem(store, "t10", "step 2", 1001);

  const claimed = claimNextItem(store, "t10", 2000);
  assert.equal(claimed.text, "step 1");
  assert.equal(store.byTerminal.t10.items.length, 1);
  assert.equal(store.byTerminal.t10.inFlight, true);
  assert.equal(store.byTerminal.t10.inFlightItem.text, "step 1");

  // Simulate process crash & cold reload from disk JSON
  const serialized = JSON.stringify(store);
  const reloaded = normalizeQueueStore(serialized, 5000);

  assert.equal(reloaded.byTerminal.t10.inFlight, false);
  assert.equal(reloaded.byTerminal.t10.inFlightItem, null);
  assert.equal(reloaded.byTerminal.t10.paused, true);
  assert.equal(reloaded.byTerminal.t10.items.length, 2);
  assert.equal(reloaded.byTerminal.t10.items[0].text, "step 1");
  assert.equal(reloaded.byTerminal.t10.items[0].uncertainDispatch, true);
  assert.equal(reloaded.byTerminal.t10.items[1].text, "step 2");

  // Must NOT auto-drain on idle until user explicitly unpauses!
  observeTerminalStatus(reloaded, "t10", { state: "live", status: "idle" }, 6000);
  assert.equal(canDrainTerminal(reloaded, "t10", { state: "live", status: "idle" }, 9000), false);

  // Explicit user resume clears uncertain flag and allows drain
  setPaused(reloaded, "t10", false);
  assert.equal(reloaded.byTerminal.t10.items[0].uncertainDispatch, undefined);
  assert.equal(canDrainTerminal(reloaded, "t10", { state: "live", status: "idle" }, 9000), true);

  // Legacy queues.json (without inFlightItem / restartHold) still loads cleanly
  const legacy = normalizeQueueStore({ v: 1, byTerminal: { t5: { items: [{ id: "q1", text: "hi", createdAt: 1 }], paused: false } } });
  assert.equal(legacy.byTerminal.t5.items.length, 1);
  assert.equal(legacy.byTerminal.t5.paused, false);
});

test("QRS2: restart-hold freezes drain, rejects concurrent in-flight, shields from prune, restores ONLY on sameSession=true, and pauses on Fresh/Fail", () => {
  const store = createQueueStore();
  enqueueItem(store, "t20", "follow-up task", 1000);
  observeTerminalStatus(store, "t20", { state: "live", status: "idle" }, 1000);
  assert.equal(canDrainTerminal(store, "t20", { state: "live", status: "idle" }, 2500), true);

  // Hold before restart
  const hold = holdQueueForRestart(store, "t20", "tok-1", 3000, 60000);
  assert.equal(hold.ok, true);
  assert.equal(hold.prevPaused, false);
  assert.equal(store.byTerminal.t20.paused, true);
  // Cannot unpause while held!
  assert.equal(setPaused(store, "t20", false, 3500), false);
  assert.equal(store.byTerminal.t20.paused, true);
  // Cannot drain while held!
  assert.equal(canDrainTerminal(store, "t20", { state: "live", status: "idle" }, 5000), false);
  // Different token cannot hijack hold!
  assert.equal(holdQueueForRestart(store, "t20", "tok-2", 3100).code, "already-held");

  // Terminal temporarily vanishes during Direct-Exec replacement: that is no closed terminal.
  for (const now of [4000, 60000]) assert.deepEqual(trackGoneTerminals(store, new Map(), [{ name: null, layout: "ready" }], now), { changed: false, closed: [] });
  assert.equal(store.byTerminal.t20.items.length, 1);

  // Case A: Fresh restart (`sameSession: false`) -> MUST remain paused & keep items untouched!
  const relFresh = releaseQueueRestartHold(store, "t20", "tok-1", { sameSession: false, reason: "全新重启" });
  assert.equal(relFresh.ok, true);
  assert.equal(store.byTerminal.t20.paused, true);
  assert.equal(store.byTerminal.t20.items.length, 1);

  // Case B: Verified same-session resume with address migration (`t20 -> t21`) restores prior pause state (`false`)
  setPaused(store, "t20", false);
  assert.equal(holdQueueForRestart(store, "t20", "tok-3", 6000, 60000).ok, true);
  const relSame = releaseQueueRestartHold(store, "t20", "tok-3", { sameSession: true, newAddr: "t21" });
  assert.equal(relSame.ok, true);
  assert.equal(relSame.migrated, true);
  assert.equal(store.byTerminal.t20, undefined);
  assert.equal(store.byTerminal.t21.paused, false);
  assert.equal(store.byTerminal.t21.items[0].text, "follow-up task");

  // Case C: Hold rejected while item is actively inFlight
  claimNextItem(store, "t21", 7000);
  assert.equal(holdQueueForRestart(store, "t21", "tok-4", 7100).code, "in-flight");
  finishInFlight(store, "t21", true);
  assert.deepEqual(queueCountsMap(store), {});
});

test("QRS3: resolveHandoffDestination NEVER falls back to targets[0] when wantedTarget disappears and blocks restarting targets", () => {
  const targets = [
    { address: "t1", title: "Agent A", status: "idle" },
    { address: "t2", title: "Agent B", status: "idle" },
  ];

  // Missing explicitly selected target -> MUST fail, never silently switch to t1!
  const missing = resolveHandoffDestination({ targets, wantedTarget: "t-gone", mode: "send" });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "target-missing");
  assert.equal(missing.dest, null);

  // Target actively restarting -> MUST block direct send!
  const restarting = resolveHandoffDestination({
    targets,
    wantedTarget: "t2",
    mode: "send",
    restartLocks: { t2: { token: "rst-1", expiresAt: 9999999999999 } },
    now: 5000,
  });
  assert.equal(restarting.ok, false);
  assert.equal(restarting.code, "target-restarting");

  // Expired restart lock -> allowed cleanly!
  const expired = resolveHandoffDestination({
    targets,
    wantedTarget: "t2",
    mode: "send",
    restartLocks: { t2: { token: "rst-1", expiresAt: 4000 } },
    now: 5000,
  });
  assert.equal(expired.ok, true);
  assert.equal(expired.destAddr, "t2");
});

test("QRS4: scheduler-daemon readActiveRestartLock detects active cross-process restart lock and ignores expired locks", () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-qrs-"));
  const schedData = path.join(tmpBase, "scheduler");
  const sessData = path.join(tmpBase, "session-manager");
  fs.mkdirSync(schedData, { recursive: true });
  fs.mkdirSync(sessData, { recursive: true });
  try {
    assert.equal(readActiveRestartLock(schedData, "t5", 1000), null);
    fs.writeFileSync(path.join(sessData, "restarting.json"), JSON.stringify({
      v: 1,
      locks: {
        t5: { address: "t5", token: "rst-live", startedAt: 1000, expiresAt: 60000 },
        t6: { address: "t6", token: "rst-old", startedAt: 1000, expiresAt: 2000 },
      },
    }), "utf8");

    const active = readActiveRestartLock(schedData, "t5", 5000);
    assert.equal(active?.token, "rst-live");
    assert.equal(readActiveRestartLock(schedData, "t6", 5000), null);
    assert.equal(readActiveRestartLock(schedData, "t9", 5000), null);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
