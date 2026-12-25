import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OPEN_OVERLAYS_KEY,
  OVERLAY_PREP_ACK_KEY,
  OVERLAY_PREP_KEY,
  WEB_PANEL_LIVE_KEY,
  isOverlayPrepPending,
  isWebPanelLive,
  openOverlayAfterWebViewHide,
  prepAckIdForHost,
} from "../overlay/mods/web-viewer/overlay-guard.js";
import { checkPreHideOverlayGateInvariants } from "../scripts/lint-invariants.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    shared: (k) => (map.has(k) ? map.get(k) : null),
    setShared: (k, v) => {
      if (v === null || v === undefined) map.delete(k);
      else map.set(k, v);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

test("PH1: ordering invariant — live native NSPanel hides and ACKs strictly BEFORE openOverlay() runs (zero 图一 frame)", async () => {
  const s = makeStore();
  let t = 1000;
  let panelVisible = true;
  const order = [];
  const tasks = [];

  s.setShared(WEB_PANEL_LIVE_KEY, { host: "file-editor", tabId: "fe-wv-1", at: t });
  const cx = {
    sleep: async (ms) => {
      t += ms;
      // Simulate host completing capture -> commit -> orderOut -> ACK at 48ms
      const prep = s.shared(OVERLAY_PREP_KEY);
      if (prep && panelVisible && t >= 1048) {
        order.push("capture", "commit", "hide");
        panelVisible = false;
        s.setShared(WEB_PANEL_LIVE_KEY, null);
        s.setShared(OVERLAY_PREP_ACK_KEY, { reqId: prep.reqId, host: "file-editor", at: t, ok: true });
      }
    },
    spawn: (fn) => { tasks.push(fn(cx)); },
  };

  openOverlayAfterWebViewHide(
    { mod: "workbench-new-menu", kind: "popup", width: 250 },
    {
      cx,
      shared: s.shared,
      setShared: s.setShared,
      now: () => t,
      openOverlay: (spec) => {
        assert.equal(panelVisible, false, "NSPanel MUST already be hidden when openOverlay() executes");
        order.push(`openOverlay:${spec.mod}`);
        s.setShared(OPEN_OVERLAYS_KEY, { "ov-1": t });
        return "ov-1";
      },
    },
  );

  // At t=0 before async ACK arrives, popup MUST NOT exist behind the live panel
  assert.deepEqual(order, []);
  await Promise.all(tasks);
  assert.deepEqual(order, ["capture", "commit", "hide", "openOverlay:workbench-new-menu"]);
  // Handoff cleared OVERLAY_PREP_KEY after OPEN_OVERLAYS_KEY registered (zero gap flash)
  assert.equal(s.shared(OVERLAY_PREP_KEY), null);
});

test("PH2: zero-latency fast path — when no live native NSPanel is visible, openOverlay() runs synchronously with 0 IPC", () => {
  const s = makeStore();
  let t = 5000;
  let called = 0;
  const id = openOverlayAfterWebViewHide(
    { mod: "workbench-new-menu", kind: "popup", width: 250 },
    {
      cx: { spawn: () => { throw new Error("must not spawn when no live panel"); }, sleep: async () => {} },
      shared: s.shared,
      setShared: s.setShared,
      now: () => t,
      openOverlay: () => { called += 1; return "ov-fast"; },
    },
  );
  assert.equal(id, "ov-fast");
  assert.equal(called, 1);
  assert.equal(s.shared(OVERLAY_PREP_KEY), null);

  // Stale WEB_PANEL_LIVE_KEY (>15s old from crashed host) must also take the fast path
  s.setShared(WEB_PANEL_LIVE_KEY, { host: "file-editor", tabId: "dead", at: t - 20000 });
  assert.equal(isWebPanelLive(s.shared(WEB_PANEL_LIVE_KEY), t), false);
  const id2 = openOverlayAfterWebViewHide(
    { mod: "workbench-new-menu", kind: "popup", width: 250 },
    {
      cx: { spawn: () => { throw new Error("stale panel must not block"); }, sleep: async () => {} },
      shared: s.shared,
      setShared: s.setShared,
      now: () => t,
      openOverlay: () => { called += 1; return "ov-stale-fast"; },
    },
  );
  assert.equal(id2, "ov-stale-fast");
  assert.equal(called, 2);
});

test("PH3: double-click dedupe & timeout fail-safe never open duplicate menus or swallow clicks", async () => {
  const s = makeStore();
  let t = 2000;
  let opens = 0;
  const tasks = [];
  s.setShared(WEB_PANEL_LIVE_KEY, { host: "web-viewer", tabId: "wv-1", at: t });

  const cx = {
    sleep: async (ms) => { t += ms; }, // Host hangs and never ACKs
    spawn: (fn) => { tasks.push(fn(cx)); },
  };
  const ctx = {
    cx,
    shared: s.shared,
    setShared: s.setShared,
    now: () => t,
    timeoutMs: 120,
    pollMs: 10,
    openOverlay: () => { opens += 1; return `ov-${opens}`; },
  };

  // Rapid double-click while pre-hide is in flight
  openOverlayAfterWebViewHide({ mod: "workbench-new-menu", kind: "popup", width: 250 }, ctx);
  openOverlayAfterWebViewHide({ mod: "workbench-new-menu", kind: "popup", width: 250 }, ctx);
  assert.equal(opens, 0);
  await Promise.all(tasks);
  assert.equal(opens, 1, "timeout must still open exactly 1 menu without swallowing the click");
  assert.equal(s.shared(OVERLAY_PREP_KEY), null, "OVERLAY_PREP_KEY cleaned up after fail-safe open");
});

test("PH4: isOverlayPrepPending guards malformed values and LINT-OV-2 enforces pre-hide gate on tabs-names & hosts", () => {
  const now = 10000;
  for (const bad of [null, undefined, false, 123, "x", [], {}, { reqId: "" }, { reqId: "r1", at: now - 5000 }]) {
    assert.equal(isOverlayPrepPending(bad, now), false);
    assert.equal(isWebPanelLive(bad, now), false);
  }
  assert.equal(isOverlayPrepPending({ reqId: "r1", at: now - 100 }, now), true);
  assert.equal(isWebPanelLive({ host: "file-editor", tabId: "t1", at: now - 100 }, now), true);

  const violations = checkPreHideOverlayGateInvariants(REPO);
  assert.deepEqual(violations, [], `LINT-OV-2 violations:\n${violations.map((v) => `${v.file}: ${v.msg}`).join("\n")}`);
});

test("PH5: multi-host & split-pane ACK isolation — background host/tab must not prematurely ACK live panel's prep request", () => {
  const now = 20000;
  const prep = { reqId: "prep-1", at: now - 50, host: "file-editor", tabId: "fe-wv-live" };
  assert.equal(prepAckIdForHost(prep, "web-viewer", "wv-bg", now), null);
  assert.equal(prepAckIdForHost(prep, "file-editor", "fe-wv-other", now), null);
  assert.equal(prepAckIdForHost(prep, "file-editor", null, now), null);
  assert.equal(prepAckIdForHost(prep, "file-editor", "fe-wv-live", now), "prep-1");
  // Legacy prep without host/tabId remains backward compatible
  assert.equal(prepAckIdForHost({ reqId: "prep-legacy", at: now - 50 }, "web-viewer", "wv-1", now), "prep-legacy");
});
