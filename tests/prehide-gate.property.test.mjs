import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { placeOverlay } from "../overlay/mods/git-panel/overlay-place.js";
import { OPEN_OVERLAYS_KEY, RUN, enterOverlay, leaveOverlay } from "../overlay/mods/web-viewer/overlay-guard.js";
import {
  OVERLAY_PREP_ACK_KEY,
  OVERLAY_PREP_KEY,
  OVERLAY_PREWARM_KEY,
  WEB_PANEL_LIVE_KEY,
  computeOverlayCutoutRect,
  cutoutsSignature,
  hasActiveOverlay,
  isOverlayPrepPending,
  modsBeside,
  prepAckIdForHost,
  prewarmReqIdForHost,
  resolveOverlayPlan,
} from "../overlay/mods/web-viewer/web-panel-guard.js";
import { OVERLAY_PREP_TIMEOUT_MS, isWebPanelLive, openOverlayAfterWebViewHide, prewarmWebViewBackdrop } from "../overlay/mods/tabs-names/overlay-gate.js";
import { checkPreHideOverlayGateInvariants } from "../scripts/lint-invariants.mjs";
import { mulberry32 } from "./fuzz-rng.mjs";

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

test("PH1: the menu waits for the page's answer and for the next frame, and not longer than OVERLAY_PREP_TIMEOUT_MS", async () => {
  assert.equal(OVERLAY_PREP_TIMEOUT_MS, 120);
  for (const [answers, at] of [[0, 12], [20, 28], [44, 52], [96, 104], [500, 120], [null, 120]]) {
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
  v.t += OVERLAY_PREP_TIMEOUT_MS + 10;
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

test("PH9: whatever is clicked over a page, and however slow its tab is: each question opens once, where the click was, after the page has left or after 60 ms", async (t) => {
  const was = globalThis.window, pointer = { x: 0, y: 0 };
  globalThis.window = { mouse_position: () => ({ ...pointer }) };
  t.after(() => { globalThis.window = was; });
  let now = 1e6;
  for (let seed = 1; seed <= 50; seed++) {
    const rnd = mulberry32(seed), int = (n) => Math.floor(rnd() * n), s = makeStore(), jobs = [], opened = [];
    now += 1000;
    const at = (ms, go) => { jobs.push({ at: now + ms, go }); };
    const pass = async (ms) => {
      for (const end = now + ms; ;) {
        jobs.sort((a, b) => a.at - b.at);
        if (!jobs.length || jobs[0].at > end) { now = end; return; }
        const j = jobs.shift();
        now = j.at; j.go();
        await new Promise((r) => setImmediate(r));
      }
    };
    s.setShared(WEB_PANEL_LIVE_KEY, { host: "web-viewer", tabId: "wv-1", at: now, run: RUN });
    // The page's tab: it looks for a question every few ms, and says when the page has gone.
    let slow = 0, answered = 0, seen = "";
    const look = () => {
      const id = prepAckIdForHost(s.shared(OVERLAY_PREP_KEY), "web-viewer", "wv-1", now);
      if (id && id !== seen) { seen = id; at(slow, () => { if (s.shared(OVERLAY_PREP_KEY)?.reqId === id) answered ||= now; s.setShared(OVERLAY_PREP_ACK_KEY, { reqId: id }); }); }
      at(1, look);
    };
    look();
    for (let round = 0; round < 4; round++) {
      slow = [0, int(50), 200][int(3)]; answered = 0;
      const first = now, asked = new Map(), log = [];
      for (let n = 1 + int(4); n > 0; n--) {
        pointer.x = int(900); pointer.y = int(900);
        const what = { mod: "menu", kind: rnd() < 0.7 ? "popup" : "dialog", props: { row: int(3) }, ...(rnd() < 0.2 && { at: { x: 1, y: 2 } }) }, dropped = rnd() < 0.2;
        const wanted = { ...what, ...(what.kind === "popup" && !what.at && { at: { ...pointer } }) }, id = JSON.stringify(what);
        log.push(`${now - first} ms ${id}${dropped ? ", its view goes" : ""}`);
        if (!asked.has(id)) asked.set(id, dropped ? null : wanted);
        // Herdr ends the tasks of a view that goes: their sleep never comes back.
        const cx = { sleep: (ms) => new Promise((r) => { if (!dropped) at(ms, r); }), spawn: (fn) => { fn(cx); } };
        openOverlayAfterWebViewHide(what, { cx, shared: s.shared, setShared: s.setShared, now: () => now, openOverlay: (o) => { opened.push([now, o]); const own = `o${opened.length}`; enterOverlay(own, s.shared, s.setShared); at(30, () => leaveOverlay(own, s.shared, s.setShared)); } });
        await pass(int(4));
      }
      pointer.x = pointer.y = 5000;
      await pass(OVERLAY_PREP_TIMEOUT_MS + 5 - (now - first));
      const here = `seed ${seed}, round ${round}, an answer after ${slow} ms: ${log.join("; ")}`, early = opened.splice(0);
      assert.deepEqual(early.map(([, o]) => JSON.stringify(o)).sort(), [...asked.values()].filter(Boolean).map((o) => JSON.stringify(o)).sort(), `${here}: each opens once, within ${OVERLAY_PREP_TIMEOUT_MS + 5} ms`);
      for (const [when] of early) assert.ok(when - first >= OVERLAY_PREP_TIMEOUT_MS || (answered && when - answered >= 8), `${here}: after ${when - first} ms, the page left after ${answered ? answered - first : "no answer"}`);
      await pass(int(60));
      assert.deepEqual(opened, [], `${here}: and not again`);
    }
  }
});

test("PH10: only a window of this run of Herdr that lies over the page takes it away", () => {
  const rnd = mulberry32(7), int = (n) => Math.floor(rnd() * n), box = () => ({ x: int(8), y: int(8), w: 1 + int(6), h: 1 + int(6) });
  const cells = (r) => new Set(Array.from({ length: r.w * r.h }, (_, i) => `${r.x + (i % r.w)} ${r.y + Math.floor(i / r.w)}`));
  for (let i = 0; i < 600; i++) {
    const stage = box(), s = makeStore(), over = [], beside = [];
    for (let n = int(4); n > 0; n--) {
      const id = `o${n}`, r = box(), left = rnd() < 0.3, kind = int(3), meets = [...cells(r)].some((c) => cells(stage).has(c));
      if (kind) placeOverlay(id, `mod${n}`, { x: r.x, y: r.y, width: r.w, height: r.h }, s.shared, s.setShared); else enterOverlay(id, s.shared, s.setShared);
      if (left) { // from a run that ended with it open
        const all = { ...s.shared(OPEN_OVERLAYS_KEY) }, old = RUN - 1000 - int(1e6);
        s.setShared(OPEN_OVERLAYS_KEY, { ...all, [id]: kind ? { ...all[id], run: old } : [old, true, 42][int(3)] });
      } else if (kind && !meets) beside.push(`mod${n}`); else over.push(id);
    }
    const raw = s.shared(OPEN_OVERLAYS_KEY), at = `case ${i}: the page at ${JSON.stringify(stage)}, open: ${JSON.stringify(raw)}`;
    assert.equal(hasActiveOverlay(raw, stage), over.length > 0, at);
    assert.deepEqual(modsBeside(raw, stage), beside.sort(), at);
  }
});

test("PH11: prewarmWebViewBackdrop throttles, respects live/overlay state, and isolates by host+tabId", () => {
  const s = makeStore();
  let t = 50000;
  assert.equal(prewarmWebViewBackdrop({ shared: s.shared, setShared: s.setShared, now: () => t }), null, "no-op without live panel");
  s.setShared(WEB_PANEL_LIVE_KEY, { host: "web-viewer", tabId: "wv-1", at: t, run: RUN });
  const r1 = prewarmWebViewBackdrop({ shared: s.shared, setShared: s.setShared, now: () => t, throttleMs: 750 });
  assert.ok(r1, "emits prewarm request when live panel is active");
  assert.equal(prewarmReqIdForHost(s.shared(OVERLAY_PREWARM_KEY), "web-viewer", "wv-1", t), r1);
  assert.equal(prewarmReqIdForHost(s.shared(OVERLAY_PREWARM_KEY), "file-editor", "wv-1", t), null);
  assert.equal(prewarmReqIdForHost(s.shared(OVERLAY_PREWARM_KEY), "web-viewer", "wv-other", t), null);
  t += 200;
  assert.equal(prewarmWebViewBackdrop({ shared: s.shared, setShared: s.setShared, now: () => t, throttleMs: 750 }), null, "throttled within window");
  t += 600;
  enterOverlay("o1", s.shared, s.setShared);
  assert.equal(prewarmWebViewBackdrop({ shared: s.shared, setShared: s.setShared, now: () => t, throttleMs: 750 }), null, "suppressed while overlay active");
  leaveOverlay("o1", s.shared, s.setShared);
  const r2 = prewarmWebViewBackdrop({ shared: s.shared, setShared: s.setShared, now: () => t, throttleMs: 750 });
  assert.ok(r2 && r2 !== r1, "fires again after throttle window once overlay closes");
});

test("PH12: computeOverlayCutoutRect and resolveOverlayPlan route known rects to cutout (0-hide) and unknown rects to hide fallback", () => {
  const vp = { width: 1920, height: 1079 };
  const stage = { x: 268, y: 80, w: 1200, h: 900 };
  // Popup clamping matches Herdr 8px margin
  assert.deepEqual(computeOverlayCutoutRect({ kind: "popup", width: 250, cutoutHeight: 300, at: { x: 500, y: 40 } }, vp), { x: 500, y: 40, w: 250, h: 300, r: 8 });
  assert.deepEqual(computeOverlayCutoutRect({ kind: "popup", width: 250, cutoutHeight: 300, at: { x: 1850, y: 40 } }, vp), { x: 1662, y: 40, w: 250, h: 300, r: 8 });
  assert.deepEqual(computeOverlayCutoutRect({ kind: "popup", width: 250, cutoutHeight: 300, at: { x: 2, y: 950 } }, vp), { x: 8, y: 771, w: 250, h: 300, r: 8 });
  // Dialog centering
  assert.deepEqual(computeOverlayCutoutRect({ kind: "dialog", width: 460, height: 152 }, vp), { x: 730, y: 464, w: 460, h: 152, r: 10 });
  // Zoom scaling (uiZoom = 0.7): `at` stays in window points while width, height, and radius scale by uiZoom
  const vpZ = { width: 1512, height: 905 };
  assert.deepEqual(computeOverlayCutoutRect({ kind: "popup", width: 250, cutoutHeight: 389, at: { x: 520, y: 28 } }, vpZ, 0.7), { x: 520, y: 28, w: 175, h: 272, r: 6 });
  assert.deepEqual(computeOverlayCutoutRect({ kind: "popup", width: 250, cutoutHeight: 389, at: { x: 1450, y: 800 } }, vpZ, 0.7), { x: 1329, y: 625, w: 175, h: 272, r: 6 });
  assert.deepEqual(computeOverlayCutoutRect({ kind: "dialog", width: 460, height: 152 }, vpZ, 0.7), { x: 595, y: 400, w: 322, h: 106, r: 7 });

  const now = 60000;
  // Empty -> live
  assert.deepEqual(resolveOverlayPlan(null, null, stage, now), { mode: "live", cutouts: [], beside: [] });
  // Beside only -> live (still lists mod in beside)
  const besideOnly = { o1: { run: RUN, mod: "git-panel", rect: { x: 10, y: 100, w: 200, h: 200 } } };
  assert.deepEqual(resolveOverlayPlan(besideOnly, null, stage, now), { mode: "live", cutouts: [], beside: ["git-panel"] });
  // Overlapping known rect -> cutout (includes mod in beside so herdr-app.sock never orderOuts)
  const popupEntry = { o2: { run: RUN, mod: "workbench-new-menu", rect: { x: 500, y: 40, w: 250, h: 320 }, r: 8 } };
  const plan = resolveOverlayPlan(popupEntry, null, stage, now);
  assert.equal(plan.mode, "cutout");
  assert.deepEqual(plan.beside, ["workbench-new-menu"]);
  assert.equal(plan.cutouts.length, 1);
  assert.equal(cutoutsSignature(plan.cutouts), "500,40,250,320,8");
  // Live OPEN_OVERLAYS_KEY supersedes pending OVERLAY_PREP_KEY for the same mod (no duplicate/stale taller hole during handoff)
  const stalePrep = { reqId: "p-1", at: now, run: RUN, mod: "workbench-new-menu", rect: { x: 500, y: 40, w: 250, h: 451 }, r: 8 };
  const handoffPlan = resolveOverlayPlan(popupEntry, stalePrep, stage, now);
  assert.equal(handoffPlan.mode, "cutout");
  assert.equal(handoffPlan.cutouts.length, 1);
  assert.equal(handoffPlan.cutouts[0].h, 320);
  // Any unknown-rect overlay stacked on top -> must downgrade to hide fallback
  const mixed = { ...popupEntry, o3: RUN };
  assert.equal(resolveOverlayPlan(mixed, null, stage, now).mode, "hide");
});

test("PH13: of windows over a page each hole is kept once, exactly and in whatever order they opened", () => {
  const stage = { x: 268, y: 80, w: 1200, h: 900 };
  const holes = (list) => resolveOverlayPlan(Object.fromEntries(list.map(([x, y, w, h, r], i) => [`o${i}`, { run: RUN, mod: `m${i}`, rect: { x, y, w, h }, r }])), null, stage, 60000).cutouts;
  const both = (list, want, why) => { for (const l of [list, [...list].reverse()]) assert.equal(cutoutsSignature(holes(l)), cutoutsSignature(want.map(([x, y, w, h, r]) => ({ x, y, w, h, r }))), why); };
  const menu = [500, 100, 250, 320, 8];
  both([menu, [700, 300, 460, 152, 10], [1100, 400, 200, 200, 8]], [menu, [700, 300, 460, 152, 10], [1100, 400, 200, 200, 8]], "overlap in part");
  both([menu, [500, 100, 250, 320, 3], [500, 100, 250, 320, 12]], [[500, 100, 250, 320, 3]], "the same place: the smaller corner is the larger hole");
  both([menu, [510, 150, 100, 100, 8]], [menu], "inside");
  both([menu, [510, 150, 100, 100, 8], [520, 160, 20, 20, 0]], [menu], "one inside the other");
  both([menu, [508, 100, 100, 320, 0]], [menu], "at the edge, beside the corners");
  both([menu, [500, 100, 100, 100, 0]], [menu, [500, 100, 100, 100, 0]], "it has the corner that the menu rounds off");
  both([[500, 100, 250, 320, 0], [500, 100, 100, 100, 0]], [[500, 100, 250, 320, 0]], "no round corners");
  both([[500, 100, 250, 320, 20], [505, 105, 100, 100, 0], [500, 100, 250, 320, 5]], [[500, 100, 250, 320, 5]], "inside only thanks to the smaller corner");
});
