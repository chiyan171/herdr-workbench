import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OPEN_OVERLAYS_KEY, RUN, enterOverlay } from "../overlay/mods/web-viewer/overlay-guard.js";
import {
  OVERLAY_PREP_ACK_KEY,
  OVERLAY_PREP_KEY,
  WEB_PANEL_LIVE_KEY,
  hasActiveOverlay,
  isOverlayPrepPending,
  prepAckIdForHost,
} from "../overlay/mods/web-viewer/web-panel-guard.js";
import { OVERLAY_PREP_TIMEOUT_MS, isWebPanelLive, openOverlayAfterWebViewHide } from "../overlay/mods/tabs-names/overlay-gate.js";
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

// A clock of its own, and an answer of the page's tab after `answers` ms (never: null). tests/webview-asks has the real tab and host.
function clock(answers, s = makeStore()) {
  const w = { ...s, t: 1000, opened: [], tasks: [] };
  const from = w.t;
  s.setShared(WEB_PANEL_LIVE_KEY, { host: "web-viewer", tabId: "wv-1", at: w.t, run: RUN });
  w.cx = {
    sleep: async (ms) => {
      w.t += ms;
      const prep = s.shared(OVERLAY_PREP_KEY);
      if (prep && answers !== null && w.t >= from + answers) s.setShared(OVERLAY_PREP_ACK_KEY, { reqId: prep.reqId });
    },
    spawn: (fn) => { w.tasks.push(fn(w.cx)); },
  };
  w.open = (spec, cx = w.cx) => openOverlayAfterWebViewHide(spec, { cx, shared: s.shared, setShared: s.setShared, now: () => w.t, openOverlay: (o) => { w.opened.push([o, w.t - from]); enterOverlay(`o${w.opened.length}`, s.shared, s.setShared); } });
  return w;
}

test("PH1: the menu waits for the page's answer and for the next frame, and not longer than 60 ms", async () => {
  assert.equal(OVERLAY_PREP_TIMEOUT_MS, 60);
  for (const [answers, at] of [[0, 12], [20, 28], [44, 52], [500, 60], [null, 60]]) {
    const w = clock(answers);
    w.open({ mod: "menu" });
    assert.deepEqual(w.opened, [], "not at once, over the page");
    await Promise.all(w.tasks);
    assert.deepEqual(w.opened, [[{ mod: "menu" }, at]], `answer after ${answers}`);
    assert.equal(w.shared(OVERLAY_PREP_KEY), null);
  }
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
  s.setShared(WEB_PANEL_LIVE_KEY, { host: "file-editor", tabId: "dead", at: t - 20000, run: RUN });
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
  s.setShared(WEB_PANEL_LIVE_KEY, { host: "web-viewer", tabId: "wv-1", at: t, run: RUN });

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
  for (const bad of [null, undefined, false, 123, "x", [], {}, { reqId: "" }, { reqId: "r1", at: now - 5000, run: RUN }, { reqId: "r1", host: "file-editor", tabId: "t1", at: now - 100 }, { reqId: "r1", host: "file-editor", tabId: "t1", at: now - 100, run: RUN - 1 }]) {
    assert.equal(isOverlayPrepPending(bad, now), false);
    assert.equal(isWebPanelLive(bad, now), false);
  }
  assert.equal(isOverlayPrepPending({ reqId: "r1", at: now - 100, run: RUN }, now), true);
  assert.equal(isWebPanelLive({ host: "file-editor", tabId: "t1", at: now - 100, run: RUN }, now), true);

  const violations = checkPreHideOverlayGateInvariants(REPO);
  assert.deepEqual(violations, [], `LINT-OV-2 violations:\n${violations.map((v) => `${v.file}: ${v.msg}`).join("\n")}`);
});

test("PH5: multi-host & split-pane ACK isolation — background host/tab must not prematurely ACK live panel's prep request", () => {
  const now = 20000;
  const prep = { reqId: "prep-1", at: now - 50, host: "file-editor", tabId: "fe-wv-live", run: RUN };
  assert.equal(prepAckIdForHost(prep, "web-viewer", "wv-bg", now), null);
  assert.equal(prepAckIdForHost(prep, "file-editor", "fe-wv-other", now), null);
  assert.equal(prepAckIdForHost(prep, "file-editor", null, now), null);
  assert.equal(prepAckIdForHost(prep, "file-editor", "fe-wv-live", now), "prep-1");
  // Legacy prep without host/tabId remains backward compatible
  assert.equal(prepAckIdForHost({ reqId: "prep-legacy", at: now - 50, run: RUN }, "web-viewer", "wv-1", now), "prep-legacy");
});

test("PH6: two questions at once are both asked, a double click opens one, and a wait that was dropped holds up nothing", async () => {
  const w = clock(20), ask = (tab) => ({ mod: "spaces-sidebar", kind: "dialog", props: { confirm: { tab } } });
  for (const tab of ["A", "B", "A"]) w.open(ask(tab));
  await Promise.all(w.tasks);
  assert.deepEqual(w.opened.map(([o]) => o.props.confirm.tab).sort(), ["A", "B"]);

  // Herdr ends the tasks of a view that goes: the sleep never comes back.
  const v = clock(20);
  v.open(ask("A"), { sleep: () => new Promise(() => {}), spawn: (fn) => { fn({ sleep: () => new Promise(() => {}) }); } });
  v.t += 100;
  v.open(ask("A"));
  await Promise.all(v.tasks);
  assert.equal(v.opened.length, 1);
});

test("PH7: a menu that opens late opens where the click was", async (t) => {
  const pointer = { x: 40, y: 28 }, was = globalThis.window;
  globalThis.window = { mouse_position: () => ({ ...pointer }) };
  t.after(() => { globalThis.window = was; });
  const w = clock(20);
  w.open({ mod: "menu", kind: "popup" });
  w.open({ mod: "own", kind: "popup", at: { x: 1, y: 2 } });
  w.open({ mod: "question", kind: "dialog" });
  pointer.x = 900;
  await Promise.all(w.tasks);
  assert.deepEqual(Object.fromEntries(w.opened.map(([o]) => [o.mod, o.at])), { menu: { x: 40, y: 28 }, own: { x: 1, y: 2 }, question: undefined });
});

test("PH8: what another run of Herdr left in shared.json hides no page and holds up no menu", async () => {
  // The same file in another process has another number, and in every mod of this one the same.
  const other = Number(execFileSync(process.execPath, ["-e", "console.log(performance.timeOrigin)"], { encoding: "utf8" }));
  assert.notEqual(other, RUN);
  assert.equal((await import("../overlay/mods/git-panel/overlay-guard.js")).RUN, RUN);
  for (const left of [{ o3: other }, { o3: 1798173889518 }, { o3: true }, { o3: { run: other, mod: "git-panel", rect: { x: 0, y: 0, w: 9, h: 9 } } }]) {
    assert.equal(hasActiveOverlay(left), false, JSON.stringify(left));
    const s = makeStore({ [OPEN_OVERLAYS_KEY]: left });
    enterOverlay("o3", s.shared, s.setShared); // ids start again with every run
    assert.equal(hasActiveOverlay(s.shared(OPEN_OVERLAYS_KEY)), true);
  }
  const s = makeStore({ [WEB_PANEL_LIVE_KEY]: { host: "web-viewer", tabId: "a", at: Date.now(), run: other } });
  assert.equal(openOverlayAfterWebViewHide({ mod: "menu" }, { cx: { spawn: assert.fail, sleep() {} }, ...s, openOverlay: () => "at once" }), "at once");
});
